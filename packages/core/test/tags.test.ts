import { describe, expect, test, vi } from "vitest";
import { ACCOUNT_CHANGED, ApiError, ReaderCore, type Table, type TagCandidateAction } from "../src";
import { getSetting } from "../src/db/settings";
import { TAGS_BACKFILL_KEY, TAGS_BACKFILL_PROGRESS_KEY } from "../src/db/tags";
import { SyncScheduler } from "../src/sync/scheduler";
import { breakResponseBody } from "./broken-response";
import { FakeSendo, USER } from "./fake-sendo";
import { DAY, forgetCursorPositions, openMemoryDb, setup } from "./helpers";

const USER_B = { id: "user-b", email: "b@example.com" };

/** 購読を 1 つ持ち、同期し終えた端末 */
async function subscribed() {
  const context = await setup();
  const feed = context.server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  await context.core.sync();
  return { ...context, feed };
}

type Context = Awaited<ReturnType<typeof subscribed>>;

/** 記事に付いて見えるタグの名前（付いているものだけ） */
async function tagNames(core: Context["core"], articleId: string): Promise<string[]> {
  return (await core.listArticleTags(articleId))
    .filter((tag) => tag.attached)
    .map((tag) => tag.name);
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
 * タグを頼む前の版の reader で同期していた端末の、手元の古い記事（既読で、受信箱に入ってから 30 日より
 * たったもの。記事のタグの最初の同期の範囲の外）。手元に残ったカーソルはタグの位置を持たず、補う印も
 * ない（本番の操作では作れないので、同期し終えたあとで直接書き換える）
 */
async function oldDevice(count = 1) {
  const context = await setup();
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
  await context.db.run("delete from settings where key in (?, ?)", [
    TAGS_BACKFILL_KEY,
    TAGS_BACKFILL_PROGRESS_KEY,
  ]);
  await forgetCursorPositions(context.db, ["tags", "articleTags"]);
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
      { tagId: ai.id, name: "AI", attached: true, manual: true },
      { tagId: security.id, name: "セキュリティ", attached: false, manual: true },
      { tagId: anime.id, name: "アニメ", attached: false, manual: false },
      { tagId: gpu.id, name: "NVIDIA", attached: true, manual: false },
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

  test("同期のあとの裏の補いが版で断られたら、同期と同じく止める（docs/decisions/local-first.md の 7）", async () => {
    const { server, core, old } = await oldDevice();
    const ai = server.addTag("AI");
    server.setArticleTag(old[0]?.id ?? "", ai.id, { kind: "auto", on: true });
    const scheduler = new SyncScheduler(core);
    // 同期は通り、そのあとの補い（GET /articles?tagId）で、sendo の版が合わなくなっている
    server.onRequest = async (path) => {
      if (path !== "GET /articles") return;
      server.onRequest = null;
      server.apiVersion -= 1;
    };

    await scheduler.syncNow();
    expect(scheduler.status.lastSyncedAt).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 断られた 1 回で、この回の補いはやめる
    expect(server.requests.filter((r) => r.startsWith("GET /articles?"))).toHaveLength(1);
    expect(scheduler.status).toMatchObject({ error: "api_version", apiVersion: "server_outdated" });
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual([]);
    scheduler.stop();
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

  test("読み直してもまたカーソルを断られたら、この回は止め、次の同期のあとに続きから読む", async () => {
    const { server, core, db, old } = await oldDevice(101);
    const ai = server.addTag("AI");
    const gpu = server.addTag("NVIDIA");
    for (const article of old) server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(old[0]?.id ?? "", gpu.id, { kind: "auto", on: true });
    server.articleListFailures.push(null, 400, null, 400);

    await core.sync();
    await expect(core.backfillArticleTags()).rejects.toMatchObject({ kind: "cursor_invalid" });
    const ofAi = [
      `/api/v1/articles?tagId=${ai.id}&limit=100`,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
    ];
    expect(server.articleListRequests).toEqual([...ofAi, ...ofAi]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("pending");

    await core.sync();
    await core.backfillArticleTags();
    // 残したカーソル（読み直した 1 ページめのもの）の続きから読む
    expect(server.articleListRequests).toEqual([
      ...ofAi,
      ...ofAi,
      `/api/v1/articles?tagId=${ai.id}&limit=100&cursor=o100`,
      `/api/v1/articles?tagId=${gpu.id}&limit=100`,
    ]);
    expect(await tagNames(core, old[100]?.id ?? "")).toEqual(["AI"]);
    expect(await tagNames(core, old[0]?.id ?? "")).toEqual(["AI", "NVIDIA"]);
    expect(await getSetting(db, TAGS_BACKFILL_KEY)).toBe("done");
  });

  test("sendo の 5xx では飛ばさず、次の同期のあとに同じタグから読む", async () => {
    const { server, core, db, old } = await oldDevice();
    const ai = server.addTag("AI");
    server.setArticleTag(old[0]?.id ?? "", ai.id, { kind: "auto", on: true });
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

/** 記事に見えるタグの状態（付いているか、手直しがあるか） */
async function tagViews(core: Context["core"], articleId: string) {
  return (await core.listArticleTags(articleId)).map(({ name, attached, manual }) => ({
    name,
    attached,
    manual,
  }));
}

/** タグを 2 つ持ち、1 つめが自動で付いた記事を同期し終えた端末 */
async function taggedArticle() {
  const context = await subscribed();
  const { server, core, feed } = context;
  const article = server.deliver(feed.id);
  const ai = server.addTag("AI");
  server.advance(1);
  const gpu = server.addTag("NVIDIA");
  server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
  await core.sync();
  return { ...context, article, ai, gpu };
}

describe("記事のタグを手で付け外しし、手直しを取り消す", () => {
  test("外すと手元にすぐ見え、同期で sendo に手で外した行ができ、外れたまま", async () => {
    const { server, core, article, ai } = await taggedArticle();
    const changes: Table[][] = [];
    core.onChange((tables) => changes.push([...tables]));

    await core.setArticleTag(article.id, ai.id, "off");
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: false, manual: true },
      { name: "NVIDIA", attached: false, manual: false },
    ]);
    expect(changes).toEqual([["tags"]]);
    expect(server.articleTagRequests).toEqual([]);

    await core.sync();
    expect(server.articleTagRequests).toEqual([`PUT ${article.id} ${ai.id} off`]);
    expect([...server.articleTags.values()]).toMatchObject([
      { tagId: ai.id, kind: "manual", on: false, deleted: false },
    ]);
    expect(await core.countPending()).toBe(0);
    expect(await tagNames(core, article.id)).toEqual([]);
  });

  test("今あるタグから付けると手元にすぐ見え、同期のあとも付いたまま", async () => {
    const { server, core, article, gpu } = await taggedArticle();
    await core.setArticleTag(article.id, gpu.id, "on");
    expect(await tagNames(core, article.id)).toEqual(["AI", "NVIDIA"]);
    await core.sync();
    expect(server.articleTagRequests).toEqual([`PUT ${article.id} ${gpu.id} on`]);
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: true, manual: false },
      { name: "NVIDIA", attached: true, manual: true },
    ]);
  });

  test("取り消すと自動の判定の状態に戻り、判定し直すまでは付いていないものとして見える", async () => {
    const { server, core, db, article, ai, gpu } = await taggedArticle();
    await core.setArticleTag(article.id, gpu.id, "on");
    await core.setArticleTag(article.id, ai.id, "off");
    await core.sync();

    // 送る前から付いていないものとして見せ、自動に戻すは出さない
    await core.setArticleTag(article.id, gpu.id, "auto");
    await core.setArticleTag(article.id, ai.id, "auto");
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: false, manual: false },
      { name: "NVIDIA", attached: false, manual: false },
    ]);
    await core.sync();
    expect(server.articleTagRequests.slice(2)).toEqual([
      `DELETE ${article.id} ${gpu.id}`,
      `DELETE ${article.id} ${ai.id}`,
    ]);
    expect([...server.articleTags.values()].every((row) => row.deleted)).toBe(true);
    expect(await localArticleTagRows(db, article.id)).toBe(0);
    expect(await tagNames(core, article.id)).toEqual([]);

    // 自動のタグ付けが判定し直す
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    await core.sync();
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: true, manual: false },
      { name: "NVIDIA", attached: false, manual: false },
    ]);
  });

  test("今と同じ見え方になるだけなら積まない", async () => {
    const { core, article, ai, gpu } = await taggedArticle();
    // 手直しのない組を自動に戻す
    await core.setArticleTag(article.id, ai.id, "auto");
    expect(await core.countPending()).toBe(0);
    await core.setArticleTag(article.id, gpu.id, "off");
    await core.setArticleTag(article.id, gpu.id, "off");
    expect(await core.countPending()).toBe(1);
    // 自動で付いているタグを付けるのは、手で付けることになるので積む
    await core.setArticleTag(article.id, ai.id, "on");
    expect(await core.countPending()).toBe(2);
  });

  test("手元にないタグは not_found で断り、何も積まない", async () => {
    const { core, article } = await taggedArticle();
    await expect(core.setArticleTag(article.id, "tag-unknown", "on")).rejects.toMatchObject({
      kind: "not_found",
    });
    expect(await core.countPending()).toBe(0);
  });

  test("届かない間に付けて外しても手元にすぐ見え、つながったら最後の状態を送り、sendo でも外れたまま", async () => {
    const { server, core, article, gpu } = await taggedArticle();
    await core.setArticleTag(article.id, gpu.id, "on");
    server.failNext("network");
    await expect(core.sync()).rejects.toMatchObject({ kind: "network" });
    await core.setArticleTag(article.id, gpu.id, "off");
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
    // 付け外しは最後の状態にまとめる
    expect(await core.countPending()).toBe(1);

    await core.sync();
    expect(server.articleTagRequests).toEqual([`PUT ${article.id} ${gpu.id} off`]);
    expect(await tagViews(core, article.id)).toContainEqual({
      name: "NVIDIA",
      attached: false,
      manual: true,
    });
  });

  test("送ったかどうか分からないまま送り直しても、結果は変わらない", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "manual", on: true });
    server.signInAs();
    let lose = 0;
    const db = await openMemoryDb();
    const core = await ReaderCore.open({
      db,
      baseUrl: "https://sendo.test/api/v1",
      // 記事のタグの操作は sendo に届いて受け付けられるが、応答だけを失う
      fetch: async (input, init) => {
        const response = await server.fetch(input, init);
        if (/\/tags\//.test(new URL((input as Request).url).pathname) && lose > 0) {
          lose -= 1;
          throw new TypeError("fetch failed");
        }
        return response;
      },
    });
    await core.restoreSession();
    await core.sync();

    for (const state of ["off", "auto"] as const) {
      await core.setArticleTag(article.id, ai.id, state);
      lose = 1;
      await expect(core.sync()).rejects.toMatchObject({ kind: "network" });
      await core.sync();
    }
    expect(server.articleTagRequests).toEqual([
      `PUT ${article.id} ${ai.id} off`,
      `PUT ${article.id} ${ai.id} off`,
      `DELETE ${article.id} ${ai.id}`,
      `DELETE ${article.id} ${ai.id}`,
    ]);
    expect([...server.articleTags.values()]).toMatchObject([{ kind: "auto", deleted: true }]);
    expect(await core.countPending()).toBe(0);
    expect(await core.listArticleTags(article.id)).toEqual([
      { tagId: ai.id, name: "AI", attached: false, manual: false },
    ]);
  });

  test("記事がないと断られたら（404）、操作を捨てて sendo の状態に戻す", async () => {
    const { server, core, article, ai, gpu } = await taggedArticle();
    const rejected: string[] = [];
    core.onReject(({ op, error }) => rejected.push(`${op.kind} ${error.kind}`));
    await core.setArticleTag(article.id, gpu.id, "on");
    await core.setArticleTag(article.id, ai.id, "off");
    // 送る前に、ほかの端末で購読をやめて、記事が受信箱から消えた（スターがないので）
    server.removeFromInbox(article.id);

    const result = await core.sync();
    expect(result.push.rejected).toHaveLength(2);
    expect(rejected).toEqual(["setArticleTag not_found", "setArticleTag not_found"]);
    expect(await core.countPending()).toBe(0);
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: false, manual: false },
      { name: "NVIDIA", attached: false, manual: false },
    ]);
  });

  test("タグが消えたと断られたら（404）、操作を捨て、タグも同期で消える", async () => {
    const { server, core, article, gpu } = await taggedArticle();
    await core.setArticleTag(article.id, gpu.id, "on");
    server.deleteTag(gpu.id);
    const result = await core.sync();
    expect(result.push.rejected).toMatchObject([{ error: { kind: "not_found" } }]);
    expect(await core.countPending()).toBe(0);
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
    expect((await core.listArticleTags(article.id)).map((t) => t.name)).toEqual(["AI"]);
  });
});

/** 偽の sendo への要求のうち、決めたものの応答を、release を呼ぶまで返さない端末 */
async function gatedCore(server: FakeSendo) {
  const gates: { match: (url: URL, method: string) => boolean; wait: Promise<void> }[] = [];
  const db = await openMemoryDb();
  const core = await ReaderCore.open({
    db,
    baseUrl: "https://sendo.test/api/v1",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const response = await server.fetch(request);
      const url = new URL(request.url);
      const index = gates.findIndex((gate) => gate.match(url, request.method));
      if (index >= 0) {
        const [gate] = gates.splice(index, 1);
        await gate?.wait;
      }
      return response;
    },
  });
  server.signInAs();
  await core.restoreSession();
  /** 次に当たる要求の応答を止める。返す関数で放す */
  const hold = (match: (url: URL, method: string) => boolean) => {
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.push({ match, wait });
    return release;
  };
  return { core, db, hold };
}

describe("記事のタグの手の操作が、ほかの処理と重なったとき", () => {
  test("送っている途中に同じ組を自動に戻したら、送り終えても戻した見え方のまま、続けて取り消しを送る", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    const { core, hold } = await gatedCore(server);
    await core.sync();

    await core.setArticleTag(article.id, ai.id, "off");
    const release = hold((url, method) => method === "PUT" && url.pathname.includes("/tags/"));
    const syncing = core.sync();
    await vi.waitFor(() => expect(server.articleTagRequests).toHaveLength(1));
    await core.setArticleTag(article.id, ai.id, "auto");
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: false, manual: false },
    ]);
    release();
    await syncing;
    await core.sync();
    expect(server.articleTagRequests).toEqual([
      `PUT ${article.id} ${ai.id} off`,
      `DELETE ${article.id} ${ai.id}`,
    ]);
    expect(await core.countPending()).toBe(0);
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: false, manual: false },
    ]);
  });

  test("取り消しを送る前に、ほかの端末の取り消しと判定し直しの自動の行が届いていたら、送ったあとも残す", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "manual", on: true });
    const { core, db, hold } = await gatedCore(server);
    await core.sync();

    // 差分を取っている間に、この端末で自動に戻す。その間にほかの端末が取り消し、自動のタグ付けが
    // 判定し直して付いた行が、その差分で届く
    server.revertArticleTag(article.id, ai.id);
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    const release = hold((url) => url.pathname.endsWith("/sync"));
    const syncs = () => server.requests.filter((r) => r.startsWith("GET /sync")).length;
    const before = syncs();
    const syncing = core.sync();
    await vi.waitFor(() => expect(syncs()).toBe(before + 1));
    await core.setArticleTag(article.id, ai.id, "auto");
    release();
    await syncing;
    const [row] = await db.all<{ kind: string }>("select kind from article_tags");
    expect(row?.kind).toBe("auto");
    // 送る前は、付いていないものとして見せる
    expect(await tagNames(core, article.id)).toEqual([]);

    // sendo は手直しのない行には何もせず 204 を返す。手元の自動の行は sendo の今の状態なので残す
    await core.sync();
    expect(server.articleTagRequests).toEqual([`DELETE ${article.id} ${ai.id}`]);
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: true, manual: false },
    ]);
  });

  test("付けたり外したりを繰り返しても、送るのは最後の状態の 1 回", async () => {
    const { server, core, article, gpu } = await taggedArticle();
    await core.setArticleTag(article.id, gpu.id, "on");
    await core.setArticleTag(article.id, gpu.id, "off");
    await core.setArticleTag(article.id, gpu.id, "on");
    expect(await core.countPending()).toBe(1);
    await core.sync();
    expect(server.articleTagRequests).toEqual([`PUT ${article.id} ${gpu.id} on`]);
  });

  test("知らない状態を頼まれたら断り、何も積まない", async () => {
    const { core, article, gpu } = await taggedArticle();
    await expect(
      core.setArticleTag(article.id, gpu.id, "maybe" as unknown as "on"),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await core.countPending()).toBe(0);
  });
});

describe("記事のタグの手の操作のまとめ方", () => {
  test("外すのを送っている途中に付けたら、まとめた付けるを続けて送り、その間も付いたまま見える", async () => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
    const article = server.deliver(feed.id);
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    const { core, db, hold } = await gatedCore(server);
    await core.sync();
    const isPut = (url: URL, method: string) => method === "PUT" && url.pathname.includes("/tags/");

    await core.setArticleTag(article.id, ai.id, "off");
    const releaseOff = hold(isPut);
    const syncing = core.sync();
    await vi.waitFor(() => expect(server.articleTagRequests).toHaveLength(1));
    await core.setArticleTag(article.id, ai.id, "on");
    expect(await core.countPending()).toBe(1);
    const releaseOn = hold(isPut);
    releaseOff();
    await vi.waitFor(() => expect(server.articleTagRequests).toHaveLength(2));
    // 外した応答は手元に書いたが、まとめた付けるを重ねるので、付いたまま見える
    const [row] = await db.all<{ kind: string; attached: number }>(
      "select kind, attached from article_tags",
    );
    expect(row).toEqual({ kind: "manual", attached: 0 });
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: true, manual: true },
    ]);
    releaseOn();
    await syncing;
    expect(server.articleTagRequests).toEqual([
      `PUT ${article.id} ${ai.id} off`,
      `PUT ${article.id} ${ai.id} on`,
    ]);
    expect(await core.countPending()).toBe(0);
    expect(await tagViews(core, article.id)).toEqual([
      { name: "AI", attached: true, manual: true },
    ]);
  });

  test("付けてから自動に戻したら、まとめずに両方を送り、sendo でも取り消される", async () => {
    const { server, core, article, ai } = await taggedArticle();
    // 自動で付いているタグを手で付けてから、取り消す
    await core.setArticleTag(article.id, ai.id, "on");
    await core.setArticleTag(article.id, ai.id, "auto");
    expect(await core.countPending()).toBe(2);
    expect(await tagNames(core, article.id)).toEqual([]);
    await core.sync();
    expect(server.articleTagRequests).toEqual([
      `PUT ${article.id} ${ai.id} on`,
      `DELETE ${article.id} ${ai.id}`,
    ]);
    expect([...server.articleTags.values()]).toMatchObject([{ kind: "auto", deleted: true }]);
    expect(await tagNames(core, article.id)).toEqual([]);
  });

  test("自動に戻してから付けたら、付けるだけにまとめる", async () => {
    const { server, core, article, ai } = await taggedArticle();
    await core.setArticleTag(article.id, ai.id, "off");
    await core.sync();
    await core.setArticleTag(article.id, ai.id, "auto");
    await core.setArticleTag(article.id, ai.id, "on");
    expect(await core.countPending()).toBe(1);
    await core.sync();
    expect(server.articleTagRequests).toEqual([
      `PUT ${article.id} ${ai.id} off`,
      `PUT ${article.id} ${ai.id} on`,
    ]);
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
  });

  test("間にほかの組の操作があれば、まとめずに順に送る", async () => {
    const { server, core, article, ai, gpu } = await taggedArticle();
    await core.setArticleTag(article.id, gpu.id, "on");
    await core.setArticleTag(article.id, ai.id, "off");
    await core.setArticleTag(article.id, gpu.id, "off");
    expect(await core.countPending()).toBe(3);
    expect(await tagNames(core, article.id)).toEqual([]);
    await core.sync();
    expect(server.articleTagRequests).toEqual([
      `PUT ${article.id} ${gpu.id} on`,
      `PUT ${article.id} ${ai.id} off`,
      `PUT ${article.id} ${gpu.id} off`,
    ]);
    expect(await tagNames(core, article.id)).toEqual([]);
  });
});

/** 押したときの手元のユーザー */
const ME = USER.id;

/** Manage semantic tags で押す操作（docs/decisions/tags.md の 4） */
function promote(label: string): TagCandidateAction {
  return { kind: "promote", key: label.toLowerCase(), label };
}

function exclude(key: string): TagCandidateAction {
  return { kind: "exclude", key, label: key };
}

/** タグにする操作が成功した結果（応答のタグの ID が付く） */
const PROMOTED = { ok: true, tagId: expect.any(String) };

/** sendo に届いた、候補への操作と同じ人かの確かめ（順のまま） */
function candidateRequests(server: FakeSendo): string[] {
  return server.requests.filter(
    (r) => r === "GET /me" || r === "POST /tags" || r === "POST /tags/rejections",
  );
}

describe("Manage semantic tags（候補とタグを作る）", () => {
  test("候補を記事の数の多い順に読み、除外したものは読み直しても出ない", async () => {
    const { server, core } = await subscribed();
    server.tagCandidates = [
      { key: "rust", label: "Rust", count: 3 },
      { key: "ai", label: "AI", count: 12 },
      { key: "share", label: "Share", count: 40 },
    ];
    expect(await core.listTagCandidates()).toEqual([
      { key: "share", label: "Share", count: 40 },
      { key: "ai", label: "AI", count: 12 },
      { key: "rust", label: "Rust", count: 3 },
    ]);
    expect(await core.applyTagCandidates(ME, [exclude("share")])).toEqual([{ ok: true }]);
    expect((await core.listTagCandidates()).map((c) => c.key)).toEqual(["ai", "rust"]);
    // 却下済みをもう一度除外しても成功する（送り直しても壊れない）
    expect(await core.applyTagCandidates(ME, [exclude("share")])).toEqual([{ ok: true }]);
    expect(await core.countPending()).toBe(0);
  });

  test("候補からタグを作ると候補から外れ、作ったタグと付いた記事のタグは同期で届く", async () => {
    const { server, core, feed } = await subscribed();
    const article = server.deliver(feed.id);
    await core.sync();
    server.tagCandidates = [{ key: "ai", label: "AI", count: 12 }];
    const changes: Table[][] = [];
    core.onChange((tables) => changes.push([...tables]));

    const [result] = await core.applyTagCandidates(ME, [promote("AI")]);
    expect(await core.listTagCandidates()).toEqual([]);
    // 手元には書かず、作ったタグも、自動で付いた記事のタグも、同期で手元に入る
    expect(await core.listTags()).toEqual([]);
    const tag = [...server.tags.values()].find((t) => t.name === "AI");
    if (tag === undefined) throw new Error("タグができていない");
    // 結果には、作ったタグの ID を付ける
    expect(result).toEqual({ ok: true, tagId: tag.id });
    server.setArticleTag(article.id, tag.id, { kind: "auto", on: true });
    await core.sync();
    expect((await core.listTags()).map((t) => t.name)).toEqual(["AI"]);
    expect(changes).toContainEqual(["tags"]);
    expect(await tagNames(core, article.id)).toEqual(["AI"]);
  });

  test("まとめて渡した分を順に送り、1 件ごとに送る前に同じ人かを確かめる", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    const results = await core.applyTagCandidates(ME, [
      exclude("share"),
      promote("AI"),
      exclude("click"),
    ]);
    expect(results).toEqual([{ ok: true }, PROMOTED, { ok: true }]);
    expect(candidateRequests(server)).toEqual([
      "GET /me",
      "POST /tags/rejections",
      "GET /me",
      "POST /tags",
      "GET /me",
      "POST /tags/rejections",
    ]);
    expect([...server.tagRejections]).toEqual(["share", "click"]);
    expect([...server.tags.values()].map((t) => t.name)).toEqual(["AI"]);
  });

  test("空で渡せば何も送らない", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    expect(await core.applyTagCandidates(ME, [])).toEqual([]);
    expect(candidateRequests(server)).toEqual([]);
  });

  test("同じ名前のタグがもうあれば成功し、手元のタグは増えない", async () => {
    const { server, core } = await subscribed();
    const ai = server.addTag("AI");
    await core.sync();
    // 結果には、同じ名前の既存のタグの ID を付ける
    expect(await core.applyTagCandidates(ME, [promote("ai")])).toEqual([
      { ok: true, tagId: ai.id },
    ]);
    await core.sync();
    expect(await core.listTags()).toHaveLength(1);
  });

  test("上限で断られた候補は conflict で返し、残りは止めずに送る", async () => {
    const { server, core } = await subscribed();
    server.maxTags = 1;
    server.maxTagRejections = 1;
    server.addTag("AI");
    await core.sync();
    const results = await core.applyTagCandidates(ME, [
      promote("Rust"),
      exclude("share"),
      exclude("click"),
    ]);
    expect(results).toEqual([
      expect.objectContaining({ ok: false, kind: "conflict", code: "tag_limit_reached" }),
      { ok: true },
      expect.objectContaining({
        ok: false,
        kind: "conflict",
        code: "tag_rejection_limit_reached",
      }),
    ]);
    expect([...server.tagRejections]).toEqual(["share"]);
    await core.sync();
    expect((await core.listTags()).map((t) => t.name)).toEqual(["AI"]);
  });

  test("届かなければ、その候補は network で返し、次の候補は送る", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    // 1 件目は確かめが届かず、2 件目は送るのが届かず、3 件目は送れる
    server.failNext("network", null, "network", null, null);
    const results = await core.applyTagCandidates(ME, [
      promote("AI"),
      exclude("share"),
      exclude("click"),
    ]);
    expect(results).toEqual([
      expect.objectContaining({ ok: false, kind: "network" }),
      expect.objectContaining({ ok: false, kind: "network" }),
      { ok: true },
    ]);
    // 確かめが届かなかった候補は送らない
    expect(candidateRequests(server)).toEqual([
      "GET /me",
      "GET /me",
      "POST /tags/rejections",
      "GET /me",
      "POST /tags/rejections",
    ]);
    expect([...server.tagRejections]).toEqual(["click"]);
    expect([...server.tags.values()]).toEqual([]);
  });

  test("タグを作った応答を失っても、やり直せば同じタグになり、タグは 1 つだけ", async () => {
    const server = new FakeSendo();
    server.subscribe({ url: "https://blog.example/feed.xml" });
    let lose = 1;
    const db = await openMemoryDb();
    const core = await ReaderCore.open({
      db,
      baseUrl: "https://sendo.test/api/v1",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const response = await server.fetch(request);
        if (
          request.method === "POST" &&
          new URL(request.url).pathname.endsWith("/tags") &&
          lose > 0
        ) {
          lose -= 1;
          throw new TypeError("fetch failed");
        }
        return response;
      },
    });
    server.signInAs();
    await core.restoreSession();
    expect(await core.applyTagCandidates(ME, [promote("AI")])).toEqual([
      expect.objectContaining({ ok: false, kind: "network" }),
    ]);
    expect(await core.applyTagCandidates(ME, [promote("AI")])).toEqual([PROMOTED]);
    expect([...server.tags.values()].map((t) => t.name)).toEqual(["AI"]);
    await core.sync();
    expect((await core.listTags()).map((t) => t.name)).toEqual(["AI"]);
  });

  test("セッションが切れたら（401）、残りは送らずに unauthorized で返し、手元は残す", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    server.failNext(null, 401);
    const results = await core.applyTagCandidates(ME, [exclude("share"), promote("AI")]);
    expect(results).toEqual([
      expect.objectContaining({ ok: false, kind: "unauthorized" }),
      expect.objectContaining({ ok: false, kind: "unauthorized" }),
    ]);
    expect(candidateRequests(server)).toEqual(["GET /me", "POST /tags/rejections"]);
    expect([...server.tags.values()]).toEqual([]);
    expect(core.currentUser()).not.toBeNull();
  });

  test("確かめが 401 でも、残りは送らずに unauthorized で返す", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    server.failNext(401);
    const results = await core.applyTagCandidates(ME, [exclude("share"), promote("AI")]);
    expect(results).toEqual([
      expect.objectContaining({ ok: false, kind: "unauthorized" }),
      expect.objectContaining({ ok: false, kind: "unauthorized" }),
    ]);
    expect(results[0]).not.toHaveProperty("code", ACCOUNT_CHANGED);
    expect(candidateRequests(server)).toEqual(["GET /me"]);
    expect([...server.tagRejections]).toEqual([]);
  });

  test("押したときのユーザーが手元のユーザーと違えば（もう替わっていた）、どれも送らない", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    const results = await core.applyTagCandidates("user-before", [exclude("share")]);
    expect(results).toEqual([
      expect.objectContaining({ ok: false, kind: "unauthorized", code: ACCOUNT_CHANGED }),
    ]);
    expect(candidateRequests(server)).toEqual([]);
  });

  test("別のユーザーに替わっていたら、どれも送らない", async () => {
    const { server, core } = await subscribed();
    server.signInAs(USER_B);
    const results = await core.applyTagCandidates(ME, [exclude("ai"), promote("AI")]);
    expect(results).toEqual([
      expect.objectContaining({ ok: false, kind: "unauthorized" }),
      expect.objectContaining({ ok: false, kind: "unauthorized" }),
    ]);
    expect([...server.tagRejections]).toEqual([]);
    expect([...server.tags.values()]).toEqual([]);
  });

  test("送っている途中で別のタブが別のユーザーでログインしたら、次の確かめで止め、残りは送らない", async () => {
    const { server, core } = await subscribed();
    server.onRequest = async (path) => {
      if (path === "POST /tags/rejections") server.signInAs(USER_B);
    };
    const results = await core.applyTagCandidates(ME, [
      exclude("share"),
      promote("AI"),
      exclude("click"),
    ]);
    server.onRequest = null;
    expect(results).toEqual([
      { ok: true },
      expect.objectContaining({ ok: false, kind: "unauthorized", code: ACCOUNT_CHANGED }),
      expect.objectContaining({ ok: false, kind: "unauthorized", code: ACCOUNT_CHANGED }),
    ]);
    // 新しいユーザーには、何も書かない
    expect([...server.tags.values()]).toEqual([]);
    expect([...server.tagRejections]).toEqual(["share"]);
  });

  test("送っている途中でログアウトしたら、残りは送らない", async () => {
    const { server, core } = await subscribed();
    let signingOut: Promise<void> | null = null;
    server.onRequest = async (path) => {
      if (path === "POST /tags/rejections" && signingOut === null) signingOut = core.signOut();
    };
    const results = await core.applyTagCandidates(ME, [exclude("share"), promote("AI")]);
    server.onRequest = null;
    await signingOut;
    expect(results[1]).toEqual(
      expect.objectContaining({ ok: false, kind: "unauthorized", code: ACCOUNT_CHANGED }),
    );
    expect([...server.tags.values()]).toEqual([]);
  });

  test("候補の応答の形が違えば server として失敗する", async () => {
    const { server, core } = await subscribed();
    server.tagCandidates = [{ key: "ai", label: "AI", count: 1 }];
    breakResponseBody(server, "GET /tags/candidates", (body) => ({
      ...body,
      items: [{ key: "ai", label: "AI", count: "many" }],
    }));
    await expect(core.listTagCandidates()).rejects.toMatchObject({ kind: "server" });
  });

  test("sendo に届かなければ、候補の一覧は network で失敗する", async () => {
    const { server, core } = await subscribed();
    server.failNext("network");
    await expect(core.listTagCandidates()).rejects.toMatchObject({ kind: "network" });
  });
});

describe("Manage semantic tags（名前と説明を打ってタグを作る）", () => {
  test("名前と説明を送り、新しく作ったら created、作ったタグは同期で説明と一緒に届く", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    const result = await core.createNamedTag(ME, "  Go ", " プログラミング言語の Go ");
    expect(result).toEqual({
      created: true,
      tag: expect.objectContaining({ name: "Go", description: "プログラミング言語の Go" }),
    });
    // 送る前に同じ人かを確かめ、前後の空白を除いた値を送る
    expect(candidateRequests(server)).toEqual(["GET /me", "POST /tags"]);
    expect(server.tagCreateBodies).toEqual([
      { name: "Go", description: "プログラミング言語の Go" },
    ]);
    // 手元には書かず、操作キューにも積まない
    expect(await core.listTags()).toEqual([]);
    expect(await core.countPending()).toBe(0);
    await core.sync();
    expect(await core.listTags()).toEqual([
      expect.objectContaining({
        id: result.tag.id,
        name: "Go",
        description: "プログラミング言語の Go",
      }),
    ]);
  });

  test("説明が空なら、説明を送らずに作る", async () => {
    const { server, core } = await subscribed();
    await core.createNamedTag(ME, "Go", "  ");
    expect(server.tagCreateBodies).toEqual([{ name: "Go" }]);
    await core.sync();
    expect(await core.listTags()).toEqual([
      expect.objectContaining({ name: "Go", description: "" }),
    ]);
  });

  test("境界のちょうど：64 コードポイントの名前と 140 コードポイントの説明は作れる", async () => {
    const { server, core } = await subscribed();
    const name = "a".repeat(64);
    const description = "説".repeat(140);
    expect(await core.createNamedTag(ME, name, description)).toMatchObject({ created: true });
    expect(server.tagCreateBodies).toEqual([{ name, description }]);
  });

  test("決まりに外れる名前と説明は、送らずに invalid で断る", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    for (const [name, description] of [
      ["   ", ""],
      ["a".repeat(65), ""],
      ["Go", "説".repeat(141)],
      ["G\u0007o", ""],
    ] as const) {
      await expect(core.createNamedTag(ME, name, description)).rejects.toMatchObject({
        kind: "invalid",
      });
    }
    expect(candidateRequests(server)).toEqual([]);
  });

  test("同じ照合用の名前のタグがあれば、増やさずにそのタグを created: false で返し、説明は変えない", async () => {
    const { server, core } = await subscribed();
    const go = server.addTag("go");
    await core.sync();
    const result = await core.createNamedTag(ME, "GO", "プログラミング言語の Go");
    expect(result).toEqual({
      created: false,
      tag: expect.objectContaining({ id: go.id, name: "go" }),
    });
    await core.sync();
    expect(await core.listTags()).toEqual([
      expect.objectContaining({ name: "go", description: "" }),
    ]);
  });

  test("有効なタグが 100 個あれば、tag_limit_reached で断られる", async () => {
    const { server, core } = await subscribed();
    for (let i = 0; i < 100; i += 1) server.addTag(`tag ${i}`);
    await expect(core.createNamedTag(ME, "Go", "")).rejects.toMatchObject({
      kind: "conflict",
      code: "tag_limit_reached",
    });
    expect([...server.tags.values()]).toHaveLength(100);
  });

  test("届かなければ network で失敗し、操作キューに積まず、つながっても勝手には作らない", async () => {
    const { server, core } = await subscribed();
    // 確かめが届かない ／ 送るのが届かない
    server.failNext("network");
    await expect(core.createNamedTag(ME, "Go", "")).rejects.toMatchObject({ kind: "network" });
    server.failNext(null, "network");
    await expect(core.createNamedTag(ME, "Go", "")).rejects.toMatchObject({ kind: "network" });
    expect(await core.countPending()).toBe(0);
    await core.sync();
    expect([...server.tags.values()]).toEqual([]);
    expect(await core.listTags()).toEqual([]);
  });

  test("セッションが切れたら（401）unauthorized で失敗し、手元は残す", async () => {
    const { server, core } = await subscribed();
    server.failNext(401);
    const confirming = core.createNamedTag(ME, "Go", "");
    await expect(confirming).rejects.toMatchObject({ kind: "unauthorized" });
    await expect(confirming).rejects.not.toHaveProperty("code", ACCOUNT_CHANGED);
    server.failNext(null, 401);
    await expect(core.createNamedTag(ME, "Go", "")).rejects.toMatchObject({ kind: "unauthorized" });
    expect([...server.tags.values()]).toEqual([]);
    expect(core.currentUser()).not.toBeNull();
  });

  test("押したときのユーザーが手元のユーザーと違えば、送らずに account_changed で断る", async () => {
    const { server, core } = await subscribed();
    server.requests.length = 0;
    await expect(core.createNamedTag("user-before", "Go", "")).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    expect(candidateRequests(server)).toEqual([]);
  });

  test("sendo のセッションが別のユーザーなら、送らずに手元をそのユーザーに替える", async () => {
    const { server, core } = await subscribed();
    server.signInAs(USER_B);
    await expect(core.createNamedTag(ME, "Go", "")).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    expect([...server.tags.values()]).toEqual([]);
    expect(core.currentUser()?.id).toBe(USER_B.id);
  });

  test("送っている途中でログアウトしたら、作れても結果を返さない", async () => {
    const { server, core } = await subscribed();
    let signingOut: Promise<void> | null = null;
    server.onRequest = async (path) => {
      if (path === "POST /tags" && signingOut === null) signingOut = core.signOut();
    };
    await expect(core.createNamedTag(ME, "Go", "")).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    server.onRequest = null;
    await signingOut;
    expect(core.currentUser()).toBeNull();
  });

  test("候補の並びを送っている間に名前から作っても、どちらも作られる", async () => {
    const { server, core } = await subscribed();
    let created: Promise<unknown> | null = null;
    server.onRequest = async (path) => {
      if (path === "POST /tags" && created === null) created = core.createNamedTag(ME, "Go", "");
    };
    const results = await core.applyTagCandidates(ME, [promote("AI"), promote("Rust")]);
    server.onRequest = null;
    await created;
    expect(results).toEqual([PROMOTED, PROMOTED]);
    expect([...server.tags.values()].map((t) => t.name).sort()).toEqual(["AI", "Go", "Rust"]);
  });

  test("作ったら、同じ名前の候補は読み直した一覧から外れる", async () => {
    const { server, core } = await subscribed();
    server.tagCandidates = [
      { key: "kubernetes", label: "Kubernetes", count: 5 },
      { key: "ai", label: "AI", count: 3 },
    ];
    await core.createNamedTag(ME, "Kubernetes", "");
    expect((await core.listTagCandidates()).map((c) => c.key)).toEqual(["ai"]);
  });
});

describe("Manage semantic tags（タグを消して候補に戻す）", () => {
  /** sendo に届いた、同じ人かの確かめとタグを消す頼み（順のまま） */
  function returnRequests(server: FakeSendo): string[] {
    return server.requests.filter((r) => r === "GET /me" || r.startsWith("DELETE /tags/"));
  }

  /** 候補の Kubernetes を Add as tag でタグにし、手で付けた記事と一緒に同期し終えた端末 */
  async function promoted() {
    const context = await subscribed();
    const { server, core, feed } = context;
    const article = server.deliver(feed.id);
    server.tagCandidates = [{ key: "kubernetes", label: "Kubernetes", count: 8 }];
    const [result] = await core.applyTagCandidates(ME, [promote("Kubernetes")]);
    if (result?.ok !== true || result.tagId === undefined) throw new Error("タグにできていない");
    const tagId = result.tagId;
    server.setArticleTag(article.id, tagId, { kind: "manual", on: true });
    await core.sync();
    expect(await tagNames(core, article.id)).toEqual(["Kubernetes"]);
    expect(await core.listTagCandidates()).toEqual([]);
    return { ...context, article, tagId };
  }

  test("送る前に同じ人かを確かめて DELETE /tags/{id} を送り、同期でタグと記事のタグが手元から消え、候補にまた出る", async () => {
    const { server, core, db, article, tagId } = await promoted();
    server.requests.length = 0;
    await core.returnTagToCandidates(ME, tagId);
    expect(returnRequests(server)).toEqual(["GET /me", `DELETE /tags/${tagId}`]);
    // 手元には書かず、操作キューにも積まない。同期で消える
    expect((await core.listTags()).map((t) => t.id)).toEqual([tagId]);
    expect(await core.countPending()).toBe(0);
    await core.sync();
    expect(await core.listTags()).toEqual([]);
    expect(await tagNames(core, article.id)).toEqual([]);
    expect(await localArticleTagRows(db, article.id)).toBe(0);
    expect((await core.listTagCandidates()).map((c) => c.label)).toEqual(["Kubernetes"]);
  });

  test("また出た候補をタグにすると新しいタグになり、前のタグで手で付けた記録は戻らない", async () => {
    const { core, article, tagId } = await promoted();
    await core.returnTagToCandidates(ME, tagId);
    await core.sync();
    const [again] = await core.applyTagCandidates(ME, [promote("Kubernetes")]);
    expect(again).toEqual({ ok: true, tagId: expect.any(String) });
    expect(again?.ok === true && again.tagId).not.toBe(tagId);
    await core.sync();
    expect((await core.listTags()).map((t) => t.name)).toEqual(["Kubernetes"]);
    expect(await tagNames(core, article.id)).toEqual([]);
  });

  test("名前を打って作ったタグ（候補にない語）を戻すと、タグは消え、候補には出ない", async () => {
    const { server, core } = await subscribed();
    const { tag } = await core.createNamedTag(ME, "Go", "");
    await core.sync();
    await core.returnTagToCandidates(ME, tag.id);
    await core.sync();
    expect(await core.listTags()).toEqual([]);
    expect(await core.listTagCandidates()).toEqual([]);
    expect(server.tags.get(tag.id)?.deleted).toBe(true);
  });

  test("ほかの端末ですでに消したタグ（204）も、本人のタグがもうないとき（404）も、戻したものとして終わる", async () => {
    const { server, core, tagId } = await promoted();
    server.deleteTag(tagId);
    await expect(core.returnTagToCandidates(ME, tagId)).resolves.toBeUndefined();
    server.tags.delete(tagId);
    await expect(core.returnTagToCandidates(ME, tagId)).resolves.toBeUndefined();
    expect(server.requests.filter((r) => r.startsWith("DELETE /tags/"))).toHaveLength(2);
  });

  test("届かなければ network で失敗し、タグは残り、操作キューに積まず、つながっても勝手には消さない", async () => {
    const { server, core, tagId } = await promoted();
    // 確かめが届かない ／ 送るのが届かない
    server.failNext("network");
    await expect(core.returnTagToCandidates(ME, tagId)).rejects.toMatchObject({ kind: "network" });
    server.failNext(null, "network");
    await expect(core.returnTagToCandidates(ME, tagId)).rejects.toMatchObject({ kind: "network" });
    expect(await core.countPending()).toBe(0);
    await core.sync();
    expect(server.tags.get(tagId)?.deleted).toBe(false);
    expect((await core.listTags()).map((t) => t.id)).toEqual([tagId]);
  });

  test("sendo の不具合（5xx）なら server で失敗し、タグは残る", async () => {
    const { server, core, tagId } = await promoted();
    server.failNext(null, 503);
    await expect(core.returnTagToCandidates(ME, tagId)).rejects.toMatchObject({ kind: "server" });
    expect(server.tags.get(tagId)?.deleted).toBe(false);
  });

  test("セッションが切れたら（401）unauthorized で失敗し、タグも手元も残す", async () => {
    const { server, core, tagId } = await promoted();
    server.failNext(401);
    const confirming = core.returnTagToCandidates(ME, tagId);
    await expect(confirming).rejects.toMatchObject({ kind: "unauthorized" });
    await expect(confirming).rejects.not.toHaveProperty("code", ACCOUNT_CHANGED);
    server.failNext(null, 401);
    await expect(core.returnTagToCandidates(ME, tagId)).rejects.toMatchObject({
      kind: "unauthorized",
    });
    expect(server.tags.get(tagId)?.deleted).toBe(false);
    expect(core.currentUser()).not.toBeNull();
  });

  test("押したときのユーザーが手元のユーザーと違えば、送らずに account_changed で断る", async () => {
    const { server, core, tagId } = await promoted();
    server.requests.length = 0;
    await expect(core.returnTagToCandidates("user-before", tagId)).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    expect(returnRequests(server)).toEqual([]);
  });

  test("sendo のセッションが別のユーザーなら、送らずに手元をそのユーザーに替える", async () => {
    const { server, core, tagId } = await promoted();
    server.signInAs(USER_B);
    server.requests.length = 0;
    await expect(core.returnTagToCandidates(ME, tagId)).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    expect(returnRequests(server)).toEqual(["GET /me"]);
    expect(server.tags.get(tagId)?.deleted).toBe(false);
    expect(core.currentUser()?.id).toBe(USER_B.id);
  });

  test("確かめている間にログアウトしたら、送らない（次のユーザーのタグを消さない）", async () => {
    const { server, core, tagId } = await promoted();
    let signingOut: Promise<void> | null = null;
    server.onRequest = async (path) => {
      if (path === "GET /me" && signingOut === null) signingOut = core.signOut();
    };
    server.requests.length = 0;
    await expect(core.returnTagToCandidates(ME, tagId)).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    server.onRequest = null;
    await signingOut;
    expect(server.requests.filter((r) => r.startsWith("DELETE /tags/"))).toEqual([]);
    expect(server.tags.get(tagId)?.deleted).toBe(false);
  });

  test("送っている途中でログアウトしたら、戻せても結果を返さない", async () => {
    const { server, core, tagId } = await promoted();
    let signingOut: Promise<void> | null = null;
    server.onRequest = async (path) => {
      if (path.startsWith("DELETE /tags/") && signingOut === null) signingOut = core.signOut();
    };
    await expect(core.returnTagToCandidates(ME, tagId)).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    server.onRequest = null;
    await signingOut;
    expect(core.currentUser()).toBeNull();
  });
});

describe("Manage semantic tags の操作と、積んである操作", () => {
  test("送れずに残っている操作があっても、除外とタグ作りは待たずに送る", async () => {
    const { server, core, feed } = await subscribed();
    const article = server.deliver(feed.id);
    await core.sync();
    // 既読の操作が、sendo の不具合で送れずに残っている
    await core.setRead(article.id, true);
    server.failNext(null, 503);
    await expect(core.sync()).rejects.toMatchObject({ kind: "server" });
    expect(await core.countPending()).toBe(1);

    expect(await core.applyTagCandidates(ME, [exclude("share"), promote("AI")])).toEqual([
      { ok: true },
      PROMOTED,
    ]);
    expect(server.requests.filter((r) => r.startsWith("PATCH /articles"))).toHaveLength(1);
    expect([...server.tagRejections]).toEqual(["share"]);
    expect([...server.tags.values()].map((t) => t.name)).toEqual(["AI"]);
    expect(await core.countPending()).toBe(1);
  });
});

describe("タグの箱の数と、タグで絞った一覧", () => {
  /** 2 つのワークスペースに購読があり、タグが付いた記事を同期し終えた端末 */
  async function scoped() {
    const context = await setup();
    const { server, core } = context;
    const work = server.createWorkspace("Work");
    const home = server.createWorkspace("Home");
    const workFeed = server.subscribe({ url: "https://work.example/feed", workspaceId: work.id });
    const homeFeed = server.subscribe({ url: "https://home.example/feed", workspaceId: home.id });
    const ai = server.addTag("AI");
    server.advance(1);
    const anime = server.addTag("アニメ");
    const a1 = server.deliver(workFeed.id, { title: "a1", publishedAt: 3 });
    const a2 = server.deliver(workFeed.id, { title: "a2", publishedAt: 2 });
    const a3 = server.deliver(homeFeed.id, { title: "a3", publishedAt: 1 });
    server.setArticleTag(a1.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(a2.id, ai.id, { kind: "manual", on: true });
    server.setArticleTag(a3.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(a3.id, anime.id, { kind: "auto", on: true });
    // 手で外したものは数えない
    server.setArticleTag(a1.id, anime.id, { kind: "manual", on: false });
    server.setArticleState(a2.id, { read: true });
    await core.sync();
    return { ...context, work, home, ai, anime, a1, a2, a3 };
  }

  const ids = (articles: { id: string }[]) => articles.map((article) => article.id);

  test("タグごとに、付いて見える記事の数とそのうちの未読の数を、今の範囲で数える", async () => {
    const { core, work, home, ai, anime } = await scoped();
    const all = await core.countTags();
    expect(Object.fromEntries(all)).toEqual({
      [ai.id]: { unread: 2, total: 3 },
      [anime.id]: { unread: 1, total: 1 },
    });
    const inWork = await core.countTags([work.id]);
    expect(Object.fromEntries(inWork)).toEqual({ [ai.id]: { unread: 1, total: 2 } });
    const inHome = await core.countTags([home.id]);
    expect(Object.fromEntries(inHome)).toEqual({
      [ai.id]: { unread: 1, total: 1 },
      [anime.id]: { unread: 1, total: 1 },
    });
    expect((await core.countTags([])).size).toBe(0);
  });

  test("タグで絞った一覧は、付いて見える記事だけを、今の範囲で、未読だけにも絞れる", async () => {
    const { core, work, ai, anime, a1, a2, a3 } = await scoped();
    expect(ids(await core.listArticles({ tagId: ai.id }))).toEqual([a1.id, a2.id, a3.id]);
    expect(ids(await core.listArticles({ tagId: ai.id, workspaceIds: [work.id] }))).toEqual([
      a1.id,
      a2.id,
    ]);
    expect(ids(await core.listArticles({ tagId: ai.id, state: "unread" }))).toEqual([a1.id, a3.id]);
    expect(ids(await core.listArticles({ tagId: anime.id }))).toEqual([a3.id]);
    expect(await core.listArticles({ tagId: "tag-unknown" })).toEqual([]);
  });

  test("既読にする、手で付け外しする（まだ送っていない操作も）と、数と一覧がすぐ変わる", async () => {
    const { core, ai, anime, a1, a2, a3 } = await scoped();
    await core.setRead(a1.id, true);
    expect((await core.countTags()).get(ai.id)).toEqual({ unread: 1, total: 3 });

    await core.setArticleTag(a3.id, ai.id, "off");
    await core.setArticleTag(a1.id, anime.id, "on");
    expect(await core.countPending()).toBeGreaterThan(0);
    expect((await core.countTags()).get(ai.id)).toEqual({ unread: 0, total: 2 });
    expect((await core.countTags()).get(anime.id)).toEqual({ unread: 1, total: 2 });
    expect(ids(await core.listArticles({ tagId: ai.id }))).toEqual([a1.id, a2.id]);
    expect(ids(await core.listArticles({ tagId: anime.id }))).toEqual([a1.id, a3.id]);

    // 自動に戻すと、判定し直すまでは付いていないものとして見える
    await core.setArticleTag(a2.id, ai.id, "auto");
    expect(ids(await core.listArticles({ tagId: ai.id }))).toEqual([a1.id]);

    // 送っても、同期のあとも同じ
    await core.sync();
    expect(ids(await core.listArticles({ tagId: ai.id }))).toEqual([a1.id]);
    expect((await core.countTags()).get(anime.id)).toEqual({ unread: 1, total: 2 });
  });

  test("同期でタグが付く・外れる・消えると、数と一覧が変わる", async () => {
    const { server, core, ai, anime, a1, a2, a3 } = await scoped();
    server.removeArticleTag(a1.id, ai.id);
    server.setArticleTag(a2.id, anime.id, { kind: "auto", on: true });
    await core.sync();
    expect(ids(await core.listArticles({ tagId: ai.id }))).toEqual([a2.id, a3.id]);
    expect((await core.countTags()).get(anime.id)).toEqual({ unread: 1, total: 2 });
    server.deleteTag(anime.id);
    await core.sync();
    expect((await core.countTags()).has(anime.id)).toBe(false);
    expect(await core.listArticles({ tagId: anime.id })).toEqual([]);
  });
});
