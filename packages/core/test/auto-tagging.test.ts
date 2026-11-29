import { describe, expect, test } from "vitest";
import { type ApiError, ReaderCore } from "../src";
import { createSendoApi } from "../src/api/client";
import { pull } from "../src/sync/pull";
import { listPending } from "../src/sync/queue";
import type { FakeSendo } from "./fake-sendo";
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

  test("購読したときの応答に autoTagging があれば、購読が 1 つもなかった端末でも切り替えを出す", async () => {
    const { server, core } = await setup();
    await core.sync();
    expect(await available(core)).toBe(false);
    // 購読がなければ、確かめに行かない
    expect(feedListRequests(server)).toBe(0);

    server.fetchable.set("https://example.com/feed", "例");
    const feed = await core.subscribe("https://example.com/feed");
    expect(feed).toMatchObject({ autoTagging: true });
    expect(await available(core)).toBe(true);
  });
});

describe("autoTagging に対応する前の sendo", () => {
  test("同期の購読の項目に autoTagging がなければ切り替えを出さず、切り替えも積まない", async () => {
    const { server, core } = await setup();
    server.autoTaggingSupported = false;
    const feed = server.subscribe({ url: "https://example.com/feed" });
    await core.sync();
    expect(await available(core)).toBe(false);
    const [local] = await core.listFeeds();
    expect(local).not.toHaveProperty("autoTagging");

    await expect(core.setFeedAutoTagging(feed.id, false)).rejects.toMatchObject({
      kind: "invalid",
      code: "auto_tagging_unavailable",
    } satisfies Partial<ApiError>);
    expect(await core.countPending()).toBe(0);
  });

  test("受け取っていない購読があっても、GET /feeds で確かめるのはセッションに 1 回", async () => {
    const context = await setup();
    const { server, core } = context;
    server.autoTaggingSupported = false;
    server.subscribe({ url: "https://example.com/feed" });
    await core.sync();
    await core.sync();
    expect(feedListRequests(server)).toBe(1);

    // 開き直すと、もう一度確かめる（そのあいだに sendo が対応したかもしれない）
    const again = await reopen(context);
    await again.sync();
    expect(feedListRequests(server)).toBe(2);
    expect(await available(again)).toBe(false);
  });

  test("購読したときの応答に autoTagging がなければ、切り替えを出さなくなる", async () => {
    const { server, core } = await setup();
    server.subscribe({ url: "https://example.com/feed" });
    await core.sync();
    expect(await available(core)).toBe(true);

    // 対応する前の sendo に戻った
    server.autoTaggingSupported = false;
    server.fetchable.set("https://example.com/other", "別");
    const feed = await core.subscribe("https://example.com/other");
    expect(feed).not.toHaveProperty("autoTagging");
    expect(await available(core)).toBe(false);
  });

  test("切り替えを積んだあとで対応する前の sendo に戻ったら、戻して切り替えを出さない", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    await core.sync();
    await core.setFeedAutoTagging(feed.id, false);

    server.autoTaggingSupported = false;
    const result = await core.sync();
    expect(result.push.rejected).toHaveLength(1);
    expect(feed.autoTagging).toBe(true);
    expect(await available(core)).toBe(false);
    const [local] = await core.listFeeds();
    expect(local).not.toHaveProperty("autoTagging");
  });
});

describe("項目を受け取る前に同期し終えていた端末", () => {
  /**
   * 対応する前の sendo か reader の版で同期し終え、そのあとで sendo が対応した。購読は変わらない
   * ので、同期では autoTagging が届かない
   */
  async function syncedBefore() {
    const context = await setup();
    const { server, core } = context;
    const kept = server.subscribe({ url: "https://example.com/kept" });
    const skipped = server.subscribe({ url: "https://example.com/skipped" });
    // ほかの端末で切り替えたが、この端末は値を読まずに同期した
    server.setFeedAutoTagging(skipped.id, false);
    server.autoTaggingSupported = false;
    await core.sync();
    server.autoTaggingSupported = true;
    return { ...context, kept, skipped };
  }

  test("開き直して同期すると、GET /feeds で確かめて切り替えを出し、手元の値を sendo にそろえる", async () => {
    const context = await syncedBefore();
    const { server, kept, skipped } = context;
    const core = await reopen(context);
    const result = await core.sync();
    // 同期では購読は届かない
    expect(result.pull.changed.has("feeds")).toBe(false);
    expect(await available(core)).toBe(true);
    const feeds = new Map((await core.listFeeds()).map((feed) => [feed.id, feed]));
    expect(feeds.get(kept.id)).toMatchObject({ autoTagging: true });
    expect(feeds.get(skipped.id)).toMatchObject({ autoTagging: false });

    // 値がそろったら、次のセッションでは確かめない
    const requests = feedListRequests(server);
    await (await reopen(context)).sync();
    expect(feedListRequests(server)).toBe(requests);
  });

  test("開いたまま sendo が対応した版に替わったら、そのセッションのうちに確かめ直してそろえる", async () => {
    const { server, core, kept, skipped } = await syncedBefore();
    // 対応する前の sendo で、このセッションの確かめは済んでいる
    expect(feedListRequests(server)).toBe(1);
    expect(await available(core)).toBe(false);

    // 購読が 1 つ変わると、同期の購読の項目で選べると分かる。変わっていない購読は届かない
    server.renameFeed(kept.id, "変えた");
    await core.sync();
    expect(feedListRequests(server)).toBe(2);
    expect(await available(core)).toBe(true);
    expect((await core.listFeeds()).find((feed) => feed.id === skipped.id)).toMatchObject({
      autoTagging: false,
    });
  });

  test("同じセッションで、対応する前の sendo に戻ってからまた対応した版に替わっても、確かめ直す", async () => {
    const { server, core } = await setup();
    const kept = server.subscribe({ url: "https://example.com/kept" });
    const skipped = server.subscribe({ url: "https://example.com/skipped" });
    await core.sync();
    expect(await available(core)).toBe(true);

    // 版を戻している間に、ほかの端末が切り替えた。この端末には値のない購読の行が届く
    server.autoTaggingSupported = false;
    server.setFeedAutoTagging(skipped.id, false);
    await core.sync();
    expect(await available(core)).toBe(false);

    server.autoTaggingSupported = true;
    server.renameFeed(kept.id, "変えた");
    const requests = feedListRequests(server);
    await core.sync();
    expect(feedListRequests(server)).toBe(requests + 1);
    expect((await core.listFeeds()).find((feed) => feed.id === skipped.id)).toMatchObject({
      autoTagging: false,
    });
  });

  test("確かめている間に手元で切り替えた値は、古い応答で上書きしない", async () => {
    const { server, core, kept, skipped } = await syncedBefore();
    server.renameFeed(kept.id, "変えた");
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

  test("GET /feeds が失敗しても同期は失敗にせず、次の同期で確かめ直す", async () => {
    const context = await syncedBefore();
    const { server } = context;
    const core = await reopen(context);
    server.onRequest = async (path) => {
      if (path === "GET /feeds") server.failNext(500);
    };
    await expect(core.sync()).resolves.toBeDefined();
    expect(await available(core)).toBe(false);

    server.onRequest = null;
    await core.sync();
    expect(await available(core)).toBe(true);
  });
});
