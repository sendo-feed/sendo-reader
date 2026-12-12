import { expect, test } from "vitest";
import type { FakeTranslation } from "./fake-sendo";
import { forgetCursorPositions, setup } from "./helpers";

/*
 * 手元の DB に残った、前の版の sendo から受けた行（docs/decisions/container.md の 10）。手元の DB の
 * スキーマは足すだけなので、足す前に受けた行は、足した列が null のまま残る。今の sendo と同期しても、
 * それらの行は今と同じに読め、新しく受けた行で上書きされる
 */

const refused: NonNullable<FakeTranslation> = {
  language: "en",
  status: "untranslated",
  title: null,
  summary: null,
  translatedAt: null,
  retranslated: false,
  failure: { kind: "refused", category: "cyber", stage: "batch" },
  model: null,
  effort: null,
};
const translated: NonNullable<FakeTranslation> = {
  language: "en",
  status: "translated",
  title: "訳したタイトル",
  summary: null,
  translatedAt: "2026-11-22T05:00:00.000Z",
  retranslated: false,
  failure: null,
  model: "claude-sonnet-5-5",
  effort: "medium",
};

/**
 * 前の版の sendo から受けた行が残った端末。同期し終えたあとで、前の版の sendo が返さなかった項目の列を
 * null にする（本番の操作では作れないので、直接書き換える）
 */
async function remainingRows() {
  const context = await setup();
  const { server, core, db } = context;
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const refusedArticle = server.deliver(feed.id, { title: "Refused", translation: refused });
  const translatedArticle = server.deliver(feed.id, { title: "Done", translation: translated });
  const bell = server.addBell({ feedId: feed.id });
  await core.sync();
  // 訳せなかった理由、モデル、思考量を返す前の sendo
  await db.run(
    `update articles set translation_failure_kind = null, translation_failure_category = null,
       translation_failure_stage = null, translation_model = null, translation_effort = null`,
  );
  return { ...context, feed, refusedArticle, translatedArticle, bell };
}

test("同期しても、前の版の sendo から受けた行は今と同じに読める", async () => {
  const { core, feed, refusedArticle, translatedArticle, bell } = await remainingRows();
  const read = async () => ({
    refused: (await core.getArticle(refusedArticle.id))?.translation,
    translated: (await core.getArticle(translatedArticle.id))?.translation,
    feed: (await core.listFeeds()).find((row) => row.id === feed.id),
    bells: await core.listBells(),
  });
  const before = await read();
  expect(before.refused).toMatchObject({ status: "untranslated", failure: null, model: null });
  expect(before.translated).toMatchObject({
    status: "translated",
    title: "訳したタイトル",
    model: null,
    effort: null,
  });
  expect(before.bells).toMatchObject([{ id: bell.id, feedId: feed.id }]);

  // 今の sendo との同期で、残った行が変わらないうちは、読み方も変わらない
  const result = await core.sync();
  expect(result.pull.reset).toBe(false);
  expect(await read()).toEqual(before);
});

test("残った行は、今の sendo から新しく受けた行で上書きされる", async () => {
  const { server, core, feed, refusedArticle, translatedArticle, bell } = await remainingRows();
  server.setTranslation(refusedArticle.id, refused);
  server.setTranslation(translatedArticle.id, translated);
  server.renameFeed(feed.id, "新しい名前");
  server.addBell({ id: bell.id, feedId: feed.id });
  await core.sync();

  expect((await core.getArticle(refusedArticle.id))?.translation).toMatchObject({
    failure: { kind: "refused", category: "cyber", stage: "batch" },
  });
  expect((await core.getArticle(translatedArticle.id))?.translation).toMatchObject({
    model: "claude-sonnet-5-5",
    effort: "medium",
  });
  expect((await core.listFeeds()).find((row) => row.id === feed.id)).toMatchObject({
    displayName: "新しい名前",
  });
  expect(await core.listBells()).toMatchObject([{ id: bell.id, feedId: feed.id }]);
});

test("所属のない購読の行が残った端末（カーソルにワークスペースの位置がない）は、カーソルを断られて最初から同期し直し、所属が埋まる", async () => {
  const { server, core, db, feed } = await setup().then(async (context) => {
    const feed = context.server.subscribe({ url: "https://blog.example/feed.xml" });
    await context.core.sync();
    return { ...context, feed };
  });
  // ワークスペースに対応する前の sendo から受けた購読の行と、その頃のカーソル（本番の操作では作れないので、
  // 直接書き換える）
  await db.run(
    "update feeds set workspace_id = null, synced_workspace_id = null, subscription_id = null",
  );
  await forgetCursorPositions(db, ["workspaces"]);
  expect((await core.listFeeds()).find((row) => row.id === feed.id)).not.toHaveProperty(
    "subscriptionId",
  );

  server.requests.length = 0;
  const result = await core.sync();
  // 位置を持たないカーソルは断られる（sendo の sync.md の 2）
  expect(result.pull.reset).toBe(true);
  expect(server.requests.filter((r) => r.startsWith("GET /sync"))).toEqual([
    expect.stringMatching(/^GET \/sync\?cursor=/),
    "GET /sync",
  ]);
  expect((await core.listFeeds()).find((row) => row.id === feed.id)).toMatchObject({
    workspaceId: null,
    subscriptionId: feed.subscriptionId,
  });
});
