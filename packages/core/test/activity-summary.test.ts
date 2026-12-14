import { describe, expect, test } from "vitest";
import { ACCOUNT_CHANGED, ApiError, type ReadingSummaryQuery } from "../src";
import { readReadingSummary } from "../src/activity-summary";
import { createSendoApi } from "../src/api/client";
import { breakResponseBody } from "./broken-response";
import { setup } from "./helpers";

/**
 * 読書の記録の期間の集計（docs/decisions/dashboard.md の 2・5、sendo の docs/decisions/activity.md の 8）。
 * 画面は ReaderCore の summarizeReading（ワーカー越し）で読む
 */

const USER_B = { id: "user-b", email: "b@example.com" };
const DAY_START = Date.parse("2026-12-01T00:00:00+09:00");

/** 2026-12-01（日本時間）の 1 日 */
const TODAY: ReadingSummaryQuery = {
  since: "2026-12-01T00:00:00+09:00",
  until: "2026-12-02T00:00:00+09:00",
  timeZone: "Asia/Tokyo",
};

function summaryRequests(requests: readonly string[]): string[] {
  return requests.filter((request) => request.startsWith("GET /activity/summary"));
}

async function withRecords(options: Parameters<typeof setup>[0] = {}) {
  const context = await setup(options);
  const { server, core } = context;
  const news = server.subscribe({ url: "https://news.example/feed", title: "News" });
  const blog = server.subscribe({ url: "https://blog.example/feed", title: "Blog" });
  const long = server.deliver(news.id, { title: "Long read", url: "https://news.example/long" });
  const short = server.deliver(blog.id, { title: "Short read", url: "https://blog.example/short" });
  const linked = server.deliver(blog.id, { title: "Only linked", url: "https://blog.example/l" });
  server.setArticleState(long.id, { starred: true });
  // 日本時間の 9:00（月曜から数えて火曜）と 22:30
  server.recordView({
    articleId: long.id,
    startedAt: DAY_START + 9 * 3_600_000,
    activeSeconds: 600,
    depth: 80,
  });
  server.recordView({
    articleId: short.id,
    startedAt: DAY_START + 22.5 * 3_600_000,
    activeSeconds: 30,
    depth: 100,
  });
  server.recordLinkOpen({ articleId: linked.id, openedAt: DAY_START + 10 * 3_600_000 });
  // 期間の外（前の日）
  server.recordView({
    articleId: short.id,
    startedAt: DAY_START - 1,
    activeSeconds: 999,
    depth: 10,
  });
  await core.sync();
  return { ...context, news, blog, long, short, linked };
}

describe("summarizeReading", () => {
  test("切り口ごとの 3 回を読み、合計・記事・フィード・曜日 × 時を 1 つにまとめる", async () => {
    const { server, core, news, blog, long, short, linked } = await withRecords();
    server.requests.length = 0;
    const summary = await core.summarizeReading("user-1", TODAY);

    // 読む前に同じ人かを確かめ、件数は article と feed にだけ、タイムゾーンは weekday_hour にだけ渡す
    expect(server.requests[0]).toBe("GET /me");
    const sent = summaryRequests(server.requests).map(
      (request) => new URL(request.slice("GET ".length), "https://sendo.test").searchParams,
    );
    expect(sent.map((params) => params.get("groupBy"))).toEqual([
      "article",
      "feed",
      "weekday_hour",
    ]);
    expect(sent.map((params) => params.get("limit"))).toEqual(["20", "20", null]);
    expect(sent.map((params) => params.get("timeZone"))).toEqual([null, null, "Asia/Tokyo"]);
    expect(sent.every((params) => !params.has("workspaceIds"))).toBe(true);
    expect(sent[0]?.get("since")).toBe(TODAY.since);
    expect(sent[0]?.get("until")).toBe(TODAY.until);

    expect(summary.totals).toEqual({ views: 2, activeSeconds: 630, articles: 3, linkOpens: 1 });
    expect(summary.workspaces).toBeNull();
    expect(summary.articles.map((a) => a.articleId)).toEqual([long.id, short.id, linked.id]);
    expect(summary.articles[0]).toMatchObject({
      title: "Long read",
      url: "https://news.example/long",
      feedId: news.id,
      feedTitle: "News",
      views: 1,
      activeSeconds: 600,
      maxDepth: 80,
      linkOpens: 0,
      starred: true,
    });
    // リンクだけの記事は、閲覧 0、どこまで読んだかなし
    expect(summary.articles[2]).toMatchObject({ views: 0, maxDepth: null, linkOpens: 1 });
    expect(summary.articlesTruncated).toBe(false);
    expect(summary.feeds.map((f) => [f.feedId, f.title, f.articles, f.activeSeconds])).toEqual([
      [news.id, "News", 1, 600],
      [blog.id, "Blog", 2, 30],
    ]);
    expect(summary.slots).toEqual([
      { weekday: 2, hour: 9, views: 1, activeSeconds: 600 },
      { weekday: 2, hour: 22, views: 1, activeSeconds: 30 },
    ]);
  });

  test("ワークスペースを渡すと、その範囲の購読の記録だけを数え、当たったワークスペースの名前を返す", async () => {
    const { server, core } = await setup();
    const work = server.createWorkspace("Work");
    const home = server.createWorkspace("Home");
    const workFeed = server.subscribe({ url: "https://w.example/feed", workspaceId: work.id });
    const homeFeed = server.subscribe({ url: "https://h.example/feed", workspaceId: home.id });
    const inWork = server.deliver(workFeed.id, { title: "Work article" });
    const inHome = server.deliver(homeFeed.id, { title: "Home article" });
    for (const article of [inWork, inHome]) {
      server.recordView({
        articleId: article.id,
        startedAt: DAY_START + 3_600_000,
        activeSeconds: 60,
        depth: 50,
      });
    }
    await core.sync();
    server.requests.length = 0;
    const summary = await core.summarizeReading("user-1", {
      ...TODAY,
      workspaceIds: [work.id, "gone"],
    });
    expect(
      summaryRequests(server.requests).map((request) =>
        new URL(request.slice(4), "https://sendo.test").searchParams.get("workspaceIds"),
      ),
    ).toEqual([`${work.id},gone`, `${work.id},gone`, `${work.id},gone`]);
    expect(summary.workspaces).toEqual([{ id: work.id, name: "Work" }]);
    expect(summary.articles.map((a) => a.title)).toEqual(["Work article"]);
    expect(summary.totals.views).toBe(1);
  });

  test("404 は not_found のまま投げ、入力を断られたら 400、ログインが切れていたら unauthorized", async () => {
    const { server, core } = await withRecords();
    server.activitySummaryStatus = 404;
    await expect(core.summarizeReading("user-1", TODAY)).rejects.toMatchObject({
      kind: "not_found",
    });

    server.activitySummaryStatus = null;
    await expect(
      core.summarizeReading("user-1", { ...TODAY, timeZone: "Not/AZone" }),
    ).rejects.toMatchObject({ kind: "invalid", status: 400 });

    server.expireSession();
    const error = await core.summarizeReading("user-1", TODAY).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized" });
    expect((error as ApiError).code).not.toBe(ACCOUNT_CHANGED);
    // セッションが切れても、手元のユーザーは残す
    expect(core.currentUser()?.id).toBe("user-1");
  });

  test("届かなければ network。404 と 400 が混ざったら 400、401 と 400 なら 401 を出す（404 はそのほかの失敗）", async () => {
    const { server, core } = await withRecords();
    server.onRequest = async (path) => {
      if (path === "GET /activity/summary") throw new TypeError("offline");
    };
    await expect(core.summarizeReading("user-1", TODAY)).rejects.toMatchObject({
      kind: "network",
    });

    server.onRequest = null;

    // 偽の sendo の答えを、切り口ごとに替える（article は 404、feed は 400）
    const mixed = new Map<string, Response>([
      ["article", jsonResponse(404, { error: { code: "not_found", message: "no" } })],
      ["feed", jsonResponse(400, { error: { code: "invalid_request", message: "bad" } })],
    ]);
    const mixedApi = createSendoApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        return mixed.get(url.searchParams.get("groupBy") ?? "") ?? server.fetch(input);
      },
    });
    await expect(readReadingSummary(mixedApi, TODAY)).rejects.toMatchObject({
      kind: "invalid",
      status: 400,
    });

    // article は 400、feed は 401
    const responses = new Map<string, Response>([
      ["article", jsonResponse(400, { error: { code: "invalid_request", message: "bad" } })],
      ["feed", jsonResponse(401, { error: { code: "unauthorized", message: "no" } })],
    ]);
    const api = createSendoApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        return responses.get(url.searchParams.get("groupBy") ?? "") ?? server.fetch(input);
      },
    });
    await expect(readReadingSummary(api, TODAY)).rejects.toMatchObject({ kind: "unauthorized" });
  });

  test("sendo のセッションが別のユーザーなら、手元を消してそのユーザーに替え、集計は読まない", async () => {
    const { server, core } = await withRecords();
    server.signInAs(USER_B);
    server.requests.length = 0;
    const error = await core.summarizeReading("user-1", TODAY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    expect(summaryRequests(server.requests)).toEqual([]);
    expect(core.currentUser()?.id).toBe(USER_B.id);
  });

  test("画面が読み始めたときのユーザーが手元のユーザーと違えば（もう替わっていた）、読まない", async () => {
    const { server, core } = await withRecords();
    server.requests.length = 0;
    await expect(core.summarizeReading("user-before", TODAY)).rejects.toMatchObject({
      code: ACCOUNT_CHANGED,
    });
    expect(server.requests).toEqual([]);
  });

  test("ユーザーが替わらなければ、読み終えたあとにもう一度 /me を確かめて、集計を返す", async () => {
    const { server, core } = await withRecords();
    server.requests.length = 0;
    const summary = await core.summarizeReading("user-1", TODAY);
    expect(server.requests.filter((request) => request === "GET /me")).toHaveLength(2);
    expect(server.requests.at(-1)).toBe("GET /me");
    expect(summary.totals.views).toBe(2);
    expect(core.currentUser()?.id).toBe("user-1");
  });

  test("読む前の確かめのあと、3 回が届く前に sendo のセッションが別のユーザーに替わったら、答えを捨てて手元をそのユーザーに替える", async () => {
    const { server, core } = await withRecords();
    // 別のタブで、B としてログインし直した（クッキーが B のものになる）
    server.onRequest = async (path) => {
      if (path === "GET /activity/summary" && server.onRequest !== null) {
        server.onRequest = null;
        server.signInAs(USER_B);
      }
    };
    server.requests.length = 0;
    const error = await core.summarizeReading("user-1", TODAY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    expect(summaryRequests(server.requests)).toHaveLength(3);
    expect(server.requests.at(-1)).toBe("GET /me");
    expect(core.currentUser()?.id).toBe(USER_B.id);
  });

  test("3 回のうち 1 回の答えが届いたあとで替わっても、A と B の答えを混ぜて返さない", async () => {
    const seen: { firstBody: { articles: unknown[] } | null } = { firstBody: null };
    let release!: () => void;
    const firstServed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let summaries = 0;
    const { core } = await withRecords({
      wrapFetch: (server) => async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (!url.pathname.endsWith("/activity/summary")) return server.fetch(input, init);
        summaries += 1;
        if (summaries > 1) {
          // 2・3 回目は、1 回目の答えが A として返ってから送る
          await firstServed;
          return server.fetch(input, init);
        }
        try {
          const response = await server.fetch(input, init);
          seen.firstBody = await response.clone().json();
          // 別のタブで、B としてログインし直した
          server.signInAs(USER_B);
          return response;
        } finally {
          release();
        }
      },
    });
    const error = await core.summarizeReading("user-1", TODAY).catch((e: unknown) => e);
    expect(summaries).toBe(3);
    // 1 回目は A の記録で答えられていた
    expect(seen.firstBody?.articles.length).toBeGreaterThan(0);
    expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    expect(core.currentUser()?.id).toBe(USER_B.id);
  });

  test("読み終えたあとの /me でセッションが切れていたら（401）、答えを返さず、手元のユーザーは残す", async () => {
    const { server, core } = await withRecords();
    let summaries = 0;
    server.onRequest = async (path) => {
      if (path === "GET /activity/summary") summaries += 1;
      if (path === "GET /me" && summaries === 3) server.expireSession();
    };
    const error = await core.summarizeReading("user-1", TODAY).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized" });
    expect((error as ApiError).code).not.toBe(ACCOUNT_CHANGED);
    expect(core.currentUser()?.id).toBe("user-1");
  });

  test("読み終えたあとの /me を待っている間にログアウトしたら、答えを返さない", async () => {
    const { server, core } = await withRecords();
    let summaries = 0;
    let signingOut: Promise<void> | null = null;
    server.onRequest = async (path) => {
      if (path === "GET /activity/summary") summaries += 1;
      if (path === "GET /me" && summaries === 3 && signingOut === null) {
        signingOut = core.signOut();
      }
    };
    await expect(core.summarizeReading("user-1", TODAY)).rejects.toMatchObject({
      code: ACCOUNT_CHANGED,
    });
    await signingOut;
    expect(core.currentUser()).toBeNull();
  });

  test("読み終えたあとの /me が届かなければ、届かない失敗にして答えを返さない（手元のユーザーは残す）", async () => {
    const { server, core } = await withRecords();
    let summaries = 0;
    server.onRequest = async (path) => {
      if (path === "GET /activity/summary") summaries += 1;
      if (path === "GET /me" && summaries === 3) throw new TypeError("offline");
    };
    const error = await core.summarizeReading("user-1", TODAY).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "network" });
    expect((error as ApiError).code).not.toBe(ACCOUNT_CHANGED);
    expect(core.currentUser()?.id).toBe("user-1");
  });

  test("読んでいる途中でログアウトしたら、答えを返さない", async () => {
    const { server, core } = await withRecords();
    let signingOut: Promise<void> | null = null;
    server.onRequest = async (path) => {
      if (path === "GET /activity/summary" && signingOut === null) signingOut = core.signOut();
    };
    await expect(core.summarizeReading("user-1", TODAY)).rejects.toMatchObject({
      code: ACCOUNT_CHANGED,
    });
    await signingOut;
  });
});

describe("形の違う応答の失敗の種類と文（api/shape.ts）", () => {
  test.each([
    [
      "必須の項目がない",
      ({ truncated: _, ...rest }: Record<string, unknown>) => rest,
      "sendo の読書の記録の集計の応答の形が違う（truncated）",
    ],
    [
      "配列のはずが文字列",
      (body: Record<string, unknown>) => ({ ...body, articles: "none" }),
      "sendo の読書の記録の集計の応答の形が違う（articles）",
    ],
    // 切り口の外の項目は null で返る（null なら受ける）。項目がないのは今の sendo の応答ではない
    [
      "articles の項目がない",
      ({ articles: _, ...rest }: Record<string, unknown>) => rest,
      "sendo の読書の記録の集計の応答の形が違う（articles）",
    ],
    [
      "feeds の項目がない",
      ({ feeds: _, ...rest }: Record<string, unknown>) => rest,
      "sendo の読書の記録の集計の応答の形が違う（feeds）",
    ],
    [
      "slots の項目がない",
      ({ slots: _, ...rest }: Record<string, unknown>) => rest,
      "sendo の読書の記録の集計の応答の形が違う（slots）",
    ],
  ])("%s", async (_, change, message) => {
    const { server, core } = await setup();
    breakResponseBody(server, "GET /activity/summary", change);
    const error = await core.summarizeReading("user-1", TODAY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "server", message });
  });
});

describe("readReadingSummary の応答の確かめ", () => {
  function apiReturning(bodies: Record<string, unknown>) {
    return createSendoApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        return jsonResponse(200, bodies[url.searchParams.get("groupBy") ?? ""]);
      },
    });
  }

  const totals = { views: 1, activeSeconds: 61, articles: 1, linkOpens: 0 };
  const base = { totals, workspaces: null, articles: null, feeds: null, slots: null };

  test("知らない項目は無視し、http ／ https でない URL は null にする", async () => {
    const api = apiReturning({
      article: {
        ...base,
        extra: "ignored",
        articles: [
          {
            article: { id: "a1", title: "<b>Title</b>", url: "javascript:alert(1)", more: 1 },
            feed: null,
            views: 1,
            activeSeconds: 61,
            maxDepth: 100,
            linkOpens: 0,
            firstAt: "2026-12-01T00:00:00Z",
            lastAt: "2026-12-01T00:01:00Z",
            starred: null,
          },
        ],
        truncated: true,
      },
      feed: { ...base, feeds: [], truncated: false },
      weekday_hour: { ...base, slots: [], truncated: false },
    });
    const summary = await readReadingSummary(api, TODAY);
    expect(summary.workspaces).toBeNull();
    expect(summary.articlesTruncated).toBe(true);
    expect(summary.articles).toEqual([
      {
        articleId: "a1",
        title: "<b>Title</b>",
        url: null,
        feedId: null,
        feedTitle: null,
        views: 1,
        activeSeconds: 61,
        maxDepth: 100,
        linkOpens: 0,
        firstAt: Date.parse("2026-12-01T00:00:00Z"),
        lastAt: Date.parse("2026-12-01T00:01:00Z"),
        starred: null,
      },
    ]);
  });

  const articleRow = (id: string) => ({
    article: { id, title: null, url: null },
    feed: null,
    views: 1,
    activeSeconds: 1,
    maxDepth: null,
    linkOpens: 0,
    firstAt: "2026-12-01T00:00:00Z",
    lastAt: "2026-12-01T00:00:00Z",
    starred: null,
  });
  const feedRow = (id: string) => ({
    feed: { id, title: null },
    views: 1,
    articles: 1,
    activeSeconds: 1,
    linkOpens: 0,
  });

  test("ID の違う記事とフィードは、そのまま受ける（重なりの確かめの対照）", async () => {
    const bodies = {
      article: { ...base, articles: [articleRow("a1"), articleRow("a2")], truncated: false },
      feed: { ...base, feeds: [feedRow("f1"), feedRow("f2")], truncated: false },
      weekday_hour: { ...base, slots: [], truncated: false },
    };
    const summary = await readReadingSummary(apiReturning(bodies), TODAY);
    expect(summary.articles.map((a) => a.articleId)).toEqual(["a1", "a2"]);
    expect(summary.feeds.map((f) => f.feedId)).toEqual(["f1", "f2"]);
  });

  test.each([
    ["合計が負", { article: { ...base, totals: { ...totals, views: -1 } } }],
    ["どこまで読んだかが 100 を超える", { article: { ...base, articles: [{ maxDepth: 101 }] } }],
    ["曜日が 1〜7 の外", { weekday_hour: { ...base, slots: [{ weekday: 0, hour: 1 }] } }],
    ["切り口の答えがない", { feed: { ...base, truncated: false } }],
    [
      "workspaces の項目がない",
      { article: { ...base, workspaces: undefined, articles: [], truncated: false } },
    ],
    [
      "記事の ID が重なる",
      { article: { ...base, articles: [articleRow("a1"), articleRow("a1")] } },
    ],
    ["フィードの ID が重なる", { feed: { ...base, feeds: [feedRow("f1"), feedRow("f1")] } }],
    [
      "曜日と時の枠が重なる",
      {
        weekday_hour: {
          ...base,
          slots: [
            { weekday: 2, hour: 9, views: 1, activeSeconds: 60 },
            { weekday: 2, hour: 9, views: 2, activeSeconds: 30 },
          ],
        },
      },
    ],
  ])("形が違えば server の失敗にする（%s）", async (_, override) => {
    const good = {
      article: { ...base, articles: [], truncated: false },
      feed: { ...base, feeds: [], truncated: false },
      weekday_hour: { ...base, slots: [], truncated: false },
    };
    const bodies: Record<string, unknown> = { ...good };
    for (const [key, value] of Object.entries(override)) {
      bodies[key] = { truncated: false, ...(value as object) };
    }
    await expect(readReadingSummary(apiReturning(bodies), TODAY)).rejects.toMatchObject({
      kind: "server",
    });
  });
});

describe("hasPendingScopeChanges", () => {
  test("ワークスペースへ移す操作か購読をやめる操作が残っている間は true、送り終えたら false", async () => {
    const { server, core } = await setup();
    const work = server.createWorkspace("Work");
    const feed = server.subscribe({ url: "https://w.example/feed" });
    const other = server.subscribe({ url: "https://o.example/feed" });
    await core.sync();
    expect(await core.hasPendingScopeChanges()).toBe(false);

    // ほかの操作（既読など）では false のまま
    const article = server.deliver(feed.id, { title: "A" });
    await core.sync();
    await core.setRead(article.id, true);
    expect(await core.hasPendingScopeChanges()).toBe(false);

    await core.moveFeedToWorkspace(feed.id, feed.subscriptionId, work.id);
    expect(await core.hasPendingScopeChanges()).toBe(true);
    await core.sync();
    expect(await core.hasPendingScopeChanges()).toBe(false);

    await core.unsubscribe(other.id);
    expect(await core.hasPendingScopeChanges()).toBe(true);
    // 届かなければ残る
    server.failNext("network");
    await core.sync().catch(() => {});
    expect(await core.hasPendingScopeChanges()).toBe(true);
    await core.sync();
    expect(await core.hasPendingScopeChanges()).toBe(false);
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
