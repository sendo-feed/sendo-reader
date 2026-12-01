import { expect, test } from "vitest";
import { type ArticleViewStart, ReaderCore } from "../src";
import { openMemoryDb, setup } from "./helpers";

/** 閲覧を始めて、画面が数えた分を足して積む（画面の道と同じ順） */
function valuesOf(
  start: ArticleViewStart,
  counted: { activeMs: number; depth: number },
  touchedAt: number,
) {
  return {
    userId: start.userId,
    articleId: start.articleId,
    eventId: start.eventId,
    startedAt: start.startedAt,
    activeMs: start.activeMs + counted.activeMs,
    depth: Math.max(start.depth, counted.depth),
    touchedAt,
  };
}

test("閲覧を始めても積まず、積むと同じイベント ID の値を大きいほうでまとめて送る", async () => {
  const { core, server } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  await core.sync();

  const start = await core.beginArticleView(article.id);
  expect(start).toMatchObject({ articleId: article.id, activeMs: 0, depth: 0 });
  expect(await core.countPending()).toBe(0);

  server.advance(60_000);
  // 画面は単調な時計で数えるので、ミリ秒に端数がある
  await core.recordArticleView(
    valuesOf(start, { activeMs: 60_500.75, depth: 40 }, server.now + 0.5),
  );
  server.advance(10_000);
  await core.recordArticleView(valuesOf(start, { activeMs: 70_900, depth: 30 }, server.now));
  // 同じイベント ID は 1 つの項目にまとまる（値はそれぞれ大きいほう）
  expect(await core.countPending()).toBe(1);
  await core.sync();

  expect(server.activityRequests).toEqual([
    [
      {
        id: start.eventId,
        type: "article_opened",
        articleId: article.id,
        startedAt: new Date(start.startedAt).toISOString(),
        activeSeconds: 70,
        depth: 40,
      },
    ],
  ]);
  expect([...server.views.values()]).toMatchObject([{ activeSeconds: 70, depth: 40 }]);
});

test("覚えの更新から 10 分以内に開き直すと続きになり、10 分を過ぎると新しい閲覧になる", async () => {
  const { core, server } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  await core.sync();

  const first = await core.beginArticleView(article.id);
  server.advance(30_000);
  await core.recordArticleView(valuesOf(first, { activeMs: 30_000, depth: 50 }, server.now));

  server.advance(9 * 60_000);
  const again = await core.beginArticleView(article.id);
  expect(again).toMatchObject({
    eventId: first.eventId,
    startedAt: first.startedAt,
    activeMs: 30_000,
    depth: 50,
  });
  // 積まずに更新した時刻だけを書いても、続きにできる長さが延びる
  server.advance(5 * 60_000);
  await core.touchArticleView(valuesOf(again, { activeMs: 0, depth: 0 }, server.now));
  expect(await core.countPending()).toBe(1);

  server.advance(9 * 60_000);
  expect((await core.beginArticleView(article.id)).eventId).toBe(first.eventId);

  server.advance(10 * 60_000);
  const fresh = await core.beginArticleView(article.id);
  expect(fresh.eventId).not.toBe(first.eventId);
  expect(fresh).toMatchObject({ activeMs: 0, depth: 0, startedAt: server.now });
});

test("操作のない 10 分で終えたときは最後の操作の時刻で更新し、次の閲覧は新しくなる", async () => {
  const { core, server } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  await core.sync();

  const first = await core.beginArticleView(article.id);
  const lastOperation = server.now + 20_000;
  server.advance(10 * 60_000 + 20_000);
  await core.recordArticleView(valuesOf(first, { activeMs: 20_000, depth: 10 }, lastOperation));
  expect((await core.beginArticleView(article.id)).eventId).not.toBe(first.eventId);
});

test("2 つ目のタブが同じ記事を開くと、出している閲覧の続きになり、送る値は大きいほうに残る", async () => {
  const { core, server } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  await core.sync();

  const tabA = await core.beginArticleView(article.id);
  server.advance(20_000);
  const tabB = await core.beginArticleView(article.id);
  expect(tabB.eventId).toBe(tabA.eventId);
  await core.recordArticleView(valuesOf(tabA, { activeMs: 50_000, depth: 30 }, server.now));
  await core.recordArticleView(valuesOf(tabB, { activeMs: 10_000, depth: 80 }, server.now));
  await core.sync();
  expect([...server.views.values()]).toMatchObject([{ activeSeconds: 50, depth: 80 }]);
});

test("ほかのユーザーの閲覧は積まず、ログアウトで閲覧の覚えを消す", async () => {
  const { core, server, db } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  await core.sync();
  const start = await core.beginArticleView(article.id);

  await core.recordArticleView({
    ...valuesOf(start, { activeMs: 30_000, depth: 10 }, server.now),
    userId: "someone-else",
  });
  expect(await core.countPending()).toBe(0);

  await core.signOut();
  expect(await db.all("select * from article_views")).toEqual([]);
});

test("書き込みの直後に応答を失っても、同じイベント ID で送り直し、値は増えない", async () => {
  const { server } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  let loseReply = true;
  const db = await openMemoryDb();
  const options = {
    db,
    baseUrl: "https://sendo.test/api/v1",
    now: () => server.now,
    fetch: (async (input, init) => {
      const response = await server.fetch(input, init);
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/v1/activity" && loseReply) {
        loseReply = false;
        throw new TypeError("response was lost");
      }
      return response;
    }) satisfies typeof fetch,
  };
  const core = await ReaderCore.open(options);
  await core.restoreSession();
  await core.sync();
  const start = await core.beginArticleView(article.id);
  server.advance(40_000);
  await core.recordArticleView(valuesOf(start, { activeMs: 40_000, depth: 60 }, server.now));

  await expect(core.sync()).rejects.toMatchObject({ kind: "network" });
  expect(server.views.size).toBe(1);
  // 起動し直しても、未送信の操作と閲覧の覚えが DB に残る
  const reopened = await ReaderCore.open(options);
  expect(await reopened.countPending()).toBe(1);
  await reopened.sync();
  expect(server.activityRequests).toHaveLength(2);
  expect([...server.views.values()]).toMatchObject([{ id: start.eventId, activeSeconds: 40 }]);
  expect((await reopened.beginArticleView(article.id)).eventId).toBe(start.eventId);
});

test("前の版の sendo が新しい形を断っても、操作を捨てて同期を続ける", async () => {
  const { core, server } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  await core.sync();
  server.viewsSupported = false;
  const start = await core.beginArticleView(article.id);
  server.advance(30_000);
  await core.recordArticleView(valuesOf(start, { activeMs: 30_000, depth: 10 }, server.now));
  await core.setRead(article.id, true);
  await core.sync();
  expect(await core.countPending()).toBe(0);
  expect(server.views.size).toBe(0);
});

test("前の版で積んだ開封の記録が残っていれば、送って捨てる", async () => {
  const { core, server, db } = await setup();
  const feed = server.subscribe({ url: "https://example.com/feed" });
  const article = server.deliver(feed.id);
  await core.sync();
  const event = {
    id: crypto.randomUUID(),
    articleId: article.id,
    occurredAt: new Date(server.now).toISOString(),
  };
  await db.run("insert into pending_ops (kind, key, payload, created_at) values (?, ?, ?, ?)", [
    "recordArticleOpens",
    "articleOpens",
    JSON.stringify({ kind: "recordArticleOpens", events: [event] }),
    server.now,
  ]);
  await core.sync();
  expect(server.activityRequests).toEqual([[event]]);
  expect(await core.countPending()).toBe(0);
  expect(server.views.size).toBe(0);
});
