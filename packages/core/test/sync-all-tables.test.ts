import { expect, test } from "vitest";
import { ReaderCore } from "../src";
import spec from "../src/api/openapi.json";
import { setSetting } from "../src/db/settings";
import type { FakeSendo } from "./fake-sendo";
import { forgetCursorPositions, openMemoryDb, setup } from "./helpers";

// 同期では、送る表を選ぶ旗を送らず、sendo はいつもすべての表を送る（sendo の docs/decisions/sync.md の 2）。
// 同期する表の位置を持たないカーソルは invalid_cursor で断られ、最初から同期し直す（docs/decisions/tags.md の 2）。
// 画面と同じく、ReaderCore の窓口から呼ぶ

const FLAGS = ["includeSaved", "includeWorkspaces", "includeBells", "includeTags"];

/** 状態を作った偽の sendo に、手元の DB が空の端末でログインする */
async function freshDevice(server: FakeSendo) {
  const db = await openMemoryDb();
  const core = await ReaderCore.open({
    db,
    baseUrl: "https://sendo.test/api/v1",
    fetch: server.fetch,
    now: () => server.now,
  });
  await core.restoreSession();
  return { core, db };
}

test("同期のリクエストに送る表を選ぶ旗を付けず、版のヘッダーは写した OpenAPI の info.version", async () => {
  const { server, core } = await setup();
  server.pageSize = 1;
  const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
  server.deliver(feed.id);
  // カーソルなしの最初の同期と、カーソル付きの続きのページ
  await core.sync();
  server.deliver(feed.id);
  await core.sync();

  const syncs = server.requests
    .map((request, i) => ({
      request,
      version: server.apiVersionHeaders.at(i - server.requests.length),
    }))
    .filter(({ request }) => request.startsWith("GET /sync"));
  expect(syncs.length).toBeGreaterThan(2);
  expect(syncs.some(({ request }) => request.includes("cursor="))).toBe(true);
  for (const { request, version } of syncs) {
    const query = new URLSearchParams(request.split("?")[1] ?? "");
    for (const flag of FLAGS) expect(query.has(flag)).toBe(false);
    expect([...query.keys()].filter((key) => key !== "cursor")).toEqual([]);
    expect(version).toBe(spec.info.version);
  }
});

test("手元の DB が空の端末で最初から同期すると、ワークスペース、あとで読むページ、ベル、タグ、記事のタグが入る", async () => {
  const { server, core } = await setup();
  const reading = server.createWorkspace("Reading");
  const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
  const article = server.deliver(feed.id);
  const bell = server.addBell({ feedId: feed.id });
  const ai = server.addTag("AI");
  server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
  // あとで読むページは、ほかの端末で保存したもの（本番と同じ操作で作る）
  const page = await core.savePage("https://example.com/later");
  await core.sync();

  const other = await freshDevice(server);
  const result = await other.core.sync();
  expect(result.pull.reset).toBe(false);
  expect((await other.core.listWorkspaces()).map((row) => row.id)).toContain(reading.id);
  expect(await other.core.listSavedPages()).toEqual([page]);
  expect(await other.core.listBells()).toMatchObject([{ id: bell.id, feedId: feed.id }]);
  expect(await other.core.listTags()).toMatchObject([{ id: ai.id, name: "AI" }]);
  expect(await other.core.listArticleTags(article.id)).toEqual([
    { tagId: ai.id, name: "AI", attached: true, manual: false },
  ]);
  expect((await other.core.listFeeds())[0]).toMatchObject({
    id: feed.id,
    subscriptionId: feed.subscriptionId,
  });
});

test("位置を持たない古いカーソルを断られたら、操作キューの操作を残したまま最初から同期し直し、次の同期で操作を送る", async () => {
  const { server, core, db } = await setup();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
  const article = server.deliver(feed.id);
  await core.sync();
  // タグを同期に足す前の sendo が出したカーソル（本番の操作では作れないので、直接書き換える）
  await forgetCursorPositions(db, ["tags", "articleTags"]);
  const ai = server.addTag("AI");
  server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
  server.requests.length = 0;

  // 断られる同期のリクエストを sendo が受けている間に、利用者がスターを付ける（操作キューに積む）
  let starring: Promise<void> | null = null;
  server.onRequest = async (request) => {
    if (!request.startsWith("GET /sync") || starring !== null) return;
    starring = core.setStarred(article.id, true);
    await starring;
  };
  const result = await core.sync();
  server.onRequest = null;

  expect(result.pull.reset).toBe(true);
  const syncs = server.requests.filter((request) => request.startsWith("GET /sync"));
  expect(syncs[0]).toMatch(/^GET \/sync\?cursor=/);
  expect(syncs.slice(1)).toEqual(["GET /sync"]);
  // 操作は残り、取り直した手元の上に重なって見える
  expect(await core.countPending()).toBe(1);
  expect((await core.getArticle(article.id))?.starredAt).not.toBeNull();
  expect(server.inbox.get(article.id)?.starredAt).toBeNull();
  // 取り直しで、タグと記事のタグも届く
  expect(await core.listArticleTags(article.id)).toMatchObject([{ tagId: ai.id, attached: true }]);

  // 次の同期で操作を送り、そのあとはふつうの差分の同期に戻る
  const next = await core.sync();
  expect(next.pull.reset).toBe(false);
  expect(await core.countPending()).toBe(0);
  expect(server.inbox.get(article.id)?.starredAt).not.toBeNull();
  expect((await core.getArticle(article.id))?.starredAt).not.toBeNull();
});

test("前の版が手元に置いた、古い記事の記事のタグを補う印と進み具合があっても、GET /articles?tagId を呼ばずに同期する", async () => {
  const { server, core, db } = await setup();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml" });
  const ai = server.addTag("AI");
  await core.sync();
  // 前の版の補う印と進み具合（本番の操作では作れないので、直接書き込む）
  await db.transaction(async (tx) => {
    await setSetting(tx, "tags.backfill", "pending");
    await setSetting(
      tx,
      "tags.backfillProgress",
      JSON.stringify({ tagIds: [ai.id], cursor: null }),
    );
  });
  const article = server.deliver(feed.id);
  server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });

  const result = await core.sync();
  // 裏の処理が走る機会を与えてから確かめる
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(result.pull.reset).toBe(false);
  expect(server.articleListRequests).toEqual([]);
  expect(server.requests.some((request) => request.startsWith("GET /articles?"))).toBe(false);
  expect((await core.getArticle(article.id))?.id).toBe(article.id);
  expect(await core.listArticleTags(article.id)).toMatchObject([{ tagId: ai.id, attached: true }]);
});
