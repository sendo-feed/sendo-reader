import { afterEach, describe, expect, test, vi } from "vitest";
import type { ApiError, SyncStatus, Table } from "../../src";
import { TABLES } from "../../src/models";
import {
  connectReader,
  PROTOCOL_VERSION,
  ProtocolMismatchError,
  type ReaderClient,
} from "../../src/web/client";
import type { PeerMessage } from "../../src/web/protocol";
import { FakeSendo } from "../fake-sendo";
import { serveFakeSendo } from "./fake-bridge";

/** 1 つのタブ（ワーカーと、それにつないだ窓口） */
interface Tab {
  worker: Worker;
  client: ReaderClient;
  changes: Table[][];
  statuses: SyncStatus[];
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** テストごとの名前空間で、偽の sendo と、タブを開く関数を用意する */
function world() {
  const namespace = `test-${crypto.randomUUID()}`;
  const server = new FakeSendo();
  cleanups.push(serveFakeSendo(server, `${namespace}:fake-sendo`));
  /**
   * タブを開く。"failing" なら、DB を開けないワーカーにする。"other-version" なら、やり取りの
   * 版の番号が違うワーカー（版の違うタブ）にする。"slow" なら、DB を開くのに時間がかかり、開き
   * 始めたらワーカーが { type: "opening" } を送る
   */
  const open = (kind: "ok" | "failing" | "other-version" | "slow" = "ok"): Tab => {
    // Vite はワーカーのオプションを、その場に書いた値からしか読めない
    const worker =
      kind === "ok"
        ? new Worker(new URL("./reader-worker.ts", import.meta.url), {
            type: "module",
            name: namespace,
          })
        : kind === "failing"
          ? new Worker(new URL("./failing-reader-worker.ts", import.meta.url), {
              type: "module",
              name: namespace,
            })
          : kind === "slow"
            ? new Worker(new URL("./slow-reader-worker.ts", import.meta.url), {
                type: "module",
                name: namespace,
              })
            : new Worker(new URL("./other-version-reader-worker.ts", import.meta.url), {
                type: "module",
                name: namespace,
              });
    cleanups.push(() => worker.terminate());
    const client = connectReader(worker);
    const tab: Tab = { worker, client, changes: [], statuses: [] };
    client.onChange((tables) => tab.changes.push([...tables].sort()));
    client.onStatus((status) => tab.statuses.push(status));
    return tab;
  };
  /** 偽の sendo でログインしてから（Google から戻ったことにして）、タブで使い始める */
  const signIn = async (tab: Tab) => {
    server.signInAs();
    expect(await tab.client.restoreSession()).toBe(true);
  };
  /** この決まりより前の版の代表（番号を名乗らない）を開き、代表になるまで待つ */
  const openLegacyLeader = async () => {
    const worker = new Worker(new URL("./legacy-leader-worker.ts", import.meta.url), {
      type: "module",
      name: namespace,
    });
    cleanups.push(() => worker.terminate());
    const received: PeerMessage[] = [];
    await new Promise<void>((resolve) => {
      worker.addEventListener("message", (event: MessageEvent) => {
        if (event.data.type === "leading") resolve();
        if (event.data.type === "received") received.push(event.data.message);
      });
    });
    /** 番号を付けずに、ほかのワーカーに送る */
    const post = (message: unknown) => worker.postMessage({ type: "post", message });
    return { worker, received, post };
  };
  /** ワーカーどうしのチャンネルに、ページから加わる（この決まりより前の版のタブを真似る） */
  const joinPeers = () => {
    const channel = new BroadcastChannel(`${namespace}:peers`);
    cleanups.push(() => channel.close());
    const messages: PeerMessage[] = [];
    channel.addEventListener("message", (event: MessageEvent<PeerMessage>) => {
      messages.push(event.data);
    });
    return { channel, messages };
  };
  return { server, open, signIn, openLegacyLeader, joinPeers };
}

/** 版が合わない失敗で、相手の番号が peerVersion であることを確かめる */
async function expectMismatch(call: Promise<unknown>, peerVersion: number | null) {
  const error = await call.then(
    () => {
      throw new Error("失敗するはずが、成功した");
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProtocolMismatchError);
  expect(error).toMatchObject({ peerVersion, version: PROTOCOL_VERSION });
}

describe("1 つのタブ", () => {
  test("ログインして同期し、手元の DB から読み書きできる", async () => {
    const { server, open } = world();
    const feed = server.subscribe({ url: "https://example.com/feed.xml", title: "Example" });
    const article = server.deliver(feed.id, { title: "hello" });
    const { client } = open();

    expect(await client.isSignedIn()).toBe(false);
    expect(await client.restoreSession()).toBe(false);
    server.signInAs();
    expect(await client.restoreSession()).toBe(true);
    expect(await client.currentUser()).toEqual({ id: "user-1", email: "you@example.com" });
    const status = await client.syncNow();
    expect(status).toMatchObject({ signedIn: true, error: null, pending: 0 });

    expect((await client.listArticles()).map((a) => a.title)).toEqual(["hello"]);
    expect(await client.listFeeds()).toMatchObject([{ id: feed.id, title: "Example" }]);

    await client.setRead(article.id, true);
    expect((await client.getArticle(article.id))?.readAt).not.toBeNull();
    await client.syncNow();
    expect(server.inbox.get(article.id)?.readAt).not.toBeNull();
  });

  test("候補への操作は、タグにする操作が成功したときだけ、送り終えたあとに同期を頼む", async () => {
    const { server, open, signIn } = world();
    server.subscribe({ url: "https://example.com/feed.xml" });
    const tab = open();
    const { client } = tab;
    await signIn(tab);
    await client.syncNow();
    const syncs = () => server.requests.filter((r) => r.startsWith("GET /sync")).length;
    const before = syncs();

    // 除外だけのまとまりと、タグにする操作が失敗したまとまりでは、同期を頼まない
    expect(
      await client.applyTagCandidates("user-1", [
        { kind: "exclude", key: "share", label: "Share" },
      ]),
    ).toEqual([{ ok: true }]);
    server.maxTags = 0;
    expect(
      await client.applyTagCandidates("user-1", [{ kind: "promote", key: "rust", label: "Rust" }]),
    ).toEqual([expect.objectContaining({ ok: false, code: "tag_limit_reached" })]);
    // 続けてタグにする操作が成功すると、送り終えたあとに 1 回だけ頼む
    server.maxTags = 100;
    expect(
      await client.applyTagCandidates("user-1", [
        { kind: "promote", key: "ai", label: "AI" },
        { kind: "promote", key: "gpu", label: "GPU" },
      ]),
    ).toEqual([
      { ok: true, tagId: expect.any(String) },
      { ok: true, tagId: expect.any(String) },
    ]);
    await vi.waitFor(() => expect(syncs()).toBe(before + 1));
    const afterExclude = server.requests.indexOf("POST /tags/rejections");
    const lastPromote = server.requests.lastIndexOf("POST /tags");
    expect(
      server.requests.slice(afterExclude, lastPromote).filter((r) => r.startsWith("GET /sync")),
    ).toEqual([]);
    await vi.waitFor(async () =>
      expect((await client.listTags()).map((t) => t.name)).toEqual(["AI", "GPU"]),
    );
    // 頼んだのは 1 回だけ
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(syncs()).toBe(before + 1);
  });

  test("名前と説明を打ってタグを作ったら、作れたときだけ（201 でも 200 でも）同期を頼む", async () => {
    const { server, open, signIn } = world();
    server.subscribe({ url: "https://example.com/feed.xml" });
    const tab = open();
    const { client } = tab;
    await signIn(tab);
    await client.syncNow();
    const syncs = () => server.requests.filter((r) => r.startsWith("GET /sync")).length;

    // 断られたら頼まない
    server.maxTags = 0;
    await expect(client.createNamedTag("user-1", "Go", "")).rejects.toMatchObject({
      kind: "conflict",
      code: "tag_limit_reached",
    });
    const before = syncs();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(syncs()).toBe(before);

    server.maxTags = 100;
    expect(await client.createNamedTag("user-1", "Go", "プログラミング言語の Go")).toMatchObject({
      created: true,
      tag: { name: "Go", description: "プログラミング言語の Go" },
    });
    await vi.waitFor(() => expect(syncs()).toBe(before + 1));
    await vi.waitFor(async () =>
      expect(await client.listTags()).toEqual([
        expect.objectContaining({ name: "Go", description: "プログラミング言語の Go" }),
      ]),
    );
    // 同じ名前のタグが返ったときも頼む
    expect(await client.createNamedTag("user-1", "GO", "")).toMatchObject({ created: false });
    await vi.waitFor(() => expect(syncs()).toBe(before + 2));
  });

  test("タグを候補に戻したら、戻せたときだけ同期を頼み、同期で手元からタグが消える", async () => {
    const { server, open, signIn } = world();
    server.subscribe({ url: "https://example.com/feed.xml" });
    const go = server.addTag("Go");
    const tab = open();
    const { client } = tab;
    await signIn(tab);
    await client.syncNow();
    expect((await client.listTags()).map((t) => t.id)).toEqual([go.id]);
    const syncs = () => server.requests.filter((r) => r.startsWith("GET /sync")).length;

    // 届かなければ頼まない
    server.failNext(null, "network");
    await expect(client.returnTagToCandidates("user-1", go.id)).rejects.toMatchObject({
      kind: "network",
    });
    const before = syncs();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(syncs()).toBe(before);
    expect(server.tags.get(go.id)?.deleted).toBe(false);

    await client.returnTagToCandidates("user-1", go.id);
    await vi.waitFor(() => expect(syncs()).toBe(before + 1));
    await vi.waitFor(async () => expect(await client.listTags()).toEqual([]));
  });

  test("失敗は、種類（kind）と理由（code）の付いた ApiError として届く", async () => {
    const { server, open } = world();
    const { client } = open();
    server.signInAs();
    server.failNext(500);
    const error = (await client.restoreSession().catch((e: unknown) => e)) as ApiError;
    expect(error.name).toBe("ApiError");
    expect(error.kind).toBe("server");
    expect(error.code).toBe("injected");
    const empty = await client.createFolder("   ").catch((e: unknown) => e);
    expect(empty).toBeInstanceOf(Error);
  });

  test.each(["fetchArticleContent", "fetchTranslatedContent"] as const)(
    "記事を開いたときの本文（%s）が版で断られたら、同期と同じく止めた向きを出す（docs/decisions/local-first.md の 7）",
    async (method) => {
      const { server, open, signIn } = world();
      const feed = server.subscribe({ url: "https://example.com/feed.xml" });
      const article = server.deliver(feed.id, { summary: "要約" });
      server.pageContents.set(article.id, "<p>全文</p>");
      // 同期のあとの裏の先読みは未読の記事だけを取る。既読にしておき、開いたときにだけ取りにいくようにする
      // （先読みが先に全文を置いたり、取れなかった印を付けたりしないように）
      server.setArticleState(article.id, { read: true });
      const tab = open();
      const { client } = tab;
      await signIn(tab);
      expect(await client.syncNow()).toMatchObject({ error: null, apiVersion: null });
      server.apiVersion -= 1;

      const error = (await (method === "fetchArticleContent"
        ? client.fetchArticleContent(article.id, "page")
        : client.fetchTranslatedContent(article.id, 1)
      ).catch((e: unknown) => e)) as ApiError;

      expect(error.kind).toBe("api_version");
      expect(await client.status()).toMatchObject({
        error: "api_version",
        apiVersion: "server_outdated",
      });
    },
  );

  test("通信が要る操作が版で断られても、同期と操作キューは止めない（docs/decisions/local-first.md の 7）", async () => {
    const { server, open, signIn } = world();
    const tab = open();
    const { client } = tab;
    await signIn(tab);
    expect(await client.syncNow()).toMatchObject({ apiVersion: null });
    server.oldestClientVersion += 1;

    const error = (await client
      .subscribe("https://example.com/other.xml")
      .catch((e: unknown) => e)) as ApiError;

    expect(error.kind).toBe("api_version");
    expect(error.code).toBe("client_outdated");
    expect((await client.status()).apiVersion).toBeNull();
  });

  test("ワーカーを作り直しても（タブを開き直しても）、手元のデータとログインが残る", async () => {
    const { server, open, signIn } = world();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    const article = server.deliver(feed.id);
    const first = open();
    await signIn(first);
    await first.client.syncNow();
    // 送る前に閉じる（書き込んでから送るまで少し待つので、まだ送っていない操作が残る）
    await first.client.setStarred(article.id, true);
    expect(await first.client.countPending()).toBe(1);
    first.worker.terminate();

    const second = open();
    expect(await second.client.isSignedIn()).toBe(true);
    expect((await second.client.getArticle(article.id))?.starredAt).not.toBeNull();
    await vi.waitFor(async () => {
      expect(await second.client.countPending()).toBe(0);
    });
    expect(server.inbox.get(article.id)?.starredAt).not.toBeNull();
  });
});

describe("複数のタブ", () => {
  test("2 つめのタブは代表に頼んで読み書きし、変更はどちらのタブにも届く", async () => {
    const { server, open, signIn } = world();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    const article = server.deliver(feed.id);
    const first = open();
    await signIn(first);
    await first.client.syncNow();

    const second = open();
    expect((await second.client.listArticles()).map((a) => a.id)).toEqual([article.id]);
    await second.client.setStarred(article.id, true);
    expect((await first.client.getArticle(article.id))?.starredAt).not.toBeNull();
    await vi.waitFor(() => {
      expect(first.changes).toContainEqual(["articles"]);
      expect(second.changes).toContainEqual(["articles"]);
    });
  });

  test("あとから開いたタブにも、今の同期の様子が届く", async () => {
    const { open, signIn } = world();
    const first = open();
    await signIn(first);
    await first.client.syncNow();

    const second = open();
    await vi.waitFor(() => {
      expect(second.statuses.at(-1)).toMatchObject({ signedIn: true });
    });
  });

  test("代表のタブが閉じたら、ほかのタブが引き継ぎ、手元のデータも使い続けられる", async () => {
    const { server, open, signIn } = world();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    const article = server.deliver(feed.id);
    const first = open();
    await signIn(first);
    await first.client.syncNow();
    const second = open();
    expect(await second.client.isSignedIn()).toBe(true);

    first.worker.terminate();
    // 引き継ぐ前に頼んだ呼び出しも、新しい代表が答える
    expect((await second.client.listArticles()).map((a) => a.id)).toEqual([article.id]);
    await second.client.setRead(article.id, true);
    await second.client.syncNow();
    expect(server.inbox.get(article.id)?.readAt).not.toBeNull();
    // 番号の合う代表どうしの交代では、すべての表を読み直させない（読み込み直すたびに重くしない）
    expect(second.changes).not.toContainEqual([...TABLES].sort());
  });

  test("どのタブが代表かを画面に知らせ、代表のタブが閉じたら引き継いだ代表に替える", async () => {
    const { open } = world();
    const tabs = [open(), open(), open()] as [Tab, Tab, Tab];
    // 代表は、頼みの答えより先に知らされる（代表でないタブは、代表を知ってから頼みを送る）
    await Promise.all(tabs.map((tab) => tab.client.isSignedIn()));
    const first = tabs.find((tab) => tab.client.leader()?.self === true) as Tab;
    const id = first.client.leader()?.id;
    const others = tabs.filter((tab) => tab !== first);
    expect(others).toHaveLength(2);
    // 代表でないタブも、同じ代表（同じ ID）を知る
    for (const tab of others) expect(tab.client.leader()).toEqual({ id, self: false });

    // ページを移る前と同じく、窓口からワーカーを止める。止めたタブは、もう代表として扱わない
    first.client.stop();
    expect(first.client.leader()).toBeNull();
    // 残ったタブのどちらかが引き継ぎ、もう一方はその代表に替える（引き継ぐ前の頼みは、新しい代表が答える）
    await Promise.all(others.map((tab) => tab.client.isSignedIn()));
    await vi.waitFor(() => {
      const next = others.find((tab) => tab.client.leader()?.self === true);
      expect(next).toBeDefined();
      const rest = others.find((tab) => tab !== next) as Tab;
      expect(rest.client.leader()).toEqual({ id: next?.client.leader()?.id, self: false });
    });
    expect(others.map((tab) => tab.client.leader()?.id)).not.toContain(id);
  });

  test("3 つのタブで代表が 2 回入れ替わっても、どのタブからも使える", async () => {
    const { server, open, signIn } = world();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    server.deliver(feed.id);
    const tabs = [open(), open(), open()];
    await signIn(tabs[0] as Tab);
    await tabs[0]?.client.syncNow();

    tabs[0]?.worker.terminate();
    expect(await tabs[1]?.client.countUnread()).toMatchObject({ total: 1 });
    tabs[1]?.worker.terminate();
    expect(await tabs[2]?.client.countUnread()).toMatchObject({ total: 1 });
    const folderId = await tabs[2]?.client.createFolder("Tech");
    expect(folderId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await tabs[2]?.client.syncNow();
    expect([...server.folders.values()].map((f) => f.name)).toEqual(["Tech"]);
  });
});

describe("手元の DB を消したとき", () => {
  /** タブの画面に、手元の DB を消した知らせ（cleared）が届いた数を数える */
  const countCleared = (tab: Tab) => {
    const counter = { count: 0 };
    tab.client.onCleared(() => {
      counter.count += 1;
    });
    return counter;
  };

  test("ログアウトとユーザーの切り替えは、代表でないタブの画面にも知らせ、初めて使い始めたときは知らせない", async () => {
    const { server, open } = world();
    const first = open();
    const second = open();
    const cleared = [countCleared(first), countCleared(second)];
    // 手元にユーザーがいないときに、来たユーザーを入れる前に消したのは、知らせない
    server.signInAs();
    expect(await second.client.restoreSession()).toBe(true);
    await first.client.syncNow();
    expect(cleared.map((c) => c.count)).toEqual([0, 0]);

    // 別のタブなどで、別のユーザーでログインし直した
    server.signInAs({ id: "user-2", email: "other@example.com" });
    await second.client.syncNow();
    await vi.waitFor(() => expect(cleared.map((c) => c.count)).toEqual([1, 1]));

    await second.client.signOut();
    await vi.waitFor(() => expect(cleared.map((c) => c.count)).toEqual([2, 2]));
  });

  test("読書の記録を読む前に別のユーザーと分かったら、手元を消し、同期してそのユーザーを画面に知らせる", async () => {
    const { server, open, signIn } = world();
    const tab = open();
    await signIn(tab);
    await tab.client.syncNow();
    expect(tab.statuses.at(-1)?.user?.id).toBe("user-1");
    const cleared = countCleared(tab);

    // 別のタブなどで、別のユーザーでログインし直した。画面は前のユーザーのまま Dashboard を読む
    server.signInAs({ id: "user-2", email: "other@example.com" });
    const error = await tab.client
      .summarizeReading("user-1", {
        since: "2026-12-01T00:00:00+09:00",
        until: "2026-12-02T00:00:00+09:00",
        timeZone: "Asia/Tokyo",
      })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized", code: "account_changed" });
    expect(server.requests.filter((r) => r.startsWith("GET /activity/summary"))).toEqual([]);
    // ワーカーが同期を頼み、同期の様子で新しいユーザーが届く（画面は、それでユーザーを替える）
    await vi.waitFor(() => expect(tab.statuses.at(-1)?.user?.id).toBe("user-2"));
    expect(cleared.count).toBe(1);
  });

  test("画面のスレッドの求めが名乗りで断られたら、代表でないタブからも確かめ直しを頼め、別のユーザーなら手元を消して同期する", async () => {
    const { server, open, signIn } = world();
    const leader = open();
    await signIn(leader);
    await leader.client.syncNow();
    const follower = open();
    await vi.waitFor(() => expect(follower.client.leader()?.self).toBe(false));
    const cleared = countCleared(leader);

    // 同じユーザーなら、手元を消さずに false
    server.requests.length = 0;
    expect(await follower.client.reconfirmUser("user-1")).toBe(false);
    expect(server.requests).toEqual(["GET /me"]);
    expect(cleared.count).toBe(0);

    // 別のタブで別のユーザーにログインし直した。確かめ直しで替え、そのユーザーで同期する
    server.signInAs({ id: "user-2", email: "other@example.com" });
    expect(await follower.client.reconfirmUser("user-1")).toBe(true);
    await vi.waitFor(() => expect(leader.statuses.at(-1)?.user?.id).toBe("user-2"));
    await vi.waitFor(() =>
      expect(server.requests.some((request) => request.startsWith("GET /sync"))).toBe(true),
    );
    expect(cleared.count).toBe(1);
    // 替えたあとに、替わる前の断りが遅れて届いても、確かめ直さない
    server.requests.length = 0;
    expect(await follower.client.reconfirmUser("user-1")).toBe(true);
    expect(server.requests.filter((request) => request === "GET /me")).toEqual([]);
  });

  test("利用者の指標を読む前に別のユーザーと分かったら、手元を消し、同期してそのユーザーを画面に知らせる", async () => {
    const { server, open, signIn } = world();
    const tab = open();
    await signIn(tab);
    await tab.client.syncNow();
    expect(tab.statuses.at(-1)?.user?.id).toBe("user-1");
    const cleared = countCleared(tab);

    // 別のタブなどで、別のユーザーでログインし直した。画面は前のユーザーのまま Issues のタブを読む
    server.signInAs({ id: "user-2", email: "other@example.com" });
    const error = await tab.client.checkUserHealth("user-1", {}).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized", code: "account_changed" });
    expect(server.requests.filter((r) => r.startsWith("GET /health"))).toEqual([]);
    await vi.waitFor(() => expect(tab.statuses.at(-1)?.user?.id).toBe("user-2"));
    expect(cleared.count).toBe(1);
  });

  test("名前からタグを作る前に別のユーザーと分かったら、作らずに手元を消し、同期してそのユーザーを画面に知らせる", async () => {
    const { server, open, signIn } = world();
    const tab = open();
    await signIn(tab);
    await tab.client.syncNow();
    const cleared = countCleared(tab);

    server.signInAs({ id: "user-2", email: "other@example.com" });
    const error = await tab.client.createNamedTag("user-1", "Go", "").catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized", code: "account_changed" });
    expect(server.requests.filter((r) => r === "POST /tags")).toEqual([]);
    await vi.waitFor(() => expect(tab.statuses.at(-1)?.user?.id).toBe("user-2"));
    expect(cleared.count).toBe(1);
  });

  test("タグを候補に戻す前に別のユーザーと分かったら、消さずに手元を消し、同期してそのユーザーを画面に知らせる", async () => {
    const { server, open, signIn } = world();
    const go = server.addTag("Go");
    const tab = open();
    await signIn(tab);
    await tab.client.syncNow();
    const cleared = countCleared(tab);

    server.signInAs({ id: "user-2", email: "other@example.com" });
    const error = await tab.client.returnTagToCandidates("user-1", go.id).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized", code: "account_changed" });
    expect(server.requests.filter((r) => r.startsWith("DELETE /tags/"))).toEqual([]);
    await vi.waitFor(() => expect(tab.statuses.at(-1)?.user?.id).toBe("user-2"));
    expect(cleared.count).toBe(1);
  });
});

describe("セッションが切れたとき", () => {
  test("ほかのタブでログインし直して戻ってきたら、代表のタブの止まっていた同期を再開する", async () => {
    const { server, open, signIn } = world();
    const first = open();
    await signIn(first);
    await first.client.syncNow();
    server.expireSession();
    expect(await first.client.syncNow()).toMatchObject({ signedIn: true, error: "unauthorized" });

    // 2 つめのタブで Google のログインを通り、戻ってきた
    server.signInAs();
    const second = open();
    expect(await second.client.restoreSession()).toBe(true);
    await vi.waitFor(() => {
      expect(first.statuses.at(-1)).toMatchObject({ signedIn: true, error: null });
    });
  });
});

describe("代表が名乗り直したときと、代表が替わったとき", () => {
  test("タブを開き足しても、ほかのタブが頼んで答えを待っている呼び出しを二重に動かさない", async () => {
    const { server, open } = world();
    const first = open();
    expect(await first.client.isSignedIn()).toBe(false);
    const second = open();
    expect(await second.client.isSignedIn()).toBe(false);

    let released = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = () => {
        released = true;
        resolve();
      };
    });
    let verifications = 0;
    server.onRequest = async (path) => {
      // 確かめている間に届いた /me だけを数える（終わったあとの同期の /me は数えない）
      if (path === "GET /me" && !released) {
        verifications += 1;
        await held;
      }
    };
    server.signInAs();
    const signingIn = second.client.restoreSession();
    await vi.waitFor(() => expect(verifications).toBe(1));
    // 3 つめのタブを開くと、代表が名乗り直す
    const third = open();
    expect(await third.client.countPending()).toBe(0);
    release();
    await signingIn;
    expect(verifications).toBe(1);
    expect(await first.client.isSignedIn()).toBe(true);
  });

  test("ワークスペースを作った代表が応答前に閉じても、同じ ID でやり直す", async () => {
    const { server, open, signIn } = world();
    const first = open();
    await signIn(first);
    await first.client.syncNow();
    const second = open();
    await second.client.listWorkspaces();
    const dropping = Promise.withResolvers<void>();
    const dropped = Promise.withResolvers<string>();
    first.worker.addEventListener("message", (event: MessageEvent) => {
      if (event.data.type === "droppingWorkspaceResult") dropping.resolve();
      if (event.data.type === "droppedWorkspaceResult") dropped.resolve(event.data.id);
    });
    first.worker.postMessage({ type: "dropWorkspaceResult" });
    await dropping.promise;
    const created = second.client.createWorkspace("Public");
    const originalId = await dropped.promise;
    first.worker.terminate();
    expect(await created).toBe(originalId);
    expect((await second.client.listWorkspaces()).map((workspace) => workspace.id)).toEqual([
      originalId,
    ]);
    await second.client.syncNow();
    expect([...server.workspaces.keys()]).toEqual([originalId]);
  });

  test("一覧から元の記事を開いた記録を積んだ代表が応答前に閉じても、送り直しで 1 件にする", async () => {
    const { server, open, signIn } = world();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    const first = open();
    await signIn(first);
    await first.client.syncNow();
    const second = open();
    await second.client.countPending();
    const dropping = Promise.withResolvers<void>();
    const dropped = Promise.withResolvers<void>();
    first.worker.addEventListener("message", (event: MessageEvent) => {
      if (event.data.type === "droppingWorkspaceResult") dropping.resolve();
      if (event.data.type === "droppedWorkspaceResult") dropped.resolve();
    });
    first.worker.postMessage({ type: "dropNextResult" });
    await dropping.promise;
    const recorded = second.client.recordLinkOpen({
      articleId: article.id,
      kind: "original",
      url: "https://example.com/post",
      viewEventId: null,
      userId: null,
    });
    // 代表は積んだが、答えは届かない。代表が閉じると、次の代表に同じ頼みを送り直す
    await dropped.promise;
    first.worker.terminate();
    await recorded;
    await second.client.syncNow();
    expect([...server.links.values()].map((link) => link.url)).toEqual([
      "https://example.com/post",
    ]);
  });

  test("同じ名前のフォルダにまとめたあと代表が替わっても、画面が持っている前の ID で操作できる", async () => {
    const { server, open, signIn } = world();
    const first = open();
    await signIn(first);
    await first.client.syncNow();
    // 別の端末で、同じ名前のフォルダを作っていた（この端末にはまだ届いていない）
    const existing = server.createFolder("Tech");
    const second = open();
    const folderId = await second.client.createFolder("Tech");
    await second.client.syncNow();
    expect(server.folders.size).toBe(1);

    first.worker.terminate();
    await second.client.renameFolder(folderId, "Technology");
    await second.client.syncNow();
    expect(server.folders.get(existing.id)?.name).toBe("Technology");
    expect(await second.client.countPending()).toBe(0);
  });
});

describe("DB を開けなかったとき", () => {
  test("待っている呼び出しも、そのあとの呼び出しも、止まらずに失敗で返す", async () => {
    const { open } = world();
    const { client } = open("failing");
    const first = await client.isSignedIn().catch((e: unknown) => e);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toContain("OPFS を開けない");
    // そのあとに呼んでも、もう一度開こうとして、また失敗で返す
    const second = await client.listArticles().catch((e: unknown) => e);
    expect((second as Error).message).toContain("OPFS を開けない");
  });

  test("ロックを放すので、ほかのタブが代表になれ、開けなかったタブもその代表に頼んで使える", async () => {
    const { open, signIn } = world();
    const failing = open("failing");
    await expect(failing.client.isSignedIn()).rejects.toThrow("OPFS を開けない");

    const ok = open();
    await signIn(ok);
    expect(await failing.client.isSignedIn()).toBe(true);
  });
});

describe("版の違うタブが混ざったとき", () => {
  test("代表の番号が違うと、あとから開いたタブの呼び出しはすぐ失敗し、代表は処理しない", async () => {
    const { open, signIn } = world();
    const other = open("other-version");
    await signIn(other);
    await other.client.syncNow();

    const tab = open();
    await expectMismatch(tab.client.createFolder("Tech"), PROTOCOL_VERSION + 1);
    await expectMismatch(tab.client.isSignedIn(), PROTOCOL_VERSION + 1);
    expect(await other.client.listFolders()).toEqual([]);
  });

  test("代表が番号を名乗らない（この決まりより前の版）と、頼みを送らずにすぐ失敗し、その知らせも画面に渡さない", async () => {
    const { open, openLegacyLeader } = world();
    const legacy = await openLegacyLeader();
    const tab = open();
    let cleared = 0;
    tab.client.onCleared(() => {
      cleared += 1;
    });
    await expectMismatch(tab.client.createFolder("Tech"), null);
    await expectMismatch(tab.client.isSignedIn(), null);
    expect(legacy.received).toEqual([]);

    legacy.post({ type: "changed", tables: ["folders"] });
    legacy.post({ type: "status", status: { signedIn: true } });
    legacy.post({ type: "cleared" });
    legacy.post({ type: "changed", version: PROTOCOL_VERSION + 1, tables: ["feeds"] });
    legacy.post({ type: "status", version: PROTOCOL_VERSION + 1, status: { signedIn: true } });
    // 手元を消した知らせも、版が合うまで受けない（docs/decisions/notifications.md の 4）
    legacy.post({ type: "cleared", version: PROTOCOL_VERSION + 1 });
    // 同じ送り手の知らせは、送った順に届く。番号の合う知らせが画面に届いたら、その前の知らせも
    // タブのワーカーに届いている
    const marker = { signedIn: false, marker: true };
    legacy.post({ type: "status", version: PROTOCOL_VERSION, status: marker });
    await vi.waitFor(() => expect(tab.statuses).toEqual([marker]));
    expect(tab.changes).toEqual([]);
    expect(cleared).toBe(0);
    // 頼みを送っていれば、たいていはここまでに届いている（届く順の保証はない）
    expect(legacy.received).toEqual([]);
  });

  test("番号のない頼み（この決まりより前の版のタブ）と番号の違う頼みは、代表が処理せずに失敗を返す", async () => {
    const { open, signIn, joinPeers } = world();
    const leader = open();
    await signIn(leader);
    const { channel, messages } = joinPeers();
    const call = { type: "call", method: "createFolder", from: "old-tab" } as const;
    channel.postMessage({ ...call, id: 1, args: ["Tech", crypto.randomUUID()] });
    channel.postMessage({
      ...call,
      version: PROTOCOL_VERSION + 1,
      id: 2,
      args: ["News", crypto.randomUUID()],
    });

    await vi.waitFor(() => {
      expect(messages.filter((m) => m.type === "result")).toHaveLength(2);
    });
    for (const id of [1, 2]) {
      expect(messages).toContainEqual({
        type: "result",
        to: "old-tab",
        id,
        result: {
          ok: false,
          error: expect.objectContaining({
            name: "ProtocolMismatchError",
            peerVersion: PROTOCOL_VERSION,
          }),
        },
      });
    }
    expect(await leader.client.listFolders()).toEqual([]);
  });

  test("答えを待っている間に代表が閉じ、番号の合わない代表に替わったら、待っていた呼び出しもすぐ失敗する", async () => {
    const { server, open } = world();
    const first = open();
    expect(await first.client.isSignedIn()).toBe(false);
    // 次の代表を待つ順：番号の違うタブ、そのあとに頼むタブ
    const other = open("other-version");
    // 番号の違うタブは、代表に頼めない（ワーカーが動き、代表のロックを待ち始めたことを確かめる）
    await expect(other.client.isSignedIn()).rejects.toMatchObject({
      name: "ProtocolMismatchError",
      peerVersion: PROTOCOL_VERSION,
    });
    const tab = open();
    expect(await tab.client.isSignedIn()).toBe(false);

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // ログインを確かめている間は答えない
    server.signInAs();
    let holding = 0;
    server.onRequest = async (path) => {
      if (path === "GET /me") {
        holding += 1;
        await held;
      }
    };
    const waiting = tab.client.restoreSession();
    await vi.waitFor(() => expect(holding).toBeGreaterThan(0));
    first.worker.terminate();
    await expectMismatch(waiting, PROTOCOL_VERSION + 1);
    release();
  });

  test("番号の合わない代表が閉じたら、代表を引き継いだタブにも、番号の合う代表に替わったタブにも、すべての表と同期の様子が届き、使える", async () => {
    const { open, signIn, joinPeers } = world();
    const other = open("other-version");
    await signIn(other);
    await other.client.syncNow();
    const tabs = [open(), open()] as const;
    for (const tab of tabs) await expectMismatch(tab.client.isSignedIn(), PROTOCOL_VERSION + 1);
    tabs[0].statuses.length = 0;
    tabs[1].statuses.length = 0;

    // 番号の合わない代表の知らせは、画面に渡さない（届く順の保証のある確かめは、番号を名乗らない
    // 代表のテストでする。ここでは、ページに届いたあとに確かめるだけ）
    const { messages } = joinPeers();
    await other.client.createFolder("Tech");
    await vi.waitFor(() => {
      expect(messages).toContainEqual(expect.objectContaining({ type: "changed" }));
    });
    for (const tab of tabs) {
      expect(tab.changes).toEqual([]);
      expect(tab.statuses).toEqual([]);
    }

    other.worker.terminate();
    for (const tab of tabs) {
      await vi.waitFor(() => {
        expect(tab.changes).toContainEqual([...TABLES].sort());
        expect(tab.statuses.at(-1)).toMatchObject({ signedIn: true });
      });
      expect((await tab.client.listFolders()).map((f) => f.name)).toEqual(["Tech"]);
    }
  });

  test("番号の合わない代表が閉じて代表のロックを取ったら、DB を開いている間の呼び出しも失敗させず、代表になってから受ける", async () => {
    const { open, signIn } = world();
    const other = open("other-version");
    await signIn(other);
    await other.client.syncNow();
    const tab = open("slow");
    await expectMismatch(tab.client.isSignedIn(), PROTOCOL_VERSION + 1);
    const opening = new Promise<void>((resolve) => {
      tab.worker.addEventListener("message", (event: MessageEvent) => {
        if (event.data.type === "opening") resolve();
      });
    });

    other.worker.terminate();
    await opening;
    const creating = tab.client.createFolder("Tech");
    // 同じワーカーへの送りは、送った順に届く（呼び出しは、DB を開いている間に届く）
    tab.worker.postMessage({ type: "open" });
    const folderId = await creating;
    expect((await tab.client.listFolders()).map((f) => f.id)).toEqual([folderId]);
  });

  test("番号の合わない代表が閉じたあと DB を開けなくても、閉じた代表のせいにせず、番号の合う代表が来たら読み直させて使える", async () => {
    const { open, signIn } = world();
    const other = open("other-version");
    await signIn(other);
    const failing = open("failing");
    await expectMismatch(failing.client.isSignedIn(), PROTOCOL_VERSION + 1);

    other.worker.terminate();
    // ロックを取り、DB を開けずに放したあとは、DB の失敗で返る（閉じた代表の番号では返さない）
    await vi.waitFor(async () => {
      const error = await failing.client.isSignedIn().catch((e: unknown) => e);
      expect((error as Error).message).toContain("OPFS を開けない");
    });

    const ok = open();
    expect(await ok.client.isSignedIn()).toBe(true);
    await vi.waitFor(() => {
      expect(failing.changes).toContainEqual([...TABLES].sort());
      expect(failing.statuses.at(-1)).toMatchObject({ signedIn: true });
    });
    expect(await failing.client.isSignedIn()).toBe(true);
  });
});
