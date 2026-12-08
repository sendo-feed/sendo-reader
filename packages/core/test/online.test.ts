import { describe, expect, test, vi } from "vitest";
import { ApiError } from "../src";
import { breakResponseBody } from "./broken-response";
import { setup } from "./helpers";

function must<T>(value: T | null): T {
  if (value === null) throw new Error("null だった");
  return value;
}

describe("フィードの取得時刻", () => {
  test("時刻がないことも手元に記録し、購読が同期で消えたときに記録も消す", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    await core.sync();
    expect(await core.getFeedFetchTimes(feed.id)).toBeNull();

    await core.refreshFeedFetchTimes(feed.id);
    expect(await core.getFeedFetchTimes(feed.id)).toEqual({
      lastFetchedAt: null,
      lastSuccessfulFetchAt: null,
      sitemap: null,
    });

    server.unsubscribe(feed.id);
    await core.sync();
    expect(await core.getFeedFetchTimes(feed.id)).toBeNull();
  });

  test("時刻の応答を待っている間に購読をやめたら、時刻を置かない", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    feed.lastFetchedAt = server.now;
    await core.sync();
    server.onRequest = async (path) => {
      if (path === "GET /feeds") await core.unsubscribe(feed.id);
    };

    expect(await core.refreshFeedFetchTimes(feed.id)).toBeNull();
    expect(await core.getFeedFetchTimes(feed.id)).toBeNull();
  });
});

describe("サイトマップの方式のフィードの基準（sendo の page-feed-sitemaps.md の 15）", () => {
  test("基準を取得時刻と一緒に読んで手元に置き、基準ができたら置き換える", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://block.example/news" });
    feed.sitemap = { baselineAt: null, urlCount: null, prefixes: ["/inside/"] };
    await core.sync();

    const waiting = { baselineAt: null, urlCount: null, prefixes: ["/inside/"] };
    expect((await core.refreshFeedFetchTimes(feed.id))?.sitemap).toEqual(waiting);
    expect((await core.getFeedFetchTimes(feed.id))?.sitemap).toEqual(waiting);

    const baselineAt = Date.parse("2026-12-01T00:00:00.000Z");
    feed.lastFetchedAt = baselineAt;
    feed.sitemap = { baselineAt, urlCount: 266, prefixes: ["/inside/", "/news/"] };
    const ready = { baselineAt, urlCount: 266, prefixes: ["/inside/", "/news/"] };
    expect(await core.refreshFeedFetchTimes(feed.id)).toEqual({
      lastFetchedAt: baselineAt,
      lastSuccessfulFetchAt: null,
      sitemap: ready,
    });
    expect((await core.getFeedFetchTimes(feed.id))?.sitemap).toEqual(ready);
  });

  test("件数が 0 の基準も、そのまま置く", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://block.example/news" });
    feed.sitemap = { baselineAt: server.now, urlCount: 0, prefixes: ["/inside/"] };
    await core.sync();

    await core.refreshFeedFetchTimes(feed.id);
    expect((await core.getFeedFetchTimes(feed.id))?.sitemap).toEqual({
      baselineAt: server.now,
      urlCount: 0,
      prefixes: ["/inside/"],
    });
  });

  test("読み直しが届かなければ、手元の基準は前回の記録のまま", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://block.example/news" });
    feed.sitemap = { baselineAt: server.now, urlCount: 266, prefixes: ["/inside/"] };
    await core.sync();
    await core.refreshFeedFetchTimes(feed.id);

    feed.sitemap = { baselineAt: server.now, urlCount: 300, prefixes: ["/inside/"] };
    server.onRequest = async (path) => {
      if (path === "GET /feeds") throw new TypeError("offline");
    };
    await expect(core.refreshFeedFetchTimes(feed.id)).rejects.toThrow();
    expect((await core.getFeedFetchTimes(feed.id))?.sitemap).toEqual({
      baselineAt: server.now,
      urlCount: 266,
      prefixes: ["/inside/"],
    });
  });

  test("形の合わない基準は、基準なしとして扱う", async () => {
    const { parseSitemapBaseline } = await import("../src/online");
    expect(parseSitemapBaseline(null)).toBeNull();
    expect(parseSitemapBaseline({ baselineAt: null, urlCount: null })).toBeNull();
    expect(parseSitemapBaseline({ baselineAt: null, urlCount: null, prefixes: [] })).toBeNull();
    expect(
      parseSitemapBaseline({ baselineAt: "not a time", urlCount: -1, prefixes: ["/a/", 3] }),
    ).toEqual({ baselineAt: null, urlCount: null, prefixes: ["/a/"] });
  });
});

describe("フィードの候補を探す", () => {
  test("サイトの URL から候補を返す", async () => {
    const { server, core } = await setup();
    server.discoverable.set("https://blog.example/", [
      { url: "https://blog.example/feed.xml", title: "記事" },
      { url: "https://blog.example/comments.xml", title: null },
    ]);
    expect(await core.discoverFeeds("https://blog.example/")).toEqual([
      { url: "https://blog.example/feed.xml", title: "記事" },
      { url: "https://blog.example/comments.xml", title: null },
    ]);
  });

  test("取得できない、許されていない URL は、理由のコードを付けて失敗する", async () => {
    const { core } = await setup();
    const notAllowed = (await core.discoverFeeds("http://127.0.0.1/").catch((e) => e)) as ApiError;
    expect([notAllowed.kind, notAllowed.code]).toEqual(["invalid", "url_not_allowed"]);
    const failed = (await core.discoverFeeds("https://down.example/").catch((e) => e)) as ApiError;
    expect([failed.kind, failed.code]).toEqual(["invalid", "fetch_failed"]);
  });
});

describe("購読する前のプレビュー", () => {
  const listPage = {
    url: "https://news.example/list",
    title: "News <b>一覧</b>",
    articles: [
      {
        url: "https://news.example/posts/1",
        title: "<b>太字</b>の記事",
        publishedAt: "2026-11-30T00:00:00.000Z",
        otherHost: false,
      },
      {
        url: "https://media.example/interview",
        title: null,
        publishedAt: null,
        otherHost: true,
      },
    ],
  };

  test("フィードのないサイトの URL では、一覧のページの記事を返し、手元も sendo も変えない", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://news.example/", listPage);

    expect(await core.previewSubscription("https://news.example/")).toEqual({
      kind: "page",
      page: {
        url: "https://news.example/list",
        title: "News <b>一覧</b>",
        articles: [
          {
            url: "https://news.example/posts/1",
            title: "<b>太字</b>の記事",
            publishedAt: Date.parse("2026-11-30T00:00:00.000Z"),
            otherHost: false,
          },
          {
            url: "https://media.example/interview",
            title: null,
            publishedAt: null,
            otherHost: true,
          },
        ],
        sitemap: null,
      },
    });
    expect(await core.listFeeds()).toEqual([]);
    expect(server.subscribeRequests).toEqual([]);
  });

  test("プレビューのあとに同じ URL で購読すると、一覧のページから作るフィードが手元に入る", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://news.example/", listPage);
    const preview = await core.previewSubscription("https://news.example/");
    expect(preview?.kind).toBe("page");

    const feed = must(await core.subscribe("https://news.example/"));
    expect(server.subscribeRequests).toMatchObject([{ url: "https://news.example/" }]);
    expect(feed).toMatchObject({ url: "https://news.example/list", title: "News <b>一覧</b>" });
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id }]);
  });

  test("プレビューのあとに一覧のページを読めなくなっていたら、購読は理由のコードで失敗し、手元は変えない", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://news.example/", listPage);
    await core.previewSubscription("https://news.example/");
    server.previewable.set("https://news.example/", { status: 422, code: "robots_disallowed" });

    const error = (await core.subscribe("https://news.example/").catch((e) => e)) as ApiError;
    expect([error.kind, error.code]).toEqual(["invalid", "robots_disallowed"]);
    expect(await core.listFeeds()).toEqual([]);
  });

  test.each([
    ["autoTagging", "autoTagging"],
    ["subscriptionId", "subscriptionId"],
  ])(
    "購読の応答に %s がなければ、形の違う応答として server の失敗にし、手元に書かない",
    async (_, field) => {
      const { server, core } = await setup();
      server.fetchable.set("https://blog.example/feed.xml", "Blog");
      breakResponseBody(server, "POST /feeds", (body) => {
        const { [field]: _removed, ...feed } = body.feed as Record<string, unknown>;
        return { ...body, feed };
      });
      const error = (await core
        .subscribe("https://blog.example/feed.xml")
        .catch((e) => e)) as ApiError;
      expect(error.kind).toBe("server");
      expect(await core.listFeeds()).toEqual([]);
    },
  );

  test("ふつうのフィードが見つかる URL では、そのフィードを返す", async () => {
    const { server, core } = await setup();
    server.fetchable.set("https://blog.example/feed.xml", "Blog");
    expect(await core.previewSubscription("https://blog.example/feed.xml")).toEqual({
      kind: "feed",
      feed: { url: "https://blog.example/feed.xml", title: "Blog" },
    });
  });

  test("記事がない、robots.txt で許されていない、混んでいる、使えない URL は、理由のコードを付けて失敗する", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://empty.example/", {
      url: "https://empty.example/",
      title: null,
      articles: [],
    });
    server.previewable.set("https://robots.example/", { status: 422, code: "robots_disallowed" });
    server.previewable.set("https://busy.example/", { status: 503, code: "preview_busy" });
    const failure = async (url: string) => {
      const error = (await core.previewSubscription(url).catch((e) => e)) as ApiError;
      return [error.kind, error.code];
    };
    expect(await failure("https://empty.example/")).toEqual(["invalid", "no_articles"]);
    expect(await failure("https://robots.example/")).toEqual(["invalid", "robots_disallowed"]);
    expect(await failure("https://busy.example/")).toEqual(["server", "preview_busy"]);
    expect(await failure("https://down.example/")).toEqual(["invalid", "fetch_failed"]);
    expect(await failure("http://127.0.0.1/")).toEqual(["invalid", "url_not_allowed"]);
  });

  test("404 は null にせず、ほかの失敗と同じく not_found のまま投げる", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://news.example/", listPage);
    server.failNext(404);
    const error = (await core
      .previewSubscription("https://news.example/")
      .catch((e) => e)) as ApiError;
    expect(error.kind).toBe("not_found");
  });

  test("知らない項目（あとの版の sendo が足すもの）があっても、無視して記事を返す", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://news.example/", {
      ...listPage,
      layout: { cards: 2 },
      articles: listPage.articles.map((article) => ({ ...article, extra: 1 })),
    } as typeof listPage);
    const preview = await core.previewSubscription("https://news.example/");
    expect(preview).toEqual({
      kind: "page",
      page: {
        url: listPage.url,
        title: listPage.title,
        articles: [
          {
            url: "https://news.example/posts/1",
            title: "<b>太字</b>の記事",
            publishedAt: Date.parse("2026-11-30T00:00:00.000Z"),
            otherHost: false,
          },
          {
            url: "https://media.example/interview",
            title: null,
            publishedAt: null,
            otherHost: true,
          },
        ],
        sitemap: null,
      },
    });
  });

  test("page の sitemap の項目がない応答は、形の違う応答として server の失敗にする", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://news.example/", listPage);
    breakResponseBody(server, "GET /feeds/preview", (body) => {
      const { sitemap: _, ...page } = body.page as Record<string, unknown>;
      return { ...body, page };
    });
    const error = (await core
      .previewSubscription("https://news.example/")
      .catch((e) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test.each([
    [
      "必須の項目がない",
      (body: Record<string, unknown>) => {
        const { articles: _, ...page } = body.page as Record<string, unknown>;
        return { ...body, page };
      },
    ],
    [
      "配列のはずが文字列",
      (body: Record<string, unknown>) => ({
        ...body,
        page: { ...(body.page as Record<string, unknown>), articles: "none" },
      }),
    ],
  ])("形の違う応答の失敗の種類と文（api/shape.ts。%s）", async (_, change) => {
    const { server, core } = await setup();
    server.previewable.set("https://news.example/", listPage);
    breakResponseBody(server, "GET /feeds/preview", change);
    const error = await core.previewSubscription("https://news.example/").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "server", message: "sendo のプレビューの応答の形が違う" });
  });

  test("応答の形が違えば、server の失敗にする", async () => {
    const { server, core } = await setup();
    const broken = (articles: unknown[]) =>
      server.previewable.set("https://broken.example/", {
        ...listPage,
        articles: articles as typeof listPage.articles,
      });
    broken([{ url: "https://news.example/a", title: 1, publishedAt: null, otherHost: false }]);
    let error = (await core
      .previewSubscription("https://broken.example/")
      .catch((e) => e)) as ApiError;
    expect(error.kind).toBe("server");
    broken([{ url: "https://news.example/a", title: null, publishedAt: null }]);
    error = (await core.previewSubscription("https://broken.example/").catch((e) => e)) as ApiError;
    expect(error.kind).toBe("server");
    // 読めない日付は、日付なしにする
    broken([
      { url: "https://news.example/a", title: null, publishedAt: "someday", otherHost: false },
    ]);
    expect(await core.previewSubscription("https://broken.example/")).toMatchObject({
      page: { articles: [{ publishedAt: null }] },
    });
  });
});

describe("サイトマップの区切りで購読する", () => {
  const site = "https://block.example/news";
  const sitemapPage = {
    url: "https://block.example/news",
    title: "Block",
    articles: [
      {
        url: "https://media.example/interview",
        title: "外のインタビュー",
        publishedAt: null,
        otherHost: true,
      },
    ],
    sitemap: {
      partial: false,
      // 件数の少ない順に並べて、core が件数の多い順に並べ直すことを確かめる
      groups: [
        { prefix: "/documents/", count: 3, examples: ["https://block.example/documents/a.pdf"] },
        {
          prefix: "/inside/",
          count: 42,
          examples: [
            "https://block.example/inside/<b>one</b>",
            "https://block.example/inside/two",
            "https://block.example/inside/three",
          ],
        },
        { prefix: "/press/", count: 3, examples: [] },
      ],
    },
  };

  test("プレビューは、区切りの候補を件数の多い順に、例の URL を受けたままの文字で返す", async () => {
    const { server, core } = await setup();
    server.previewable.set(site, sitemapPage);
    const preview = await core.previewSubscription(site);
    expect(preview).toEqual({
      kind: "page",
      page: {
        url: site,
        title: "Block",
        articles: [
          {
            url: "https://media.example/interview",
            title: "外のインタビュー",
            publishedAt: null,
            otherHost: true,
          },
        ],
        sitemap: {
          partial: false,
          groups: [
            {
              prefix: "/inside/",
              count: 42,
              examples: [
                "https://block.example/inside/<b>one</b>",
                "https://block.example/inside/two",
                "https://block.example/inside/three",
              ],
            },
            // 同じ件数は、来た順のまま
            {
              prefix: "/documents/",
              count: 3,
              examples: ["https://block.example/documents/a.pdf"],
            },
            { prefix: "/press/", count: 3, examples: [] },
          ],
        },
      },
    });
    expect(server.subscribeRequests).toEqual([]);
  });

  test("途中まで読んで止めたプレビューは、その印を返す。候補が空でもよい", async () => {
    const { server, core } = await setup();
    server.previewable.set(site, {
      ...sitemapPage,
      articles: [],
      sitemap: { partial: true, groups: [] },
    });
    expect(await core.previewSubscription(site)).toMatchObject({
      page: { articles: [], sitemap: { partial: true, groups: [] } },
    });
  });

  test("選んだ区切りを sitemapPrefixes に付けて購読し、手元にフィードが入る", async () => {
    const { server, core } = await setup();
    server.previewable.set(site, sitemapPage);
    await core.previewSubscription(site);

    const feed = must(await core.subscribe(site, null, null, ["/inside/"]));
    expect(server.subscribeRequests).toEqual([
      { url: site, folderId: null, sitemapPrefixes: ["/inside/"] },
    ]);
    expect(feed).toMatchObject({ url: site, title: "Block (/inside/)" });
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id, title: "Block (/inside/)" }]);
  });

  test("区切りを渡さなければ（カードの方式）、sitemapPrefixes を付けずに購読する", async () => {
    const { server, core } = await setup();
    server.previewable.set(site, sitemapPage);
    await core.previewSubscription(site);

    const feed = must(await core.subscribe(site));
    expect(server.subscribeRequests).toEqual([{ url: site, folderId: null }]);
    expect(feed).toMatchObject({ url: site, title: "Block" });
    // 同じ一覧のページでも、区切りを付けたフィードとは別のフィードになる
    const sitemapFeed = must(await core.subscribe(site, null, null, ["/inside/", "/press/"]));
    expect(sitemapFeed.id).not.toBe(feed.id);
    expect(sitemapFeed.title).toBe("Block (/inside/, /press/)");
    expect(await core.listFeeds()).toHaveLength(2);
  });

  test("サイトマップが大きすぎる・読めないサイトは、プレビューが理由のコードで失敗する", async () => {
    const { server, core } = await setup();
    server.previewable.set("https://large.example/", { status: 422, code: "sitemap_too_large" });
    server.previewable.set("https://broken.example/", {
      status: 422,
      code: "sitemap_unreadable",
    });
    const failure = async (url: string) => {
      const error = (await core.previewSubscription(url).catch((e) => e)) as ApiError;
      return [error.kind, error.code];
    };
    expect(await failure("https://large.example/")).toEqual(["invalid", "sitemap_too_large"]);
    expect(await failure("https://broken.example/")).toEqual(["invalid", "sitemap_unreadable"]);
  });

  test("プレビューのあとにサイトマップが大きくなっていたら、購読は理由のコードで失敗し、手元は変えない", async () => {
    const { server, core } = await setup();
    server.previewable.set(site, sitemapPage);
    await core.previewSubscription(site);
    server.previewable.set(site, { status: 422, code: "sitemap_too_large" });

    const error = (await core
      .subscribe(site, null, null, ["/inside/"])
      .catch((e) => e)) as ApiError;
    expect([error.kind, error.code]).toEqual(["invalid", "sitemap_too_large"]);
    expect(await core.listFeeds()).toEqual([]);

    // サイトマップが読めるようになれば、同じ区切りでやり直せる
    server.previewable.set(site, sitemapPage);
    const feed = must(await core.subscribe(site, null, null, ["/inside/"]));
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id }]);
  });

  test("区切りの候補がなくなっていたら、購読は sitemap_not_available で失敗する", async () => {
    const { server, core } = await setup();
    server.previewable.set(site, sitemapPage);
    await core.previewSubscription(site);
    server.previewable.set(site, { ...sitemapPage, sitemap: null });

    const error = (await core
      .subscribe(site, null, null, ["/inside/"])
      .catch((e) => e)) as ApiError;
    expect([error.kind, error.code]).toEqual(["invalid", "sitemap_not_available"]);
    expect(await core.listFeeds()).toEqual([]);
  });

  test("区切りの候補の形が違えば、server の失敗にする", async () => {
    const { server, core } = await setup();
    const broken = (sitemap: unknown) =>
      server.previewable.set(site, {
        ...sitemapPage,
        sitemap: sitemap as typeof sitemapPage.sitemap,
      });
    const kind = async () =>
      ((await core.previewSubscription(site).catch((e) => e)) as ApiError).kind;
    broken({ partial: "no", groups: [] });
    expect(await kind()).toBe("server");
    broken({ partial: false, groups: [{ prefix: "/a/", count: "3", examples: [] }] });
    expect(await kind()).toBe("server");
    broken({ partial: false, groups: [{ prefix: "/a/", count: 3, examples: [1] }] });
    expect(await kind()).toBe("server");
    broken({ partial: false, groups: [{ count: 3, examples: [] }] });
    expect(await kind()).toBe("server");
  });
});

describe("購読", () => {
  test("購読したフィードはすぐ手元に入り、記事は次の同期で届く", async () => {
    const { server, core } = await setup();
    server.fetchable.set("https://blog.example/feed.xml", "Blog");
    const changes: string[][] = [];
    core.onChange((tables) => changes.push([...tables]));

    const feed = must(await core.subscribe("https://blog.example/feed.xml"));
    expect(feed).toMatchObject({ url: "https://blog.example/feed.xml", title: "Blog" });
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id }]);
    expect(changes).toEqual([["feeds"]]);

    server.deliver(feed.id, { title: "first" });
    await core.sync();
    expect((await core.listArticles()).map((a) => a.title)).toEqual(["first"]);
  });

  test("フィードが見つからなければ feed_not_found で失敗し、手元は変えない", async () => {
    const { core } = await setup();
    const error = (await core.subscribe("https://none.example/").catch((e) => e)) as ApiError;
    expect(error.code).toBe("feed_not_found");
    expect(await core.listFeeds()).toEqual([]);
  });

  test("手元で作ったばかりのフォルダにも入れられる（購読する前に、フォルダを sendo に作る）", async () => {
    const { server, core } = await setup();
    server.fetchable.set("https://blog.example/feed.xml", null);
    const folderId = await core.createFolder("Tech");
    // フォルダの作成はまだ送れていない
    server.failNext("network");
    await core.sync().catch(() => undefined);

    const feed = must(await core.subscribe("https://blog.example/feed.xml", folderId));
    expect(server.folders.get(folderId)?.name).toBe("Tech");
    expect(feed.folderId).toBe(folderId);
    expect(server.feeds.get(feed.id)?.folderId).toBe(folderId);
    await core.sync();
    expect(await core.listFeeds()).toMatchObject([{ folderId }]);
  });

  test("作れなかったフォルダ（その ID が使えない）には入れず、フォルダなしで購読する", async () => {
    const { server, core } = await setup();
    server.fetchable.set("https://blog.example/feed.xml", null);
    await core.sync();
    const folderId = await core.createFolder("Tech");
    server.foreignFolderIds.add(folderId);

    const feed = must(await core.subscribe("https://blog.example/feed.xml", folderId));
    expect(feed.folderId).toBeNull();
    expect(server.feeds.get(feed.id)?.folderId).toBeNull();
    expect(await core.listFolders()).toEqual([]);
    expect(await core.countPending()).toBe(0);
  });

  test("すでに購読していれば、それを返し、指定したフォルダに移す", async () => {
    const { server, core } = await setup();
    const folder = server.createFolder("Tech");
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    await core.sync();

    const feed = must(await core.subscribe("https://blog.example/feed.xml", folder.id));
    expect(feed.id).toBe(existing.id);
    await core.sync();
    expect(server.feeds.get(existing.id)?.folderId).toBe(folder.id);
  });

  test("まだ送っていない購読の停止を先に送ってから購読する（順番を入れ替えない）", async () => {
    const { server, core } = await setup();
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    server.fetchable.set("https://blog.example/feed.xml", null);
    await core.sync();
    await core.unsubscribe(existing.id);

    const feed = must(await core.subscribe("https://blog.example/feed.xml"));
    await core.sync();
    expect(server.feeds.get(feed.id)?.deletedAt).toBeNull();
    expect(await core.listFeeds()).toMatchObject([{ id: feed.id }]);
  });
});

describe("OPML の取り込み", () => {
  test("OPML をそのまま送り、受け付けた数を返す", async () => {
    const { server, core } = await setup();
    const xml = `<?xml version="1.0"?><opml version="2.0"><body>
      <outline text="a" xmlUrl="https://a.example/feed"/>
      <outline text="b" xmlUrl="https://b.example/feed"/></body></opml>`;
    expect(await core.importOpml(xml)).toEqual({ accepted: 2, skippedCount: 0, skipped: [] });
    expect(server.opmlImports).toEqual([xml]);
  });
});

describe("購読の応答を待っている間の操作", () => {
  test("待っている間にしたフォルダの移動を、応答で戻さない", async () => {
    const { server, core } = await setup();
    const tech = server.createFolder("Tech");
    const news = server.createFolder("News");
    const existing = server.subscribe({ url: "https://blog.example/feed.xml", folderId: tech.id });
    await core.sync();

    server.onRequest = async (path) => {
      if (path === "POST /feeds") await core.moveFeed(existing.id, news.id);
    };
    const feed = await core.subscribe("https://blog.example/feed.xml", tech.id);
    expect(feed?.folderId).toBe(news.id);
    expect(await core.listFeeds()).toMatchObject([{ folderId: news.id }]);
    await core.sync();
    expect(server.feeds.get(existing.id)?.folderId).toBe(news.id);
  });

  test("待っている間に購読をやめたら、応答で戻さず null を返す", async () => {
    const { server, core } = await setup();
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    await core.sync();

    server.onRequest = async (path) => {
      if (path === "POST /feeds") await core.unsubscribe(existing.id);
    };
    expect(await core.subscribe("https://blog.example/feed.xml")).toBeNull();
    expect(await core.listFeeds()).toEqual([]);
  });

  test("フォルダを作ったあとの操作が届かなくても、作ったフォルダに購読できる", async () => {
    const { server, core } = await setup();
    server.fetchable.set("https://blog.example/feed.xml", null);
    const existing = server.subscribe({ url: "https://other.example/feed.xml" });
    await core.sync();
    const folderId = await core.createFolder("Tech");
    await core.moveFeed(existing.id, null);
    // フォルダの作成は届き、次の移動で届かなくなる
    server.failNext(null, null, "network");
    await core.sync().catch(() => undefined);
    expect(server.folders.get(folderId)?.name).toBe("Tech");

    const feed = await core.subscribe("https://blog.example/feed.xml", folderId);
    await core.sync();
    expect(feed?.folderId).toBe(folderId);
    expect(server.feeds.get(feed?.id ?? "")?.folderId).toBe(folderId);
  });
});

describe("購読と OPML の、まだ送っていない操作との順番", () => {
  test("待っている間に移す先のフォルダを消したら、そのフォルダには移さない", async () => {
    const { server, core } = await setup();
    const tech = server.createFolder("Tech");
    const news = server.createFolder("News");
    const existing = server.subscribe({ url: "https://blog.example/feed.xml", folderId: tech.id });
    await core.sync();

    server.onRequest = async (path) => {
      if (path === "POST /feeds") await core.deleteFolder(news.id);
    };
    const feed = await core.subscribe("https://blog.example/feed.xml", news.id);
    expect(feed?.folderId).toBe(tech.id);
    await core.sync();
    expect(server.feeds.get(existing.id)?.folderId).toBe(tech.id);
    expect(server.folders.get(news.id)?.deletedAt).not.toBeNull();
  });

  test("OPML を取り込む前に、まだ送っていない購読の停止を送る", async () => {
    const { server, core } = await setup();
    const existing = server.subscribe({ url: "https://a.example/feed" });
    await core.sync();
    await core.unsubscribe(existing.id);

    server.onRequest = async (path) => {
      if (path === "POST /opml") {
        // 取り込みを受けた時点で、購読の停止はもう届いている
        expect(server.feeds.get(existing.id)?.deletedAt).not.toBeNull();
      }
    };
    await core.importOpml('<opml><body><outline xmlUrl="https://a.example/feed"/></body></opml>');
    expect(await core.countPending()).toBe(0);
  });
});

describe("購読と同期を 1 つずつ行う", () => {
  test("応答を待っている間に購読をやめて同期しても、古い応答でフィードを戻さない", async () => {
    const { server, core } = await setup();
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    await core.sync();

    let syncing: Promise<unknown> | undefined;
    server.onRequest = async (path) => {
      if (path === "POST /feeds") {
        server.onRequest = null;
        await core.unsubscribe(existing.id);
        syncing = core.sync();
      }
    };
    expect(await core.subscribe("https://blog.example/feed.xml")).toBeNull();
    await syncing;
    expect(await core.listFeeds()).toEqual([]);
    expect(server.feeds.get(existing.id)?.deletedAt).not.toBeNull();
  });
});

describe("購読を呼んだあとの操作は、購読より先に送らない", () => {
  test("先に積んだ操作を送っている間に購読をやめても、購読のあとに送る（呼んだ順を守る）", async () => {
    const { server, core } = await setup();
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    await core.sync();
    await core.createFolder("Tech");

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.onRequest = async (path) => {
      if (path === "POST /folders") {
        server.onRequest = null;
        await held;
      }
    };
    const subscribing = core.subscribe("https://blog.example/feed.xml");
    await vi.waitFor(() => expect(server.requests).toContain("POST /folders"));
    await core.unsubscribe(existing.id);
    release();

    expect(await subscribing).toBeNull();
    expect(server.requests.filter((r) => r.startsWith("DELETE /feeds/"))).toEqual([]);
    await core.sync();
    expect(server.feeds.get(existing.id)?.deletedAt).not.toBeNull();
    expect(await core.listFeeds()).toEqual([]);
  });

  test("購読を呼んだあとの移動を、購読より前に送る移動にまとめない", async () => {
    const { server, core } = await setup();
    const tech = server.createFolder("Tech");
    const news = server.createFolder("News");
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    await core.sync();
    await core.moveFeed(existing.id, tech.id);

    server.onRequest = async (path) => {
      if (path.startsWith("PATCH /feeds/")) {
        server.onRequest = null;
        await core.moveFeed(existing.id, news.id);
      }
    };
    await core.subscribe("https://blog.example/feed.xml", tech.id);
    await core.sync();
    expect(server.feeds.get(existing.id)?.folderId).toBe(news.id);
    expect(await core.listFeeds()).toMatchObject([{ folderId: news.id }]);
  });
});

describe("続けて呼んだ購読", () => {
  test("同じフィードを続けて別のフォルダに購読したら、あとから呼んだほうのフォルダになる", async () => {
    const { server, core } = await setup();
    const tech = server.createFolder("Tech");
    const news = server.createFolder("News");
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    await core.sync();

    const first = core.subscribe("https://blog.example/feed.xml", tech.id);
    const second = core.subscribe("https://blog.example/feed.xml", news.id);
    await Promise.all([first, second]);
    await core.sync();
    expect(server.feeds.get(existing.id)?.folderId).toBe(news.id);
    expect(await core.listFeeds()).toMatchObject([{ folderId: news.id }]);
  });
});

describe("書き込みを待たずに購読を呼んだとき", () => {
  test("購読の停止を待たずに同じフィードを購読しても、呼んだ順に、購読が残る", async () => {
    const { server, core } = await setup();
    const existing = server.subscribe({ url: "https://blog.example/feed.xml" });
    server.fetchable.set("https://blog.example/feed.xml", null);
    await core.sync();

    const unsubscribing = core.unsubscribe(existing.id);
    const feed = await core.subscribe("https://blog.example/feed.xml");
    await unsubscribing;
    await core.sync();
    expect(feed).not.toBeNull();
    const active = [...server.feeds.values()].filter((f) => f.deletedAt === null);
    expect(active.map((f) => f.url)).toEqual(["https://blog.example/feed.xml"]);
    expect(await core.listFeeds()).toMatchObject([{ url: "https://blog.example/feed.xml" }]);
  });
});
