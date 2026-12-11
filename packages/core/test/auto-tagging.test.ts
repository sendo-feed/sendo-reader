import { describe, expect, test } from "vitest";
import { type Database, ReaderCore } from "../src";
import { createSendoApi } from "../src/api/client";
import type { Executor, Row, SqlValue } from "../src/db/database";
import { pull } from "../src/sync/pull";
import { listPending } from "../src/sync/queue";
import { SyncScheduler } from "../src/sync/scheduler";
import { type FakeSendo, USER } from "./fake-sendo";
import { setup } from "./helpers";

// 購読ごとの、自動のタグを付けない（sendo の docs/decisions/auto-tagging.md の 9）

/** 送らずに、差分の取り込みだけをする（送り終えていない操作が残ったまま取り込む場面） */
async function pullOnly(context: Awaited<ReturnType<typeof setup>>) {
  const api = createSendoApi({ baseUrl: "https://sendo.test/api/v1", fetch: context.server.fetch });
  return pull(context.db, api, {});
}

/** 同じ DB と sendo で、アプリを開き直す（新しいセッション） */
async function reopen(context: Awaited<ReturnType<typeof setup>>) {
  const core = await ReaderCore.open({
    db: context.db,
    baseUrl: "https://sendo.test/api/v1",
    fetch: context.server.fetch,
    now: () => context.server.now,
  });
  await core.restoreSession();
  return core;
}

function feedListRequests(server: FakeSendo): number {
  return server.requests.filter((request) => request === "GET /feeds").length;
}

async function available(core: ReaderCore): Promise<boolean> {
  return (await core.workspaceData()).autoTaggingAvailable;
}

describe("購読ごとの自動のタグを付けない", () => {
  test("手元にすぐ反映して積み、同期で送る。続けて切り替えても 1 つにまとめる", async () => {
    const { server, core, db } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    await core.sync();
    expect(await available(core)).toBe(true);
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id, autoTagging: true }]);

    await core.setFeedAutoTagging(feed.id, false);
    expect(await core.listFeeds()).toMatchObject([{ autoTagging: false }]);
    expect(feed.autoTagging).toBe(true);
    await core.setFeedAutoTagging(feed.id, true);
    await core.setFeedAutoTagging(feed.id, false);
    expect((await listPending(db)).map(({ op }) => op)).toEqual([
      { kind: "setFeedAutoTagging", feedId: feed.id, autoTagging: false },
    ]);

    const result = await core.sync();
    expect(result.push.sent).toBe(1);
    expect(feed.autoTagging).toBe(false);
    expect(server.requests.filter((r) => r === `PATCH /feeds/${feed.id}`)).toHaveLength(1);
    expect(await core.listFeeds()).toMatchObject([{ autoTagging: false }]);
    expect(await core.countPending()).toBe(0);
  });

  test("今と同じ値を送り直しても、sendo の変更番号は進まず、同じ結果になる", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    await core.sync();
    await core.setFeedAutoTagging(feed.id, false);
    await core.sync();
    const seq = feed.seq;

    // 応答を受け取れなかったなどで、同じ操作をもう一度送る
    await core.setFeedAutoTagging(feed.id, false);
    const result = await core.sync();
    expect(result.push.sent).toBe(1);
    expect(feed.seq).toBe(seq);
    expect(feed.autoTagging).toBe(false);
    expect(await core.listFeeds()).toMatchObject([{ autoTagging: false }]);
  });

  test("別の端末で切り替えた値が同期で届く。送り終えていない切り替えは、届いた値の上に重ねる", async () => {
    const context = await setup();
    const { server, core } = context;
    const feed = server.subscribe({ url: "https://example.com/feed" });
    await core.sync();

    server.setFeedAutoTagging(feed.id, false);
    await core.sync();
    expect(await core.listFeeds()).toMatchObject([{ autoTagging: false }]);

    await core.setFeedAutoTagging(feed.id, true);
    // 送る前に、ほかの端末の変更（表示名）で購読の行が届く
    server.renameFeed(feed.id, "別の端末");
    await pullOnly(context);
    expect(await core.listFeeds()).toMatchObject([{ displayName: "別の端末", autoTagging: true }]);
    await core.sync();
    expect(feed.autoTagging).toBe(true);
    expect(await core.listFeeds()).toMatchObject([{ autoTagging: true }]);
  });

  test("sendo が断ったら、sendo の今の値に戻す", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    server.setFeedAutoTagging(feed.id, false);
    await core.sync();
    await core.setFeedAutoTagging(feed.id, true);
    server.onRequest = async (path) => {
      if (path === `PATCH /feeds/${feed.id}`) server.failNext(400);
    };
    const result = await core.sync();
    expect(result.push.rejected).toHaveLength(1);
    expect(await core.listFeeds()).toMatchObject([{ autoTagging: false }]);
    expect(await core.countPending()).toBe(0);
  });

  test("送る前に sendo で購読をやめていたら、手元からも購読を消す", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    await core.sync();
    await core.setFeedAutoTagging(feed.id, false);
    server.unsubscribe(feed.id);
    const result = await core.sync();
    expect(result.push.rejected).toHaveLength(1);
    expect(await core.listFeeds()).toEqual([]);
  });

  test("同期を受けたら、購読が 1 つもなくても切り替えを出す。購読したときの応答の値も入る", async () => {
    const { server, core } = await setup();
    expect(await available(core)).toBe(false);
    await core.sync();
    expect(await available(core)).toBe(true);
    // 値のない購読がなければ、確かめに行かない
    expect(feedListRequests(server)).toBe(0);

    server.fetchable.set("https://example.com/feed", "例");
    const feed = await core.subscribe("https://example.com/feed");
    expect(feed).toMatchObject({ autoTagging: true });
  });
});

describe("値の列を足す前の版の reader で置いた購読（手元に残った行）", () => {
  /**
   * 前の版の reader で同期し終え、値のない購読の行が手元に残った端末。購読は変わらないので、同期では
   * autoTagging が届かない（本番の操作では作れないので、手元の列を直接空にする）
   */
  async function syncedBefore() {
    const context = await setup();
    const { server, core, db } = context;
    const kept = server.subscribe({ url: "https://example.com/kept" });
    const skipped = server.subscribe({ url: "https://example.com/skipped" });
    // ほかの端末で切り替えたが、この端末は値を持っていない
    server.setFeedAutoTagging(skipped.id, false);
    await core.sync();
    await db.run("update feeds set auto_tagging = null");
    return { ...context, kept, skipped };
  }

  test("同期のあとの GET /feeds が版で断られたら、同期の失敗にして止め、通ったあとで確かめ直す（docs/decisions/local-first.md の 7）", async () => {
    const context = await syncedBefore();
    const { server, skipped } = context;
    const core = await reopen(context);
    const scheduler = new SyncScheduler(core);
    // 差分の同期は通り、そのあとの取り直しで、sendo の版が合わなくなっている
    server.onRequest = async (path) => {
      if (path !== "GET /feeds") return;
      server.onRequest = null;
      server.apiVersion -= 1;
    };

    await scheduler.syncNow();
    expect(scheduler.status).toMatchObject({ error: "api_version", apiVersion: "server_outdated" });

    server.apiVersion += 1;
    await scheduler.syncNow();
    expect(scheduler.status).toMatchObject({ error: null, apiVersion: null });
    const feeds = new Map((await core.listFeeds()).map((feed) => [feed.id, feed]));
    expect(feeds.get(skipped.id)).toMatchObject({ autoTagging: false });
    scheduler.stop();
  });

  test("開き直して同期すると、GET /feeds で確かめて、手元の値を sendo にそろえる", async () => {
    const context = await syncedBefore();
    const { server, kept, skipped } = context;
    const core = await reopen(context);
    const before = feedListRequests(server);
    const result = await core.sync();
    // 同期では購読は届かない
    expect(result.pull.changed.has("feeds")).toBe(false);
    expect(feedListRequests(server)).toBe(before + 1);
    const feeds = new Map((await core.listFeeds()).map((feed) => [feed.id, feed]));
    expect(feeds.get(kept.id)).toMatchObject({ autoTagging: true });
    expect(feeds.get(skipped.id)).toMatchObject({ autoTagging: false });

    // 値がそろったら、次のセッションでは確かめない
    const requests = feedListRequests(server);
    await (await reopen(context)).sync();
    expect(feedListRequests(server)).toBe(requests);
  });

  test("確かめている間に手元で切り替えた値は、古い応答で上書きしない", async () => {
    const context = await syncedBefore();
    const { server, skipped } = context;
    const core = await reopen(context);
    server.onRequest = async (path) => {
      if (path !== "GET /feeds") return;
      server.onRequest = null;
      // 応答を待っている間に、まだ値を受け取っていない購読を切り替える（sendo の値は false）
      await core.setFeedAutoTagging(skipped.id, true);
    };
    await core.sync();
    expect((await core.listFeeds()).find((feed) => feed.id === skipped.id)).toMatchObject({
      autoTagging: true,
    });
    expect(await core.countPending()).toBe(1);
    await core.sync();
    expect(skipped.autoTagging).toBe(true);
    expect((await core.listFeeds()).find((feed) => feed.id === skipped.id)).toMatchObject({
      autoTagging: true,
    });
  });

  test("確かめるのはセッションに 1 回。ユーザーが替わったら、次のユーザーの同期でまた確かめる", async () => {
    const context = await syncedBefore();
    const { server, db } = context;
    const core = await reopen(context);
    await core.sync();
    const confirmed = feedListRequests(server);

    // 同じセッションでは、値のない行がまたあっても確かめない
    await db.run("update feeds set auto_tagging = null");
    await core.sync();
    expect(feedListRequests(server)).toBe(confirmed);

    // 同期の列の外（画面の読み込み）で、別のユーザーに替わったと分かった（手元を消して替える）
    const userB = { id: "user-b", email: "b@example.com" };
    server.signInAs(userB);
    await core.checkUserHealth(USER.id, {}).catch(() => undefined);
    expect(core.currentUser()?.id).toBe(userB.id);
    // 新しいユーザーの購読が、値のないまま手元にある（本番の操作では作れないので直接入れる）
    await db.run(
      `insert into feeds (id, url, title, created_at, auto_tagging, fetch_status)
       values (?, ?, ?, 1, null, 'active')`,
      ["leftover-feed", "https://example.com/leftover", "B の購読"],
    );
    await core.sync();
    expect(feedListRequests(server)).toBe(confirmed + 1);
  });

  test("確かめる前にユーザーが替わったら、その同期では印を付けず、次のユーザーの同期で確かめる", async () => {
    const context = await setup();
    const { server, db } = context;
    // 同期が、値のない購読があるかを読む直前に、別のユーザーに替わったと分かる（同期の列の外の、画面の読み込みで）。
    // 本番の操作では、この順を狙って起こせないので、DB の読み出しに割り込む
    let interrupt: (() => Promise<void>) | null = null;
    const watched: Database = {
      run: (sql, params) => db.run(sql, params),
      async all<T extends Row>(sql: string, params?: readonly SqlValue[]): Promise<T[]> {
        if (interrupt !== null && sql.includes("where auto_tagging is null limit 1")) {
          const run = interrupt;
          interrupt = null;
          await run();
        }
        return db.all<T>(sql, params);
      },
      transaction: <T>(fn: (tx: Executor) => Promise<T>) => db.transaction(fn),
    };
    const core = await reopen({ ...context, db: watched });
    const userB = { id: "user-b", email: "b@example.com" };
    interrupt = async () => {
      server.signInAs(userB);
      await core.checkUserHealth(USER.id, {}).catch(() => undefined);
    };
    await core.sync().catch(() => undefined);
    expect(interrupt).toBeNull();
    expect(core.currentUser()?.id).toBe(userB.id);

    // 新しいユーザーの購読が、値のないまま手元にある（本番の操作では作れないので直接入れる）
    const before = feedListRequests(server);
    await db.run(
      `insert into feeds (id, url, title, created_at, auto_tagging, fetch_status)
       values (?, ?, ?, 1, null, 'active')`,
      ["leftover-feed", "https://example.com/leftover", "B の購読"],
    );
    await core.sync();
    expect(feedListRequests(server)).toBe(before + 1);
  });

  test("GET /feeds が失敗しても同期は失敗にせず、次の同期で確かめ直す", async () => {
    const context = await syncedBefore();
    const { server } = context;
    const core = await reopen(context);
    server.onRequest = async (path) => {
      if (path === "GET /feeds") server.failNext(500);
    };
    await expect(core.sync()).resolves.toBeDefined();
    const skippedFeed = async () =>
      (await core.listFeeds()).find((feed) => feed.id === context.skipped.id);
    expect(await skippedFeed()).not.toHaveProperty("autoTagging");

    server.onRequest = null;
    await core.sync();
    expect(await skippedFeed()).toMatchObject({ autoTagging: false });
  });
});
