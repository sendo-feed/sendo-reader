import { describe, expect, test } from "vitest";
import { ApiError, ReaderCore, type Table } from "../src";
import { getSetting } from "../src/db/settings";
import { TAGS_BACKFILL_KEY, TAGS_BACKFILL_PROGRESS_KEY } from "../src/db/tags";
import { FakeSendo } from "./fake-sendo";
import { DAY, openMemoryDb, setup } from "./helpers";

/** 購読を 1 つ持ち、同期し終えた端末。tags が false なら、相手はタグに対応する前の sendo */
async function subscribed(options: { tags?: boolean } = {}) {
  const context = await setup();
  context.server.tagsSupported = options.tags ?? true;
  const feed = context.server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  await context.core.sync();
  return { ...context, feed };
}

type Context = Awaited<ReturnType<typeof subscribed>>;

/** 記事に付いて見えるタグの名前 */
async function tagNames(core: Context["core"], articleId: string): Promise<string[]> {
  return (await core.listArticleTags(articleId)).map((tag) => tag.name);
}

/** 手元にある記事のタグの行の数（付いていないものも） */
async function localArticleTagRows(db: Context["db"], articleId: string): Promise<number> {
  const [row] = await db.all<{ n: number }>(
    "select count(*) as n from article_tags where article_id = ?",
    [articleId],
  );
  return row?.n ?? 0;
}

/**
 * タグを受け取る前から同期していた端末の、手元の古い記事（既読で、受信箱に入ってから 30 日より
 * たったもの。記事のタグの最初の同期の範囲の外）。sendo はまだタグに対応していない
 */
async function oldDevice(count = 1) {
  const context = await setup();
  context.server.tagsSupported = false;
  const feed = context.server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  // 端末が最初に同期する前から sendo にある、既読の古い記事。手元には来ない
  const remote = context.server.deliver(feed.id, { title: "remote" });
  context.server.setArticleState(remote.id, { read: true });
  context.server.advance(31 * DAY);
  await context.core.sync();
  const old = Array.from({ length: count }, (_, i) =>
    context.server.deliver(feed.id, {
      title: `old ${i}`,
      publishedAt: context.server.now - i,
    }),
  );
  await context.core.sync();
  for (const article of old) context.server.setArticleState(article.id, { read: true });
  context.server.advance(31 * DAY);
  await context.core.sync();
  await context.core.backfillArticleTags();
  return { ...context, feed, old, remote };
}

describe("タグと記事のタグを同期で受け取る", () => {
  test("付いているタグだけを、タグを作った順に出す。手で外したものと消した印のあるものは出さない", async () => {
    const { server, core, feed } = await subscribed();
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.advance(1);
    const security = server.addTag("セキュリティ");
    server.advance(1);
    const anime = server.addTag("アニメ");
    server.advance(1);
    const gpu = server.addTag("NVIDIA");
    server.setArticleTag(article.id, gpu.id, { kind: "auto", on: true });
    server.setArticleTag(article.id, ai.id, { kind: "manual", on: true });
    server.setArticleTag(article.id, security.id, { kind: "manual", on: false });
    server.setArticleTag(article.id, anime.id, { kind: "auto", on: true });
    server.removeArticleTag(article.id, anime.id);
    const changes: Table[][] = [];
    core.onChange((tables) => changes.push([...tables]));

    await core.sync();
    expect(await tagNames(core, article.id)).toEqual(["AI", "NVIDIA"]);
    expect(changes.some((tables) => tables.includes("tags"))).toBe(true);
    expect(await core.listArticleTags(article.id)).toEqual([
      { tagId: ai.id, name: "AI" },
      { tagId: gpu.id, name: "NVIDIA" },
    ]);
  });

  test("タグが付く・外れる・消える、名前が変わると、次の同期で変わる", async () => {
    const { server, core, db, feed } = await subscribed();
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    const gpu = server.addTag("NVIDIA");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    await core.sync();
    expect(await tagNames(core, article.id)).toEqual(["AI"]);

    // ほかの端末で付けた、自動の判定で外れた、名前を変えた
    server.setArticleTag(article.id, gpu.id, { kind: "manual", on: true });
    server.removeArticleTag(article.id, ai.id);
    server.renameTag(gpu.id, "GPU");
    await core.sync();
    expect(await tagNames(core, article.id)).toEqual(["GPU"]);

    // 手で外した
    server.setArticleTag(article.id, gpu.id, { kind: "manual", on: false });
    await core.sync();
    expect(await tagNames(core, article.id)).toEqual([]);

    // タグを消すと、記事のタグにも消した印が付いて届く
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    await core.sync();
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
    server.deleteTag(ai.id);
    await core.sync();
    expect(await tagNames(core, article.id)).toEqual([]);
    expect(await localArticleTagRows(db, article.id)).toBe(1);
  });

  test("タグの消した印だけが届いて、記事のタグの消した印がまだでも、消えたタグは出さない", async () => {
    const { server, core, db, feed } = await subscribed();
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    await core.sync();

    server.deleteTag(ai.id);
    // 1 ページにタグの消した印だけが載って止まる
    server.pageSize = 1;
    server.failNext(null, null, "network");
    await core.sync().catch(() => undefined);
    expect(await localArticleTagRows(db, article.id)).toBe(1);
    expect(await tagNames(core, article.id)).toEqual([]);

    await core.sync();
    expect(await localArticleTagRows(db, article.id)).toBe(0);
  });

  test("受信箱から消えた記事の記事のタグは、記事の記録ではなく、記事のタグの消した印で消える", async () => {
    const { server, core, db, feed } = await subscribed();
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    await core.sync();

    server.removeFromInbox(article.id);
    // 記事の消した記録だけが届いて止まる。記事のタグは消さない
    server.pageSize = 1;
    server.failNext(null, null, "network");
    await core.sync().catch(() => undefined);
    expect(await core.getArticle(article.id)).toBeNull();
    expect(await localArticleTagRows(db, article.id)).toBe(1);

    await core.sync();
    expect(await localArticleTagRows(db, article.id)).toBe(0);
  });

  test("手元にない記事の記事のタグも置き、あとからその記事が届いたら出す", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    // 最初の同期の範囲の外（既読で古い）の記事。新しい端末には来ない
    const article = server.deliver(feed.id);
    server.setArticleState(article.id, { read: true });
    server.advance(31 * DAY);
    const ai = server.addTag("AI");
    const { core, db } = await setupWith(server);
    await core.sync();
    expect(await core.getArticle(article.id)).toBeNull();

    // 記事のタグだけが差分で届く
    server.setArticleTag(article.id, ai.id, { kind: "manual", on: true });
    await core.sync();
    expect(await core.getArticle(article.id)).toBeNull();
    expect(await localArticleTagRows(db, article.id)).toBe(1);

    // ほかの端末でスターを付けたなどで、記事が差分で届く
    server.setArticleState(article.id, { starred: true });
    await core.sync();
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
  });

  test("消した印が回収されて最初から取り直したら、タグと記事のタグを届いたもので置き換える", async () => {
    const { server, core, db, feed } = await subscribed();
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    const gpu = server.addTag("NVIDIA");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(article.id, gpu.id, { kind: "auto", on: true });
    await core.sync();

    server.deleteTag(ai.id);
    server.purgeTombstones();
    const result = await core.sync();
    expect(result.pull.reset).toBe(true);
    expect(await tagNames(core, article.id)).toEqual(["NVIDIA"]);
    expect(await localArticleTagRows(db, article.id)).toBe(1);
    const [row] = await db.all<{ n: number }>("select count(*) as n from tags");
    expect(row?.n).toBe(1);
  });

  test("ログアウトすると、タグと記事のタグと補う印も消える", async () => {
    const { server, core, db, feed } = await subscribed();
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    await core.sync();
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");

    await core.signOut();
    const [tags] = await db.all<{ n: number }>("select count(*) as n from tags");
    const [rows] = await db.all<{ n: number }>("select count(*) as n from article_tags");
    expect([tags?.n, rows?.n]).toEqual([0, 0]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBeNull();
  });

  test.each([
    ["付け方が知らない値", { kind: "rule" }],
    ["付いているかが真偽値でない", { on: 1 }],
  ])(
    "同期で届いた記事のタグの形が違えば（%s）server として失敗し、手元は変えない",
    async (_, patch) => {
      const server = new FakeSendo();
      const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
      const article = server.deliver(feed.id);
      const ai = server.addTag("AI");
      server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
      server.signInAs();
      const core = await ReaderCore.open({
        db: await openMemoryDb(),
        baseUrl: "https://sendo.test/api/v1",
        fetch: async (input, init) => {
          const response = await server.fetch(input, init);
          if (!new URL((input as Request).url).pathname.endsWith("/sync")) return response;
          const body = (await response.json()) as { articleTags: Record<string, unknown>[] };
          body.articleTags = body.articleTags.map((row) => ({ ...row, ...patch }));
          return new Response(JSON.stringify(body));
        },
      });
      await core.restoreSession();
      const error = await core.sync().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ kind: "server" });
      expect(await core.listArticleTags(article.id)).toEqual([]);
      expect(await core.listFeeds()).toEqual([]);
    },
  );
});

describe("古い記事の記事のタグを補う", () => {
  test("タグに対応した sendo に前からのカーソルで同期すると、タグを最初から受け取り、手元の古い記事の分を補う", async () => {
    const { server, core, db, feed, old, remote } = await oldDevice();
    const [oldArticle] = old;
    if (oldArticle === undefined) throw new Error("記事がない");
    expect(server.articleListRequests).toEqual([]);
    const ai = server.addTag("AI");
    const gpu = server.addTag("NVIDIA");
    const recent = server.deliver(feed.id);
    server.setArticleTag(oldArticle.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(oldArticle.id, gpu.id, { kind: "manual", on: false });
    server.setArticleTag(recent.id, gpu.id, { kind: "auto", on: true });
    // 手元にない記事（sendo の受信箱にだけある古い記事）
    server.setArticleTag(remote.id, ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;

    await core.sync();
    // 最初の同期の範囲の記事の分だけが、同期で届く
    expect(await tagNames(core, recent.id)).toEqual(["NVIDIA"]);
    expect(await tagNames(core, oldArticle.id)).toEqual([]);

    const changes: Table[][] = [];
    core.onChange((tables) => changes.push([...tables]));
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${gpu.id}&limit=100`,
    ]);
    // 付いている記事の項目に、手で外したものも含めて付いてくる
    expect(await tagNames(core, oldArticle.id)).toEqual(["AI"]);
    expect(await localArticleTagRows(db, oldArticle.id)).toBe(2);
    expect(changes).toContainEqual(["tags"]);
    // 記事そのものは足さない
    expect(await core.getArticle(remote.id)).toBeNull();
    expect(await localArticleTagRows(db, remote.id)).toBe(0);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");

    // 補うのは 1 回だけ
    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toHaveLength(2);
  });

  test("同期のあとに、裏で補う（同期の結果は待たせない）", async () => {
    const { server, core, old } = await oldDevice();
    const ai = server.addTag("AI");
    server.setArticleTag(old[0]?.id ?? "", ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    let release = () => {};
    server.articleListGate = new Promise((resolve) => {
      release = resolve;
    });

    await core.sync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(server.articleListRequests).toHaveLength(1);
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual([]);
    release();
    await core.backfillArticleTags();
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual(["AI"]);
  });

  test("新しい端末（カーソルなしの最初の同期）では補わない", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    const { core, db } = await setupWith(server);

    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([]);
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("新しい端末の最初の同期が途中で切れ、続きをカーソル付きで取っても、補わない", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    server.addTag("AI");
    server.deliver(feed.id);
    server.pageSize = 1;
    server.failNext(null, null, "network");
    const { core, db } = await setupWith(server);
    await core.sync().catch(() => undefined);

    server.pageSize = 100;
    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("タグがまだない sendo でも印を置き、あとでタグを作っても補わない", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    const article = server.deliver(feed.id);
    const { core, db } = await setupWith(server);
    await core.sync();
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");

    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([]);
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
  });

  test("補う対象は、補う印を置いた同期を取り終えたときのタグ。あとから作ったタグは補わない", async () => {
    const { server, core, old } = await oldDevice();
    const ai = server.addTag("AI");
    server.tagsSupported = true;
    server.articleListFailures.push("network");
    await core.sync();
    await expect(core.backfillArticleTags()).rejects.toMatchObject({ kind: "network" });

    const gpu = server.addTag("NVIDIA");
    server.setArticleTag(old[0]?.id ?? "", gpu.id, { kind: "auto", on: true });
    await core.sync();
    await core.backfillArticleTags();
    // あとから作ったタグの記事のタグは、差分で範囲によらず届く
    expect(server.articleListRequests).toEqual([
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
    ]);
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual(["NVIDIA"]);
  });

  test("途中で届かなくなったら、次の同期のあとに残した続きのページから読む", async () => {
    const { server, core, db, old } = await oldDevice(101);
    const ai = server.addTag("AI");
    const gpu = server.addTag("NVIDIA");
    for (const article of old) server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(old[0]?.id ?? "", gpu.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    server.articleListFailures.push(null, "network");

    await core.sync();
    await expect(core.backfillArticleTags()).rejects.toMatchObject({ kind: "network" });
    // 1 ページめの 100 件は置けている
    expect(await tagNames(core, old[99]?.id ?? "")).toEqual(["AI"]);
    expect(await tagNames(core, old[100]?.id ?? "")).toEqual([]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("pending");

    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
      `/api/v1/articles?tagId=${gpu.id}&limit=100`,
    ]);
    expect(await tagNames(core, old[100]?.id ?? "")).toEqual(["AI"]);
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual(["AI", "NVIDIA"]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("残したカーソルを断られたら、そのタグを 1 ページめから読み直す", async () => {
    const { server, core, db, old } = await oldDevice(101);
    const ai = server.addTag("AI");
    for (const article of old) server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    server.articleListFailures.push(null, 400);

    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
    ]);
    expect(await tagNames(core, old[100]?.id ?? "")).toEqual(["AI"]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("読み直してもまたカーソルを断られたら、そのタグを飛ばして次のタグへ進む", async () => {
    const { server, core, db, old } = await oldDevice(101);
    const ai = server.addTag("AI");
    const gpu = server.addTag("NVIDIA");
    for (const article of old) server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(old[0]?.id ?? "", gpu.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    server.articleListFailures.push(null, 400, null, 400);

    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
      `/api/v1/articles?tagId=${gpu.id}&limit=100`,
    ]);
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual(["AI", "NVIDIA"]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test.each([
    ["400 で断られた", 400],
    ["応答の形が違う", "shape"],
  ] as const)(
    "やり直しても変わらない失敗（%s）なら、そのタグを飛ばして次のタグへ進む",
    async (_, failure) => {
      const { server, core, db, old } = await oldDevice();
      const ai = server.addTag("AI");
      const gpu = server.addTag("NVIDIA");
      server.setArticleTag(old[0]?.id ?? "", gpu.id, { kind: "auto", on: true });
      server.tagsSupported = true;
      if (failure === "shape") {
        // 知らない付け方の記事のタグ（sendo が付け方を足した、など）
        server.setArticleTag(old[0]?.id ?? "", ai.id, { kind: "auto", on: true });
        const row = [...server.articleTags.values()].find((r) => r.tagId === ai.id);
        if (row !== undefined) (row as { kind: string }).kind = "rule";
      } else {
        server.articleListFailures.push(failure);
      }
      // 同期で届く記事のタグの範囲の外なので、同期は止まらない
      await core.sync();
      await core.backfillArticleTags();
      expect(server.articleListRequests).toEqual([
        `/api/v1/articles?tagId=${ai.id}&limit=100`,
        `/api/v1/articles?tagId=${gpu.id}&limit=100`,
      ]);
      expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
    },
  );

  test("sendo の 5xx では飛ばさず、次の同期のあとに同じタグから読む", async () => {
    const { server, core, db, old } = await oldDevice();
    const ai = server.addTag("AI");
    server.setArticleTag(old[0]?.id ?? "", ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    server.articleListFailures.push(503);
    await core.sync();
    await expect(core.backfillArticleTags()).rejects.toMatchObject({ kind: "server" });
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("pending");

    await core.sync();
    await core.backfillArticleTags();
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual(["AI"]);
  });

  test("前から使う端末で、タグが 1 つもなければ、読まずに補い終える", async () => {
    const { server, core, db } = await oldDevice();
    server.tagsSupported = true;
    await core.sync();
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("pending");
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("前から使う端末でも、タグが初めて載るのが最初からの取り直しなら、補わない", async () => {
    const { server, core, db, old } = await oldDevice();
    const ai = server.addTag("AI");
    server.setArticleTag(old[0]?.id ?? "", ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    // 消した記録が回収されて、カーソルが使えない
    server.removeFromInbox(old[0]?.id ?? "");
    server.purgeTombstones();
    const result = await core.sync();
    expect(result.pull.reset).toBe(true);
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("補う途中で最初から取り直しても、補う印と進み具合は残り、続きから読む", async () => {
    const { server, core, db, old } = await oldDevice(101);
    const ai = server.addTag("AI");
    for (const article of old) server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    server.articleListFailures.push(null, "network");
    await core.sync();
    await expect(core.backfillArticleTags()).rejects.toMatchObject({ kind: "network" });
    // 取り直しのあとも手元に残る記事（スターを付けたので、最初の同期の範囲に入る）
    await core.setStarred(old[100]?.id ?? "", true);

    // 消した記録が回収されて、最初から取り直す
    server.removeFromInbox(old[1]?.id ?? "");
    server.purgeTombstones();
    const result = await core.sync();
    expect(result.pull.reset).toBe(true);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("pending");
    await core.backfillArticleTags();
    expect(server.articleListRequests.at(-1)).toBe(
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
    );
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
    expect(await tagNames(core, old[100]?.id ?? "")).toEqual(["AI"]);
  });

  test("補う途中でタグが消えたら（404）、そのタグを飛ばして次のタグへ進む", async () => {
    const { server, core, db, old } = await oldDevice();
    const ai = server.addTag("AI");
    const gpu = server.addTag("NVIDIA");
    server.setArticleTag(old[0]?.id ?? "", gpu.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    server.articleListFailures.push("network");
    await core.sync();
    await expect(core.backfillArticleTags()).rejects.toMatchObject({ kind: "network" });

    // 次の同期でタグの消した印が届いても、補う対象には残っているので、補う処理は 404 を受ける
    server.deleteTag(ai.id);
    await core.sync();
    await core.backfillArticleTags();
    expect(server.articleListRequests).toEqual([
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${gpu.id}&limit=100`,
    ]);
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual(["NVIDIA"]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("補う 1 ページを読んでいる間に変わった記事のタグは、あとの同期で新しい状態になる", async () => {
    const { server, core, old } = await oldDevice();
    const article = old[0];
    if (article === undefined) throw new Error("記事がない");
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    await core.sync();

    // 補う応答（付いている）を作ったあと、返す前に、ほかの端末で外し、同期を頼む
    let release = () => {};
    server.articleListGate = new Promise((resolve) => {
      release = resolve;
    });
    const backfill = core.backfillArticleTags();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(server.articleListRequests).toHaveLength(1);
    server.setArticleTag(article.id, ai.id, { kind: "manual", on: false });
    const sync = core.sync();
    release();
    await Promise.all([backfill, sync]);
    expect(await tagNames(core, article.id)).toEqual([]);
  });

  test("補っている間にログアウトしたら、書かずに止める", async () => {
    const { server, core, db, old } = await oldDevice();
    const ai = server.addTag("AI");
    server.setArticleTag(old[0]?.id ?? "", ai.id, { kind: "auto", on: true });
    server.tagsSupported = true;
    await core.sync();
    let release = () => {};
    server.articleListGate = new Promise((resolve) => {
      release = resolve;
    });
    const backfill = core.backfillArticleTags().catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await core.signOut();
    release();
    await backfill;
    const [rows] = await db.all<{ n: number }>("select count(*) as n from article_tags");
    expect(rows?.n).toBe(0);
    // 進み具合と印も、ログアウトのあとに書き戻さない
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBeNull();
    expect(await getSetting(db, TAGS_BACKFILL_PROGRESS_KEY)).toBeNull();
  });
});

/** 状態を作った偽の sendo に、新しい端末でログインする */
async function setupWith(server: FakeSendo) {
  const db = await openMemoryDb();
  const core = await ReaderCore.open({
    db,
    baseUrl: "https://sendo.test/api/v1",
    fetch: server.fetch,
    now: () => server.now,
  });
  server.signInAs();
  await core.restoreSession();
  return { core, db };
}
