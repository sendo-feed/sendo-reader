import { describe, expect, test, vi } from "vitest";
import type { ApiError, Executor } from "../src";
import { createSendoApi } from "../src/api/client";
import { normalizeFolderName } from "../src/reader";
import { FOLDER_ID_PATTERN } from "../src/sync/ops";
import { pull } from "../src/sync/pull";
import { listPending } from "../src/sync/queue";
import { USER } from "./fake-sendo";
import { setup } from "./helpers";

/** 記事が 1 件ある状態で同期を済ませる */
async function withArticle() {
  const context = await setup();
  const feed = context.server.subscribe({ url: "https://example.com/feed.xml" });
  const article = context.server.deliver(feed.id, { title: "a" });
  await context.core.sync();
  return { ...context, feed, article };
}

/** 送らずに、差分の取り込みだけをする（送り終えていない操作が残ったまま取り込む場面） */
async function pullOnly(context: Awaited<ReturnType<typeof setup>>) {
  const api = createSendoApi({ baseUrl: "https://sendo.test/api/v1", fetch: context.server.fetch });
  return pull(context.db, api, {});
}

describe("購読の表示名", () => {
  test("手元で名前を変更し、同期を重ねても保ち、あとで送る。解除も同期する", async () => {
    const context = await setup();
    const { server, core } = context;
    const feed = server.subscribe({ url: "https://example.com/feed", title: "ニュース -除外" });
    await core.sync();
    await core.renameFeed(feed.id, "仮の名前");
    await core.renameFeed(feed.id, "  ニュース  ");
    expect(await core.countPending()).toBe(1);
    expect(await core.listFeeds()).toMatchObject([
      { title: "ニュース -除外", displayName: "ニュース" },
    ]);
    expect(feed.displayName).toBeNull();

    server.renameFeed(feed.id, "別の端末");
    await pullOnly(context);
    expect(await core.listFeeds()).toMatchObject([{ displayName: "ニュース" }]);
    await core.sync();
    expect(feed.displayName).toBe("ニュース");

    await core.renameFeed(feed.id, null);
    expect(await core.listFeeds()).toMatchObject([{ title: "ニュース -除外", displayName: null }]);
    await core.sync();
    expect(feed.displayName).toBeNull();

    server.renameFeed(feed.id, "MCP から変更");
    await core.sync();
    expect(await core.listFeeds()).toMatchObject([{ displayName: "MCP から変更" }]);
  });

  test("サーバーが表示名の変更を断ったらサーバーの名前に戻す", async () => {
    const { server, core, feed } = await withArticle();
    server.renameFeed(feed.id, "配信トピック");
    await core.sync();
    await core.renameFeed(feed.id, "手元だけの名前");
    server.onRequest = async (path) => {
      if (path === `PATCH /feeds/${feed.id}`) server.failNext(400);
    };
    const result = await core.sync();
    expect(result.push.rejected).toHaveLength(1);
    expect(await core.listFeeds()).toMatchObject([{ displayName: "配信トピック" }]);
  });
});

describe("既読とスター", () => {
  test("手元にすぐ反映し、同期で sendo に送る", async () => {
    const { server, core, article } = await withArticle();
    await core.setRead(article.id, true);
    await core.setStarred(article.id, true);

    expect(await core.getArticle(article.id)).toMatchObject({
      readAt: server.now,
      starredAt: server.now,
    });
    expect(await core.countPending()).toBe(1);
    expect(server.inbox.get(article.id)?.readAt).toBeNull();

    const result = await core.sync();
    expect(result.push.sent).toBe(1);
    expect(await core.countPending()).toBe(0);
    expect(server.inbox.get(article.id)).toMatchObject({
      readAt: server.now,
      starredAt: server.now,
    });
  });

  test("いくつかの記事をまとめて既読にし、変わったことは 1 回だけ知らせる", async () => {
    const { server, core, article, feed } = await withArticle();
    const second = server.deliver(feed.id, { title: "second" });
    await core.sync();
    let changes = 0;
    core.onChange(() => changes++);

    await core.setReadMany([article.id, second.id, article.id], true);
    expect(changes).toBe(1);
    expect((await core.countUnread()).total).toBe(0);
    await core.setReadMany([], true);
    expect(changes).toBe(1);

    await core.sync();
    expect(await core.countPending()).toBe(0);
    expect(server.inbox.get(article.id)?.readAt).not.toBeNull();
    expect(server.inbox.get(second.id)?.readAt).not.toBeNull();
  });

  test("届かなければ操作は残り、手元の変更も保ったまま、次の同期で送る", async () => {
    const { server, core, article } = await withArticle();
    await core.setRead(article.id, true);
    server.failNext("network");
    const error = await core.sync().catch((e: unknown) => e);
    expect((error as ApiError).kind).toBe("network");
    expect(await core.countPending()).toBe(1);
    expect((await core.getArticle(article.id))?.readAt).toEqual(expect.any(Number));

    await core.sync();
    expect(await core.countPending()).toBe(0);
    expect(server.inbox.get(article.id)?.readAt).toEqual(expect.any(Number));
  });

  test("まだ送っていない操作は、同期で届いた古い状態の上に重ね直す", async () => {
    const context = await withArticle();
    const { server, core, article } = context;
    await core.setRead(article.id, true);
    // 別の端末でスターを付けた（sendo ではまだ未読）
    server.setArticleState(article.id, { starred: true });

    await pullOnly(context);
    expect(await core.getArticle(article.id)).toMatchObject({
      starredAt: server.now,
      readAt: server.now,
    });
  });

  test("ぶつかったら、sendo が後から受けたほうを採る", async () => {
    const { server, core, article } = await withArticle();
    await core.setRead(article.id, true);
    await core.sync();
    // 別の端末で未読に戻した（あとから受けた）
    server.advance(1000);
    server.setArticleState(article.id, { read: false });
    await core.sync();
    expect((await core.getArticle(article.id))?.readAt).toBeNull();
  });

  test("最後の操作が同じ記事への既読・スターなら、1 つにまとめる", async () => {
    const { core, article, db } = await withArticle();
    await core.setRead(article.id, true);
    await core.setStarred(article.id, true);
    await core.setRead(article.id, false);
    const pending = await listPending(db);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.op).toMatchObject({
      kind: "setArticleState",
      articleId: article.id,
      read: false,
      starred: true,
    });
  });

  test("あいだに別の操作があれば、まとめない（送る順番を変えない）", async () => {
    const context = await withArticle();
    const { server, core, article } = context;
    await core.setRead(article.id, false);
    await core.markAllRead({ all: true });
    await core.setRead(article.id, false);
    expect((await listPending(context.db)).map((p) => p.op.kind)).toEqual([
      "setArticleState",
      "markRead",
      "setArticleState",
    ]);
    await core.sync();
    // 最後に未読に戻したので、sendo でも未読
    expect(server.inbox.get(article.id)?.readAt).toBeNull();
    expect((await core.getArticle(article.id))?.readAt).toBeNull();
  });

  test("送っている途中にまとめられた操作は、送り終えても消さずにもう一度送る", async () => {
    const { server, core, article } = await withArticle();
    await core.setRead(article.id, true);
    let changed = false;
    server.onRequest = async (path) => {
      if (path.startsWith("PATCH /articles/") && !changed) {
        changed = true;
        await core.setStarred(article.id, true);
      }
    };
    await core.sync();
    // まとめた操作を、同じ同期の中でもう一度送る
    expect(server.requests.filter((r) => r.startsWith("PATCH /articles/"))).toHaveLength(2);
    expect(await core.countPending()).toBe(0);
    expect(server.inbox.get(article.id)?.starredAt).toEqual(expect.any(Number));
  });

  test("スターを付けた書き込みを送っている途中に外すと、外したままで sendo にも届く（#583）", async () => {
    const { server, core, article } = await withArticle();
    await core.setStarred(article.id, true);
    let unstarred = false;
    server.onRequest = async (path) => {
      if (path.startsWith("PATCH /articles/") && !unstarred) {
        unstarred = true;
        await core.setStarred(article.id, false);
      }
    };
    await core.sync();
    expect(server.requests.filter((r) => r.startsWith("PATCH /articles/"))).toHaveLength(2);
    expect(server.inbox.get(article.id)?.starredAt).toBeNull();
    expect((await core.getArticle(article.id))?.starredAt).toBeNull();
    expect(await core.countPending()).toBe(0);
  });

  test("付けた書き込みを送り終えたあと、同期の途中に外しても、応答で付いた状態に戻さず、次の同期で届く（#583）", async () => {
    const { server, core, article } = await withArticle();
    await core.setStarred(article.id, true);
    let unstarred = false;
    server.onRequest = async (path) => {
      if (path.startsWith("GET /sync") && !unstarred) {
        unstarred = true;
        await core.setStarred(article.id, false);
      }
    };
    await core.sync();
    // 同期の応答は付いた状態だが、送っていない外す操作を重ね直す
    expect(server.inbox.get(article.id)?.starredAt).toEqual(expect.any(Number));
    expect((await core.getArticle(article.id))?.starredAt).toBeNull();
    expect(await core.countPending()).toBe(1);
    await core.sync();
    expect(server.inbox.get(article.id)?.starredAt).toBeNull();
    expect((await core.getArticle(article.id))?.starredAt).toBeNull();
    expect(await core.countPending()).toBe(0);
  });

  test("sendo になくなった記事への操作は捨て、手元からも消す", async () => {
    const { server, core, article } = await withArticle();
    await core.setStarred(article.id, true);
    server.inbox.delete(article.id);
    const result = await core.sync();
    expect(result.push.rejected.map((r) => r.error.kind)).toEqual(["not_found"]);
    expect(await core.getArticle(article.id)).toBeNull();
    expect(await core.countPending()).toBe(0);
  });

  test("サーバーの不具合やセッションの取り消しでは止め、操作を残す", async () => {
    const { server, core, article, db } = await withArticle();
    await core.setRead(article.id, true);
    // /me は通り、操作を送るところで 500
    server.failNext(null, 500);
    expect(((await core.sync().catch((e: unknown) => e)) as ApiError).kind).toBe("server");
    // 送っている途中でセッションが切れた
    server.onRequest = async (path) => {
      if (path.startsWith("PATCH /articles/")) server.expireSession();
    };
    expect(((await core.sync().catch((e: unknown) => e)) as ApiError).kind).toBe("unauthorized");
    expect(await db.all("select attempts from pending_ops")).toEqual([{ attempts: 2 }]);
    // 送る前に切れていれば（/me が 401）、送らない
    server.onRequest = null;
    expect(((await core.sync().catch((e: unknown) => e)) as ApiError).kind).toBe("unauthorized");
    expect(await db.all("select attempts from pending_ops")).toEqual([{ attempts: 2 }]);
    expect(core.isSignedIn()).toBe(true);
  });
});

describe("すべて既読", () => {
  test("押したときに手元にあった記事だけを既読にし、カーソルを境界に送る", async () => {
    const { server, core, feed, article } = await withArticle();
    await core.markAllRead({ all: true });
    expect((await core.getArticle(article.id))?.readAt).toBe(server.now);

    // 押したあと、送る前に届いた記事は未読のまま
    const later = server.deliver(feed.id, { title: "later" });
    await core.sync();
    expect(server.markReadRequests).toHaveLength(1);
    expect(server.markReadRequests[0]).toMatchObject({ all: true });
    expect(typeof server.markReadRequests[0]?.cursor).toBe("string");
    expect(server.inbox.get(article.id)?.readAt).toEqual(expect.any(Number));
    expect(server.inbox.get(later.id)?.readAt).toBeNull();
    expect((await core.getArticle(later.id))?.readAt).toBeNull();
  });

  test("あとから届いた記事は、重ね直しでも既読にしない", async () => {
    const context = await withArticle();
    const { server, core, feed } = context;
    await core.markAllRead({ feedId: feed.id });
    const later = server.deliver(feed.id);
    await pullOnly(context);
    expect((await core.getArticle(later.id))?.readAt).toBeNull();
  });

  test("フィードやフォルダで絞って既読にする", async () => {
    const { server, core } = await setup();
    const folder = server.createFolder("Tech");
    const a = server.subscribe({ url: "https://a.example/feed", folderId: folder.id });
    const b = server.subscribe({ url: "https://b.example/feed" });
    const inA = server.deliver(a.id);
    const inB = server.deliver(b.id);
    await core.sync();

    await core.markAllRead({ folderId: folder.id });
    expect((await core.getArticle(inA.id))?.readAt).toEqual(expect.any(Number));
    expect((await core.getArticle(inB.id))?.readAt).toBeNull();
    await core.sync();
    expect(server.inbox.get(inA.id)?.readAt).toEqual(expect.any(Number));
    expect(server.inbox.get(inB.id)?.readAt).toBeNull();
  });

  test("古い記事だけを既読にでき、既読にした記事を返す。取り消すと、sendo でも未読に戻る", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://a.example/feed" });
    const old = server.deliver(feed.id, { publishedAt: server.now - 3 * 86_400_000 });
    const recent = server.deliver(feed.id, { publishedAt: server.now - 3_600_000 });
    await core.sync();

    // 1 日より古いものだけ。カーソルでは範囲のすべてが既読になるので、ID で頼む
    const marked = await core.markAllRead(
      { all: true },
      { publishedBefore: server.now - 86_400_000 },
    );
    expect(marked).toEqual([old.id]);
    expect((await core.getArticle(recent.id))?.readAt).toBeNull();
    await core.sync();
    expect(server.markReadRequests.at(-1)).toEqual({ ids: [old.id] });
    expect(server.inbox.get(old.id)?.readAt).toEqual(expect.any(Number));
    expect(server.inbox.get(recent.id)?.readAt).toBeNull();

    // 取り消す
    await core.setReadMany(marked, false);
    expect((await core.countUnread()).total).toBe(2);
    await core.sync();
    expect(server.inbox.get(old.id)?.readAt).toBeNull();
    expect(await core.countPending()).toBe(0);

    // 既読にしてすぐ、送る前に取り消しても、未読のまま揃う
    const all = await core.markAllRead({ all: true });
    expect(all.sort()).toEqual([old.id, recent.id].sort());
    await core.setReadMany(all, false);
    await core.sync();
    expect((await core.countUnread()).total).toBe(2);
    expect(server.inbox.get(old.id)?.readAt).toBeNull();
    expect(server.inbox.get(recent.id)?.readAt).toBeNull();
  });

  test("まだ一度も同期していなければ、何もしない", async () => {
    const { core } = await setup();
    expect(await core.markAllRead({ all: true })).toEqual([]);
    expect(await core.countPending()).toBe(0);
  });
});

describe("フォルダ", () => {
  test("手元で作ったフォルダは、手元で決めた ID（小文字の UUID）のまま sendo にも作る", async () => {
    const { server, core, feed } = await withArticle();
    const folderId = await core.createFolder("  Tech   news ");
    expect(folderId).toMatch(FOLDER_ID_PATTERN);
    await core.moveFeed(feed.id, folderId);
    expect(await core.listFolders()).toMatchObject([{ id: folderId, name: "Tech news" }]);
    expect(await core.listFeeds()).toMatchObject([{ folderId }]);

    const result = await core.sync();
    expect(server.folderRequests).toEqual([{ id: folderId, name: "Tech news" }]);
    expect(server.folders.get(folderId)?.name).toBe("Tech news");
    expect(server.feeds.get(feed.id)?.folderId).toBe(folderId);
    expect(result.push.remapped).toEqual([]);
    expect(await core.listFolders()).toMatchObject([{ id: folderId, name: "Tech news" }]);
    expect(await core.listFeeds()).toMatchObject([{ folderId }]);
    expect(await core.countPending()).toBe(0);
  });

  test("前に送って応答だけ失っていても、送り直して二重に作らない（名前はほかの端末の変更を採る）", async () => {
    const { server, core } = await withArticle();
    const folderId = await core.createFolder("Tech");
    // 前に送ったときに sendo では作れていて、そのあとほかの端末で名前を変えた
    server.createFolder("Technology", folderId);

    await core.sync();
    expect(server.folders.size).toBe(1);
    expect(await core.listFolders()).toEqual([
      { id: folderId, name: "Technology", createdAt: expect.any(Number) },
    ]);
    expect(await core.countPending()).toBe(0);
  });

  test("同じ名前のフォルダが sendo にあれば、それにまとめる", async () => {
    const { server, core } = await withArticle();
    const existing = server.createFolder("Tech");
    const folderId = await core.createFolder("Tech");
    const result = await core.sync();
    expect(server.folders.size).toBe(1);
    expect((await core.listFolders()).map((f) => f.id)).toEqual([existing.id]);
    expect(result.push.remapped).toEqual([{ from: folderId, to: existing.id }]);
  });

  test("その ID が使えなければ（消したフォルダ、ほかの人のフォルダ）、手元からも消す", async () => {
    const { server, core, feed } = await withArticle();
    const folderId = await core.createFolder("Tech");
    await core.moveFeed(feed.id, folderId);
    server.foreignFolderIds.add(folderId);

    const result = await core.sync();
    expect(result.push.rejected.map((r) => r.error.code)).toEqual([
      "folder_id_taken",
      "folder_not_found",
    ]);
    expect(server.folders.size).toBe(0);
    expect(await core.listFolders()).toEqual([]);
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id, folderId: null }]);
    expect(await core.countPending()).toBe(0);
  });

  test("フォルダの ID は小文字の UUID だけを受ける", async () => {
    const { core } = await withArticle();
    for (const id of ["local-x", crypto.randomUUID().toUpperCase(), `${crypto.randomUUID()}x`]) {
      await expect(core.createFolder("Tech", id)).rejects.toThrow(RangeError);
    }
    expect(await core.listFolders()).toEqual([]);
  });

  test("名前の変更を受け付けられなかったら、sendo の名前に戻す", async () => {
    const { server, core } = await withArticle();
    const tech = server.createFolder("Tech");
    server.createFolder("News");
    await core.sync();

    await core.renameFolder(tech.id, "News");
    expect((await core.listFolders()).find((f) => f.id === tech.id)?.name).toBe("News");
    const result = await core.sync();
    expect(result.push.rejected.map((r) => r.error.kind)).toEqual(["conflict"]);
    expect((await core.listFolders()).find((f) => f.id === tech.id)?.name).toBe("Tech");
  });

  test("消したフォルダへの移動を受け付けられなかったら、sendo の所属に戻す", async () => {
    const { server, core, feed } = await withArticle();
    const gone = server.createFolder("Gone");
    await core.sync();
    await core.moveFeed(feed.id, gone.id);
    server.deleteFolder(gone.id);

    const result = await core.sync();
    expect(result.push.rejected.map((r) => r.error.kind)).toEqual(["invalid"]);
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id, folderId: null }]);
  });

  test("フォルダを消すと、手元でもフィードをフォルダなしに戻す。sendo になくても成功とする", async () => {
    const { server, core, feed } = await withArticle();
    const folder = server.createFolder("Tech");
    server.moveFeed(feed.id, folder.id);
    await core.sync();

    await core.deleteFolder(folder.id);
    expect(await core.listFolders()).toEqual([]);
    expect(await core.listFeeds()).toMatchObject([{ folderId: null }]);
    server.deleteFolder(folder.id);
    const result = await core.sync();
    // フォルダの削除と、そのフォルダの一覧の設定の削除（端末の種類ごと）
    expect(result.push).toEqual({ sent: 3, rejected: [], remapped: [] });
  });

  test("フォルダ名は空白をまとめ、200 文字（UTF-16）で切り、サロゲートペアの途中では切らない", () => {
    expect(normalizeFolderName(" a \n b ")).toBe("a b");
    expect(() => normalizeFolderName("  ")).toThrow(RangeError);
    expect(normalizeFolderName("x".repeat(250))).toHaveLength(200);
    const emoji = `${"x".repeat(199)}😀`;
    expect(normalizeFolderName(emoji)).toBe("x".repeat(199));
  });
});

describe("購読をやめる", () => {
  test("手元ではフィードと、スターのない記事をすぐ消し、sendo にも送る", async () => {
    const { server, core, feed, article } = await withArticle();
    const starred = server.deliver(feed.id);
    server.setArticleState(starred.id, { starred: true });
    await core.sync();

    await core.unsubscribe(feed.id);
    expect(await core.listFeeds()).toEqual([]);
    expect((await core.listArticles()).map((a) => a.id)).toEqual([starred.id]);
    await core.sync();
    expect(server.feeds.get(feed.id)?.deletedAt).toEqual(expect.any(Number));
    expect(await core.getArticle(article.id)).toBeNull();
  });
});

describe("ログインとの関係", () => {
  test("ログインしていなければ書き込めない", async () => {
    const { core } = await setup({ signIn: false });
    const error = await core.setRead("x", true).catch((e: unknown) => e);
    expect((error as ApiError).kind).toBe("unauthorized");
  });

  test("ログアウトすると、まだ送っていない操作も消す", async () => {
    const { core, article, db } = await withArticle();
    await core.setRead(article.id, true);
    await core.signOut();
    expect(await db.all("select id from pending_ops")).toEqual([]);
  });

  test("送っている途中にログアウトしたら、操作の結果を手元に書かない", async () => {
    const { server, core, article, db } = await withArticle();
    await core.createFolder("Tech");
    server.onRequest = async (path) => {
      if (path === "POST /folders") await core.signOut();
    };
    await core.sync().catch(() => undefined);
    expect(await db.all("select id from folders")).toEqual([]);
    expect(await core.getArticle(article.id)).toBeNull();
  });

  test("カーソルが古すぎて作り直しても、まだ送っていない操作は重ね直す", async () => {
    const context = await withArticle();
    const { server, core, article } = context;
    const gone = server.createFolder("Gone");
    await core.sync();
    await core.setStarred(article.id, true);
    server.deleteFolder(gone.id);
    server.purgeTombstones();

    const result = await pullOnly(context);
    expect(result.reset).toBe(true);
    expect((await core.getArticle(article.id))?.starredAt).toEqual(expect.any(Number));
    expect(await core.countPending()).toBe(1);
  });
});

describe("受け付けられなかった操作の扱い", () => {
  test("送っている間に新しい操作がまとめられていたら、断られても捨てずに送り直す", async () => {
    const { server, core } = await withArticle();
    const tech = server.createFolder("Tech");
    server.createFolder("News");
    await core.sync();

    await core.renameFolder(tech.id, "News");
    server.onRequest = async (path) => {
      if (path === `PATCH /folders/${tech.id}` && server.folders.get(tech.id)?.name === "Tech") {
        server.onRequest = null;
        await core.renameFolder(tech.id, "Technology");
      }
    };
    const result = await core.sync();
    expect(result.push.rejected).toEqual([]);
    expect(server.folders.get(tech.id)?.name).toBe("Technology");
    expect((await core.listFolders()).find((f) => f.id === tech.id)?.name).toBe("Technology");
    expect(await core.countPending()).toBe(0);
  });

  test("まとめて既読を断られたら、最初から取り直して sendo の状態に戻す", async () => {
    const { server, core, article } = await withArticle();
    await core.markAllRead({ all: true });
    expect((await core.getArticle(article.id))?.readAt).toEqual(expect.any(Number));

    server.failNext(null, 400);
    const result = await core.sync();
    expect(result.push.rejected.map((r) => r.error.kind)).toEqual(["invalid"]);
    expect(result.pull.pages).toBeGreaterThan(0);
    expect((await core.getArticle(article.id))?.readAt).toBeNull();
  });

  test("戻し方の決まっていない操作を断られても、残りの操作は取り直したあとに重ね直す", async () => {
    const { server, core, feed, article } = await withArticle();
    const folder = server.createFolder("Tech");
    await core.sync();
    await core.deleteFolder(folder.id);
    await core.setStarred(article.id, true);

    server.failNext(null, 400);
    await core.sync();
    // フォルダの削除は断られたので戻り、スターは送られている
    expect((await core.listFolders()).map((f) => f.id)).toEqual([folder.id]);
    expect(server.inbox.get(article.id)?.starredAt).toEqual(expect.any(Number));
    expect((await core.getArticle(article.id))?.starredAt).toEqual(expect.any(Number));
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id }]);
  });
});

describe("まとめて既読の境界（sendo のカーソルの決まり）", () => {
  const kinds = (requests: Record<string, unknown>[]) =>
    requests.map((body) => ("ids" in body ? "ids" : "cursor"));

  test("途中で止まった同期のカーソルは使わず、そのあとに届いた記事は ID で頼む", async () => {
    const { server, core } = await setup();
    server.pageSize = 1;
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    await core.sync();
    const first = server.deliver(feed.id);
    const second = server.deliver(feed.id);
    // 1 ページめ（first）だけ届いて止まる
    server.failNext(null, null, "network");
    await core.sync().catch(() => undefined);
    expect(await core.getArticle(first.id)).not.toBeNull();
    expect(await core.getArticle(second.id)).toBeNull();

    await core.markAllRead({ all: true });
    await core.sync();
    // カーソルは最後まで同期し終えたもの（sync_incomplete で断られない）。first はその範囲の外
    expect(kinds(server.markReadRequests)).toEqual(["cursor", "ids"]);
    expect(server.markReadRequests[1]).toEqual({ ids: [first.id] });
    expect(server.inbox.get(first.id)?.readAt).toEqual(expect.any(Number));
    expect(server.inbox.get(second.id)?.readAt).toBeNull();
    expect((await core.getArticle(first.id))?.readAt).toEqual(expect.any(Number));
    expect((await core.getArticle(second.id))?.readAt).toBeNull();
    expect(await core.countPending()).toBe(0);
  });

  test("同期のあとに手元で未読に戻した記事も、ID で頼んで既読にする", async () => {
    const { server, core, article } = await withArticle();
    await core.setRead(article.id, true);
    await core.sync();

    // 送る前に、未読に戻してからまとめて既読にする。sendo はカーソルでは、未読に戻した記事を
    // 既読にしない
    await core.setRead(article.id, false);
    await core.markAllRead({ all: true });
    await core.sync();
    expect(kinds(server.markReadRequests)).toEqual(["cursor", "ids"]);
    expect(server.markReadRequests[1]).toEqual({ ids: [article.id] });
    expect(server.inbox.get(article.id)?.readAt).toEqual(expect.any(Number));
    expect((await core.getArticle(article.id))?.readAt).toEqual(expect.any(Number));
  });

  test("押したあと送る前に、ほかの端末で未読に戻した記事が届いたら、ID でも頼む", async () => {
    const context = await withArticle();
    const { server, core, article } = context;
    await core.markAllRead({ all: true });
    // 送る前に、ほかの端末で既読にしてから未読に戻し、それが届く（重ね直して手元は既読のまま）
    server.setArticleState(article.id, { read: true });
    server.setArticleState(article.id, { read: false });
    await pullOnly(context);
    expect((await core.getArticle(article.id))?.readAt).toEqual(expect.any(Number));

    await core.sync();
    expect(kinds(server.markReadRequests)).toEqual(["cursor", "ids"]);
    expect(server.inbox.get(article.id)?.readAt).toEqual(expect.any(Number));
    expect((await core.getArticle(article.id))?.readAt).toEqual(expect.any(Number));
  });

  test("最後まで同期し終えた記事は、カーソルだけで頼む", async () => {
    const { server, core, article } = await withArticle();
    await core.markAllRead({ all: true });
    await core.sync();
    expect(kinds(server.markReadRequests)).toEqual(["cursor"]);
    expect(server.inbox.get(article.id)?.readAt).toEqual(expect.any(Number));
  });

  test("一度も最後まで同期し終えていなければ、手元の未読を 90 件ずつ ID で頼む", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed.xml" });
    const delivered = Array.from({ length: 100 }, () => server.deliver(feed.id));
    // 最初の同期の 1 ページめ（フィードと記事 99 件）だけ届いて止まる
    server.pageSize = 100;
    server.failNext(null, null, "network");
    await core.sync().catch(() => undefined);
    expect((await core.countUnread()).total).toBe(99);

    await core.markAllRead({ all: true });
    await core.sync();
    expect(server.markReadRequests.map((body) => (body.ids as string[]).length)).toEqual([90, 9]);
    expect(delivered.filter((a) => server.inbox.get(a.id)?.readAt === null)).toHaveLength(1);
    expect((await core.countUnread()).total).toBe(1);
  });

  test("sendo がカーソルを受け付けなかったら、手元で既読にした記事をすべて ID で頼む", async () => {
    const { server, core, db, article } = await withArticle();
    await db.run("update settings set value = 'broken' where key = 'sync.completeCursor'");
    await core.markAllRead({ all: true });
    await core.sync();
    expect(server.markReadRequests).toEqual([
      { all: true, cursor: "broken" },
      { ids: [article.id] },
    ]);
    expect(server.inbox.get(article.id)?.readAt).toEqual(expect.any(Number));
    expect(await core.countPending()).toBe(0);
  });
});

describe("付け替えの通知と、取り直したあとのまとめて既読", () => {
  test("同じ名前のフォルダに付け替えたら、差分がなくても、フォルダとフィードの変更を知らせる", async () => {
    const { server, core, feed } = await withArticle();
    const existing = server.createFolder("Tech");
    await core.sync();
    const folderId = await core.createFolder("Tech");
    await core.moveFeed(feed.id, folderId);
    // フィードの移動は送ったあと、差分には何も載らないようにする
    const changes: string[][] = [];
    core.onChange((tables) => changes.push([...tables].sort()));

    await core.sync();
    expect(changes[0]).toEqual(["feeds", "folders"]);
    expect((await core.listFolders()).map((f) => f.id)).toEqual([existing.id]);
  });

  test("カーソルが古すぎて取り直しても、まだ送っていないまとめて既読を重ね直す", async () => {
    const context = await withArticle();
    const { server, core, article } = context;
    const gone = server.createFolder("Gone");
    await core.sync();
    await core.markAllRead({ all: true });
    server.deleteFolder(gone.id);
    server.purgeTombstones();

    const result = await pullOnly(context);
    expect(result.reset).toBe(true);
    expect((await core.getArticle(article.id))?.readAt).toEqual(expect.any(Number));
  });

  test("未読がなければ、まとめて既読は何もしない", async () => {
    const { core, article } = await withArticle();
    await core.setRead(article.id, true);
    await core.sync();
    await core.markAllRead({ all: true });
    expect(await core.countPending()).toBe(0);
  });
});

describe("送る途中で届かなくなったとき", () => {
  test("断られた操作を戻したあと、残りの操作を手元に重ね直す（このあと届かなくても）", async () => {
    const { server, core, feed } = await withArticle();
    const tech = server.createFolder("Tech");
    server.createFolder("News");
    await core.sync();

    await core.renameFolder(tech.id, "News");
    await core.moveFeed(feed.id, tech.id);
    await core.renameFolder(tech.id, "Technology");
    // 名前の変更（409）と読み直しは届き、フィードの移動で届かなくなる
    server.failNext(null, null, null, "network");
    const error = await core.sync().catch((e: unknown) => e);
    expect((error as ApiError).kind).toBe("network");
    expect((await core.listFolders()).find((f) => f.id === tech.id)?.name).toBe("Technology");
    expect(await core.listFeeds()).toMatchObject([{ folderId: tech.id }]);
  });

  test("付け替えたあとに届かなくなっても、付け替えたことは知らせる", async () => {
    const { server, core, article } = await withArticle();
    const existing = server.createFolder("Tech");
    await core.sync();
    await core.createFolder("Tech");
    await core.setStarred(article.id, true);
    const changes: string[][] = [];
    core.onChange((tables) => changes.push([...tables].sort()));

    // フォルダの作成（409）と探し直しは届き、スターで届かなくなる
    server.failNext(null, null, null, "network");
    await core.sync().catch(() => undefined);
    expect(changes).toContainEqual(["feeds", "folders"]);
    expect((await core.listFolders()).map((f) => f.id)).toEqual([existing.id]);
  });
});

describe("同じ名前のフォルダに付け替えたあと", () => {
  test("手元で作ったフォルダに重ねていた名前の変更を、付け替えた ID で重ね直す（このあと届かなくても）", async () => {
    const { server, core } = await withArticle();
    const existing = server.createFolder("Tech");
    await core.sync();
    const folderId = await core.createFolder("Tech");
    await core.renameFolder(folderId, "Technology");

    // フォルダの作成（409）と探し直しは届き、名前の変更で届かなくなる
    server.failNext(null, null, null, "network");
    await core.sync().catch(() => undefined);
    expect(await core.listFolders()).toMatchObject([{ id: existing.id, name: "Technology" }]);
    expect(await core.countPending()).toBe(1);
  });
});

describe("最初から取り直すあいだも、手元を空にしない", () => {
  test("断られた操作のあとに届かなくなっても、記事とフィードは残り、次の同期で取り直す", async () => {
    const { server, core, feed, article } = await withArticle();
    const folder = server.createFolder("Tech");
    await core.sync();
    await core.deleteFolder(folder.id);
    await core.setStarred(article.id, true);

    // フォルダの削除は断られ（400）、一覧の設定の削除（2 つ）は届き、スターで届かなくなる
    server.failNext(null, 400, null, null, "network");
    await core.sync().catch(() => undefined);
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id }]);
    expect((await core.getArticle(article.id))?.starredAt).toEqual(expect.any(Number));
    expect(await core.countPending()).toBe(1);

    const result = await core.sync();
    expect(result.pull.reset).toBe(true);
    expect((await core.listFolders()).map((f) => f.id)).toEqual([folder.id]);
    expect(server.inbox.get(article.id)?.starredAt).toEqual(expect.any(Number));
    expect((await core.getArticle(article.id))?.starredAt).toEqual(expect.any(Number));
  });

  test("最初から取り直している途中で届かなくなっても、手元の行は前のまま残る", async () => {
    const { server, core, article } = await withArticle();
    const gone = server.createFolder("Gone");
    await core.sync();
    server.deleteFolder(gone.id);
    server.purgeTombstones();
    server.pageSize = 1;
    // カーソルが読めないと言われたあと、取り直しの 2 ページめで届かなくなる
    server.failNext(null, null, null, "network");
    await core.sync().catch(() => undefined);
    expect((await core.getArticle(article.id))?.id).toBe(article.id);
  });
});

describe("取り直しとログインのし直しが、操作と重なったとき", () => {
  test("取り直しに含まれない古い記事でも、まだ送っていない操作が指すものは残す", async () => {
    const { server, core, article } = await withArticle();
    const gone = server.createFolder("Gone");
    await core.sync();
    // 31 日たち、別の端末で既読にした（最初の同期の範囲の外になる）
    server.advance(31 * 24 * 60 * 60 * 1000);
    server.setArticleState(article.id, { read: true });
    server.deleteFolder(gone.id);
    server.purgeTombstones();

    // 取り直しの通信を待っている間に、手元でスターを付ける
    server.onRequest = async (path) => {
      if (path === "GET /sync") {
        server.onRequest = null;
        await core.setStarred(article.id, true);
      }
    };
    const result = await core.sync();
    expect(result.pull.reset).toBe(true);
    const kept = await core.getArticle(article.id);
    expect(kept).not.toBeNull();
    expect(kept?.starredAt).toEqual(expect.any(Number));
  });

  test("別のユーザーに替えている途中に呼んだ書き込みは、新しいユーザーの操作キューに積まない", async () => {
    const { server, core, db } = await withArticle();
    server.signInAs({ id: "user-b", email: "b@example.com" });
    expect(USER.id).not.toBe("user-b");

    // ユーザーを替えるトランザクションを、中で止められるようにする
    const original = db.transaction.bind(db);
    let pauseNext = false;
    let paused = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    db.transaction = (<T>(fn: (tx: Executor) => Promise<T>) => {
      if (!pauseNext) return original(fn);
      pauseNext = false;
      paused = true;
      return original(async (tx) => {
        await held;
        return fn(tx);
      });
    }) as typeof db.transaction;
    server.onRequest = async (path) => {
      if (path === "GET /me") pauseNext = true;
    };

    const syncing = core.sync();
    await vi.waitFor(() => expect(paused).toBe(true));
    const writing = core.createFolder("X").catch((e: unknown) => e);
    release();
    await syncing;
    expect(((await writing) as ApiError).kind).toBe("unauthorized");
    expect(await db.all("select id from pending_ops")).toEqual([]);
    expect(await core.listFolders()).toEqual([]);
  });
});

describe("消えたフォルダの名前の変更を戻すとき", () => {
  test("フォルダを消し、入っていたフィードもフォルダなしに戻す（このあと届かなくても）", async () => {
    const { server, core, feed, article } = await withArticle();
    const folder = server.createFolder("Tech");
    server.moveFeed(feed.id, folder.id);
    await core.sync();
    await core.renameFolder(folder.id, "Technology");
    await core.setStarred(article.id, true);
    // 別の端末でフォルダを消した
    server.deleteFolder(folder.id);

    // 名前の変更（404）と読み直しは届き、スターで届かなくなる
    server.failNext(null, null, null, "network");
    await core.sync().catch(() => undefined);
    expect(await core.listFolders()).toEqual([]);
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id, folderId: null }]);
  });
});

describe("消えたフィードへの移動を戻すとき", () => {
  test("フィードだけを手元から消し、記事は消した記録が届いてから消す", async () => {
    const { server, core, feed, article } = await withArticle();
    const folder = server.createFolder("Tech");
    const other = server.subscribe({ url: "https://other.example/feed" });
    const otherArticle = server.deliver(other.id);
    await core.sync();
    await core.moveFeed(feed.id, folder.id);
    await core.setStarred(otherArticle.id, true);
    // 別の端末で購読をやめた
    server.unsubscribe(feed.id);

    // 移動（404）と読み直しは届き、スターで届かなくなる
    server.failNext(null, null, null, "network");
    await core.sync().catch(() => undefined);
    expect((await core.listFeeds()).map((f) => f.id)).toEqual([other.id]);
    // ほかの表の変化（購読がない）からは、記事を消さない（docs/decisions/local-first.md）
    expect(await core.getArticle(article.id)).not.toBeNull();
    expect(await core.getArticle(otherArticle.id)).not.toBeNull();

    // 次の同期で、受信箱から消えた記録が届いて消える
    await core.sync();
    expect(await core.getArticle(article.id)).toBeNull();
    expect(await core.getArticle(otherArticle.id)).not.toBeNull();
  });
});
