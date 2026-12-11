import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createArticlePdfApi } from "../src";
import { ApiError, apiVersionRefusal, errorFromBody } from "../src/api/errors";
import spec from "../src/api/openapi.json";
import { CURSOR_KEY } from "../src/db/synced";
import {
  NOTIFY_DEBOUNCE_MS,
  PERIODIC_SYNC_MS,
  RETRY_DELAYS_MS,
  SyncScheduler,
  type SyncStatus,
  WRITE_DEBOUNCE_MS,
} from "../src/sync/scheduler";
import { USER } from "./fake-sendo";
import { setup } from "./helpers";

// sendo に版が合わないと断られたときの扱い（docs/decisions/local-first.md の 7）。偽の sendo は、本物と
// 同じく（sendo の docs/decisions/api-version.md の 3）Sendo-Api-Version のヘッダーを比べて 412 で断る。画面と同じく、ReaderCore の窓口と同期の予定（SyncScheduler）から呼ぶ

const VERSION = Number(spec.info.version);

const patches = (requests: string[]) => requests.filter((r) => r.startsWith("PATCH /articles/"));

async function scheduled(options: Parameters<typeof setup>[0] = {}) {
  const context = await setup(options);
  const statuses: SyncStatus[] = [];
  const scheduler = new SyncScheduler(context.core, {
    onStatus: (status) => statuses.push(status),
  });
  return { ...context, scheduler, statuses };
}

/** 3 つの記事を同期で手元に置き、既読の操作を 3 つ積む（送る前） */
async function threePendingReads() {
  const context = await scheduled();
  const { server, core } = context;
  const feed = server.subscribe({ url: "https://example.com/feed.xml" });
  const articles = [server.deliver(feed.id), server.deliver(feed.id), server.deliver(feed.id)];
  await core.sync();
  for (const article of articles) await core.setRead(article.id, true);
  expect(await core.countPending()).toBe(3);
  server.requests.length = 0;
  return { ...context, feed, articles };
}

/** 最初の PATCH が届いたときに、sendo を版の合わない状態にする */
function refuseFromFirstPatch(
  server: Awaited<ReturnType<typeof setup>>["server"],
  direction: "client_outdated" | "server_outdated",
) {
  server.onRequest = async (path) => {
    if (!path.startsWith("PATCH /articles/")) return;
    server.onRequest = null;
    if (direction === "client_outdated") server.oldestClientVersion = VERSION + 1;
    else server.apiVersion = VERSION - 1;
  };
}

describe("版の名乗り", () => {
  test("すべてのリクエストに、写した OpenAPI の info.version を版のヘッダーで付ける", async () => {
    const { server, core, articles } = await threePendingReads();
    await core.sync();

    expect(patches(server.requests)).toHaveLength(3);
    expect(await core.countPending()).toBe(0);
    for (const article of articles) expect(server.inbox.get(article.id)?.readAt).not.toBeNull();
    // /me、操作、同期のどれにも付いている
    expect(server.requests.length).toBeGreaterThan(3);
    expect(server.apiVersionHeaders.slice(-server.requests.length)).toEqual(
      server.requests.map(() => spec.info.version),
    );
  });

  test("ログアウト、記事の本文と PDF（画面のスレッドの窓口）にも付ける", async () => {
    const { server, core, scheduler } = await scheduled();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    const article = server.deliver(feed.id, { content: "<p>本文</p>" });
    server.pdfs.set(article.id, new TextEncoder().encode("%PDF-1.4\n%%EOF\n"));
    await core.sync();
    server.apiVersionHeaders.length = 0;
    server.requests.length = 0;

    await core.fetchArticleContent(article.id);
    const pdfApi = createArticlePdfApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: server.fetch,
    });
    expect(await pdfApi.fetch(article.id)).not.toBeNull();
    await core.signOut();
    await scheduler.syncNow();

    expect(server.requests).toEqual(
      expect.arrayContaining([
        `GET /articles/${article.id}/content`,
        `GET /articles/${article.id}/pdf`,
        "POST /auth/logout",
      ]),
    );
    expect(server.apiVersionHeaders).toEqual(server.requests.map(() => spec.info.version));
    scheduler.stop();
  });
});

describe("412 の見分け", () => {
  test.each([
    ["client_outdated", "client_outdated"],
    ["server_outdated", "server_outdated"],
    ["invalid_api_version", "invalid_api_version"],
    // 知らないコードの 412 も、invalid_api_version と同じに扱う
    ["something_new", "invalid_api_version"],
  ] as const)("412 の %s は api_version で、向きは %s", (code, direction) => {
    const error = errorFromBody(412, { error: { code, message: "refused" } });
    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe("api_version");
    expect(apiVersionRefusal(error)).toBe(direction);
  });

  test("ほかの失敗は向きを持たない", () => {
    expect(apiVersionRefusal(errorFromBody(400, { error: { code: "client_outdated" } }))).toBe(
      null,
    );
    expect(apiVersionRefusal(new Error("x"))).toBe(null);
  });
});

describe("版が合わないと断られたら、止めて残す", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each(["client_outdated", "server_outdated"] as const)(
    "最初の操作を %s で断られたら、3 つとも手元に残り、反映も戻らず、止まった向きが読める",
    async (direction) => {
      const { server, core, scheduler, articles } = await threePendingReads();
      refuseFromFirstPatch(server, direction);

      await scheduler.syncNow();

      expect(scheduler.status).toMatchObject({ error: "api_version", apiVersion: direction });
      expect(await core.countPending()).toBe(3);
      // 1 つめで止め、続きは送らない。同期（pull）にも進まない
      expect(patches(server.requests)).toHaveLength(1);
      expect(server.requests.some((r) => r.startsWith("GET /sync"))).toBe(false);
      for (const article of articles) {
        expect((await core.getArticle(article.id))?.readAt).not.toBeNull();
        expect(server.inbox.get(article.id)?.readAt).toBeNull();
      }
      scheduler.stop();
    },
  );

  test.each([
    ["invalid_api_version", { status: 412, code: "invalid_api_version" }],
    ["知らないコード", 412],
  ] as const)("%s の 412 で断られても、操作は残り、止まった状態が読める", async (_, failure) => {
    const { server, core, scheduler } = await threePendingReads();
    server.onRequest = async (path) => {
      if (!path.startsWith("PATCH /articles/")) return;
      server.onRequest = null;
      server.failNext(failure);
    };

    await scheduler.syncNow();

    expect(scheduler.status).toMatchObject({
      error: "api_version",
      apiVersion: "invalid_api_version",
    });
    expect(await core.countPending()).toBe(3);
    scheduler.stop();
  });

  test("版が合うように直して次の同期を回すと、残った操作が積んだ順に送られ、止まった状態が消える", async () => {
    const { server, core, scheduler, articles } = await threePendingReads();
    refuseFromFirstPatch(server, "server_outdated");
    await scheduler.syncNow();
    expect(scheduler.status.apiVersion).toBe("server_outdated");

    // sendo を上げた。止めている間は短い間隔ではやり直さず、一定の間隔で試す
    server.apiVersion = VERSION;
    server.requests.length = 0;
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(server.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(PERIODIC_SYNC_MS - RETRY_DELAYS_MS[0]);

    expect(patches(server.requests)).toEqual(
      articles.map((article) => `PATCH /articles/${article.id}`),
    );
    expect(await core.countPending()).toBe(0);
    for (const article of articles) expect(server.inbox.get(article.id)?.readAt).not.toBeNull();
    expect(scheduler.status).toMatchObject({ error: null, apiVersion: null });
    scheduler.stop();
  });

  test("同期（pull）が断られたら、手元の DB を変えず、カーソルを捨てない", async () => {
    const { server, core, scheduler, db } = await scheduled();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    server.deliver(feed.id);
    await scheduler.syncNow();
    const cursor = await db.all<{ value: string }>("select value from settings where key = ?", [
      CURSOR_KEY,
    ]);
    expect(cursor).toHaveLength(1);
    const before = await core.listArticles();
    const added = server.deliver(feed.id);
    server.onRequest = async (path) => {
      if (path !== "GET /sync") return;
      server.onRequest = null;
      server.apiVersion = VERSION - 1;
    };

    await scheduler.syncNow();

    expect(scheduler.status).toMatchObject({ error: "api_version", apiVersion: "server_outdated" });
    expect(await core.listArticles()).toEqual(before);
    expect(
      await db.all<{ value: string }>("select value from settings where key = ?", [CURSOR_KEY]),
    ).toEqual(cursor);

    // 直したら、残したカーソルの続きから取る（最初から同期し直さない）
    server.apiVersion = VERSION;
    server.requests.length = 0;
    await scheduler.syncNow();
    const syncs = server.requests.filter((r) => r.startsWith("GET /sync"));
    expect(syncs).toHaveLength(1);
    expect(new URLSearchParams(syncs[0]?.split("?")[1]).get("cursor")).toBe(cursor[0]?.value);
    expect((await core.listArticles()).map((article) => article.id)).toContain(added.id);
    expect(scheduler.status.apiVersion).toBeNull();
    scheduler.stop();
  });

  test("断られている間に操作を足すと、手元に反映して積み、送らない", async () => {
    const { server, core, scheduler, articles } = await threePendingReads();
    refuseFromFirstPatch(server, "client_outdated");
    await scheduler.syncNow();
    // 送れば通る sendo にしておき、送らないことを確かめる
    server.oldestClientVersion = VERSION;
    server.requests.length = 0;

    // 最後に積んだ操作（3 つめの記事）にまとまらないよう、1 つめの記事にスターを付ける
    const [first] = articles;
    if (first === undefined) throw new Error("記事がない");
    await core.setStarred(first.id, true);
    scheduler.requestSoon();
    await vi.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS * 4);

    expect(server.requests).toEqual([]);
    expect((await core.getArticle(first.id))?.starredAt).not.toBeNull();
    expect(await core.countPending()).toBe(4);
    expect(scheduler.status).toMatchObject({ apiVersion: "client_outdated", pending: 4 });
    scheduler.stop();
  });

  test("同期の途中に書き込んでいても、断られたあとは一定の間隔まで送り直さない", async () => {
    const { server, core, scheduler, articles } = await threePendingReads();
    server.onRequest = async (path) => {
      if (!path.startsWith("PATCH /articles/")) return;
      server.onRequest = null;
      server.oldestClientVersion = VERSION + 1;
      // 送っている途中に、利用者が書き込む（まだ止めていないので、書き込みのあとの送信を予定する）
      await core.setStarred(articles[0]?.id ?? "", true);
      scheduler.requestSoon();
    };

    scheduler.requestNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.status.apiVersion).toBe("client_outdated");
    const sent = server.requests.length;
    await vi.advanceTimersByTimeAsync(PERIODIC_SYNC_MS - 1);
    expect(server.requests).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.requests.length).toBeGreaterThan(sent);
    scheduler.stop();
  });

  test("同期の途中に通知の接続がつながったら、断られたあとも、すぐもう一度同期する", async () => {
    const { server, scheduler } = await threePendingReads();
    server.onRequest = async (path) => {
      if (!path.startsWith("PATCH /articles/")) return;
      server.onRequest = null;
      server.apiVersion = VERSION - 1;
      // 古い sendo が断っている間に sendo が上がり、新しい sendo に通知の接続がつながった
      scheduler.requestNotified();
    };

    scheduler.requestNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.status.apiVersion).toBe("server_outdated");
    server.apiVersion = VERSION;
    await vi.advanceTimersByTimeAsync(NOTIFY_DEBOUNCE_MS);
    expect(scheduler.status).toMatchObject({ error: null, apiVersion: null, pending: 0 });
    scheduler.stop();
  });

  test("記事を開いたときの本文が断られたら、同期と同じく止め、表示中の本文は残す", async () => {
    const { server, core, scheduler } = await scheduled();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    const article = server.deliver(feed.id, { summary: "要約" });
    server.pageContents.set(article.id, "<p>全文</p>");
    await scheduler.syncNow();
    const shown = await core.getArticleContent(article.id, "page");
    // 届かないだけなら止めない
    server.failNext("network");
    await core.fetchArticleContent(article.id, "page").catch(() => undefined);
    expect(scheduler.status.apiVersion).toBeNull();
    server.apiVersion = VERSION - 1;

    const error = await core.fetchArticleContent(article.id, "page").catch((e: unknown) => e);

    expect(apiVersionRefusal(error)).toBe("server_outdated");
    expect(scheduler.status).toMatchObject({ error: "api_version", apiVersion: "server_outdated" });
    expect(await core.getArticleContent(article.id, "page")).toEqual(shown);
    // 止めている間は、書き込みのあとに送らない
    server.requests.length = 0;
    await core.setRead(article.id, true);
    scheduler.requestSoon();
    await vi.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS * 4);
    expect(server.requests).toEqual([]);
    scheduler.stop();
  });

  test("同期のあとの本文の先読みが断られたら、同期と同じく止める", async () => {
    const { server, scheduler } = await scheduled({ prefetchContents: 3 });
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    for (let i = 0; i < 3; i += 1) {
      server.pageContents.set(server.deliver(feed.id).id, "<p>全文</p>");
    }
    // 同期は通り、そのあと裏で全文を先に取るときに、sendo の版が合わなくなっている
    server.onRequest = async (path) => {
      if (!/^GET \/articles\/[^/]+\/content$/.test(path)) return;
      server.onRequest = null;
      server.oldestClientVersion = VERSION + 1;
    };

    await scheduler.syncNow();
    expect(scheduler.status.lastSyncedAt).not.toBeNull();
    // 先読みは同期の結果を待たせずに裏で動く
    await vi.advanceTimersByTimeAsync(100);
    expect(scheduler.status.apiVersion).toBe("client_outdated");
    expect(scheduler.status.error).toBe("api_version");
    expect(server.requests.filter((r) => r.includes("/content"))).toHaveLength(1);
    scheduler.stop();
  });

  test("タグの候補をまとめて送る途中で断られたら、残りは送らず、同期は止めない", async () => {
    const { server, core, scheduler } = await scheduled();
    await core.sync();
    let posts = 0;
    server.onRequest = async (path) => {
      if (path !== "POST /tags") return;
      posts += 1;
      // 1 件目は通り、2 件目から sendo の版が合わなくなる
      if (posts === 2) server.oldestClientVersion = VERSION + 1;
    };

    const results = await core.applyTagCandidates(USER.id, [
      { kind: "promote", key: "a", label: "A" },
      { kind: "promote", key: "b", label: "B" },
      { kind: "promote", key: "c", label: "C" },
    ]);

    expect(posts).toBe(2);
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({ ok: true });
    for (const result of results.slice(1)) {
      expect(result).toMatchObject({ ok: false, kind: "api_version" });
    }
    expect(server.tags.size).toBe(1);
    // sendo に届かないとできない操作の断りでは、同期と操作キューは止めない
    expect(scheduler.status.apiVersion).toBeNull();
    scheduler.stop();
  });

  test("通信が要る操作が断られたら、その操作は失敗として返り、積んだ操作は残る", async () => {
    const { server, core, scheduler } = await threePendingReads();
    server.oldestClientVersion = VERSION + 1;

    const error = await core.subscribe("https://example.com/other.xml").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(apiVersionRefusal(error)).toBe("client_outdated");
    expect(await core.countPending()).toBe(3);
    expect(server.subscribeRequests).toEqual([]);
    // 同期と操作キューは、この操作では止めない（同期が断られたら、そちらで止まる）
    expect(scheduler.status.apiVersion).toBeNull();
    scheduler.stop();
  });

  test("ほかの 400 の誤りは、今までどおり操作を捨てて反映を戻す", async () => {
    const { server, core, scheduler, articles } = await threePendingReads();
    server.onRequest = async (path) => {
      if (!path.startsWith("PATCH /articles/")) return;
      server.onRequest = null;
      server.failNext(400);
    };

    await scheduler.syncNow();

    expect(scheduler.status).toMatchObject({ error: null, apiVersion: null });
    expect(await core.countPending()).toBe(0);
    const [rejected, ...rest] = articles;
    expect((await core.getArticle(rejected?.id ?? ""))?.readAt).toBeNull();
    for (const article of rest) expect(server.inbox.get(article.id)?.readAt).not.toBeNull();
    scheduler.stop();
  });

  test("ログアウトが 412 で断られたら、手元は消し、自動でログインせず、送り直す時機に送り直す", async () => {
    const { server, core, scheduler } = await threePendingReads();
    refuseFromFirstPatch(server, "server_outdated");
    await scheduler.syncNow();
    expect(scheduler.status.apiVersion).toBe("server_outdated");
    server.requests.length = 0;

    await core.signOut();
    await scheduler.syncNow();

    expect(server.requests).toEqual(["POST /auth/logout"]);
    expect(server.logouts).toBe(0);
    expect(await core.countPending()).toBe(0);
    expect(await core.listArticles()).toEqual([]);
    // 手元を消したので、止めた状態も消す
    expect(scheduler.status).toMatchObject({
      signedIn: false,
      logoutPending: true,
      apiVersion: null,
    });
    // 残ったクッキーで、自動ではログインしない
    expect(await core.restoreSession()).toBe(false);

    // sendo を上げたあと、送り直す時機にログアウトを送る
    server.apiVersion = VERSION;
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(server.logouts).toBe(1);
    expect(scheduler.status.logoutPending).toBe(false);
    scheduler.stop();
  });
});

describe("先読み", () => {
  test("記事の全文を先に取っているときに断られたら、ほかの記事を取りにいかずにやめる", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    const articles = [server.deliver(feed.id), server.deliver(feed.id), server.deliver(feed.id)];
    for (const article of articles) server.pageContents.set(article.id, "<p>全文</p>");
    await core.sync();
    server.onRequest = async (path) => {
      if (!/^GET \/articles\/[^/]+\/content$/.test(path)) return;
      server.onRequest = null;
      server.oldestClientVersion = VERSION + 1;
    };

    const error = await core.prefetchArticleContents(3).catch((e: unknown) => e);

    expect(apiVersionRefusal(error)).toBe("client_outdated");
    expect(server.pageContentRequests).toHaveLength(0);
    expect(server.requests.filter((r) => r.includes("/content"))).toHaveLength(1);
  });
});
