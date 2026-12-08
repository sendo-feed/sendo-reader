import { describe, expect, test } from "vitest";
import { ReaderCore } from "../src";
import { COMPLETE_CURSOR_KEY } from "../src/db/synced";
import { savedPageId } from "../src/saved";
import { FakeSendo } from "./fake-sendo";
import { openMemoryDb } from "./helpers";

/**
 * 前の版の reader が手元の DB に積んだまま残した操作の行（今の形の JSON）を、新しい版が同期で
 * 同じ要求として sendo に送れるか。操作の形・送り方を変えていないことを、種類ごとに確かめる。
 * 行は本番の操作では作れない（前の版が書いたもの）ので、pending_ops に直接書く
 */

interface SentRequest {
  method: string;
  path: string;
  body: unknown;
}

const BASE = "https://sendo.test/api/v1";

/** 送った要求を記録する偽の sendo と、それにつないだ ReaderCore。購読、記事、フォルダ、ワークスペースが 1 つずつある */
async function setupWithRows() {
  const server = new FakeSendo();
  const db = await openMemoryDb();
  const sent: SentRequest[] = [];
  let recording = false;
  const core = await ReaderCore.open({
    db,
    baseUrl: BASE,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (recording && request.method !== "GET") {
        const text = await request.clone().text();
        sent.push({
          method: request.method,
          path: new URL(request.url).pathname.slice(new URL(BASE).pathname.length),
          body: text === "" ? null : JSON.parse(text),
        });
      }
      return server.fetch(request);
    },
    now: () => server.now,
  });
  server.signInAs();
  await core.restoreSession();
  const folder = server.createFolder("仕事");
  const workspace = server.createWorkspace("趣味");
  const feed = server.subscribe({ url: "https://example.com/feed.xml" });
  const article = server.deliver(feed.id, { title: "a" });
  const tag = server.addTag("Rust");
  await core.sync();
  const [cursorRow] = await db.all<{ value: string }>("select value from settings where key = ?", [
    COMPLETE_CURSOR_KEY,
  ]);
  const [feedRow] = await db.all<{ subscription_id: string }>(
    "select subscription_id from feeds where id = ?",
    [feed.id],
  );
  if (cursorRow === undefined || feedRow === undefined) throw new Error("同期が済んでいない");

  /** 前の版が積んだ行を置いて同期し、送った要求を返す */
  async function syncRow(kind: string, key: string, payload: Record<string, unknown>) {
    await db.run("insert into pending_ops (kind, key, payload, created_at) values (?, ?, ?, ?)", [
      kind,
      key,
      JSON.stringify({ kind, ...payload }),
      server.now,
    ]);
    recording = true;
    await core.sync();
    recording = false;
    return sent.splice(0);
  }

  /** 置いた行のまま同期し、送った要求を返す */
  async function syncOnly() {
    recording = true;
    try {
      await core.sync();
    } finally {
      recording = false;
    }
    return sent.splice(0);
  }

  return {
    server,
    core,
    db,
    syncRow,
    syncOnly,
    sent,
    folderId: folder.id,
    workspaceId: workspace.id,
    feedId: feed.id,
    subscriptionId: feedRow.subscription_id,
    articleId: article.id,
    tagId: tag.id,
    cursor: cursorRow.value,
  };
}

type Context = Awaited<ReturnType<typeof setupWithRows>>;

/** 前の版（または新しい版）のタブが積んだ行を、そのまま pending_ops に置く */
async function insertRow(
  context: Context,
  row: { kind: string; key: string; payload: Record<string, unknown> },
) {
  await context.db.run(
    "insert into pending_ops (kind, key, payload, created_at) values (?, ?, ?, ?)",
    [row.kind, row.key, JSON.stringify(row.payload), context.server.now],
  );
}

interface Case {
  kind: string;
  key: (c: Context) => string;
  payload: (c: Context) => Record<string, unknown>;
  expected: (c: Context) => SentRequest[];
}

const NEW_FOLDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NEW_WORKSPACE_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const BELL_ID = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
const EVENT_ID = "6fa459ea-ee8a-4ca4-894e-db77e160355e";
const SAVED_URL = "https://example.com/later";

const CASES: Case[] = [
  {
    kind: "setArticleState",
    key: (c) => c.articleId,
    payload: (c) => ({ articleId: c.articleId, read: true, starred: true, at: 1 }),
    expected: (c) => [
      { method: "PATCH", path: `/articles/${c.articleId}`, body: { read: true, starred: true } },
    ],
  },
  {
    kind: "markRead",
    key: (c) => c.feedId,
    payload: (c) => ({
      scope: { feedId: c.feedId },
      articleIds: [c.articleId],
      cursor: c.cursor,
      extraIds: [c.articleId],
      at: 1,
    }),
    expected: (c) => [
      { method: "POST", path: "/articles/mark-read", body: { feedId: c.feedId, cursor: c.cursor } },
      { method: "POST", path: "/articles/mark-read", body: { ids: [c.articleId] } },
    ],
  },
  {
    kind: "markWorkspaceRead",
    key: () => "workspaces",
    payload: (c) => ({
      subscriptionIds: [c.subscriptionId],
      articleIds: [c.articleId],
      cursor: c.cursor,
      at: 1,
    }),
    expected: (c) => [
      {
        method: "POST",
        path: "/articles/mark-read",
        body: { subscriptionIds: [c.subscriptionId], cursor: c.cursor },
      },
    ],
  },
  {
    kind: "createFolder",
    key: () => NEW_FOLDER_ID,
    payload: () => ({ folderId: NEW_FOLDER_ID, name: "新しい", at: 1 }),
    expected: () => [
      { method: "POST", path: "/folders", body: { id: NEW_FOLDER_ID, name: "新しい" } },
    ],
  },
  {
    kind: "renameFolder",
    key: (c) => c.folderId,
    payload: (c) => ({ folderId: c.folderId, name: "仕事2" }),
    expected: (c) => [{ method: "PATCH", path: `/folders/${c.folderId}`, body: { name: "仕事2" } }],
  },
  {
    kind: "deleteFolder",
    key: (c) => c.folderId,
    payload: (c) => ({ folderId: c.folderId }),
    expected: (c) => [{ method: "DELETE", path: `/folders/${c.folderId}`, body: null }],
  },
  {
    kind: "moveFeed",
    key: (c) => c.feedId,
    payload: (c) => ({ feedId: c.feedId, folderId: c.folderId }),
    expected: (c) => [
      { method: "PATCH", path: `/feeds/${c.feedId}`, body: { folderId: c.folderId } },
    ],
  },
  {
    kind: "renameFeed",
    key: (c) => c.feedId,
    payload: (c) => ({ feedId: c.feedId, displayName: "ニュース" }),
    expected: (c) => [
      { method: "PATCH", path: `/feeds/${c.feedId}`, body: { displayName: "ニュース" } },
    ],
  },
  {
    kind: "setFeedAutoTagging",
    key: (c) => c.feedId,
    payload: (c) => ({ feedId: c.feedId, autoTagging: false }),
    expected: (c) => [
      { method: "PATCH", path: `/feeds/${c.feedId}`, body: { autoTagging: false } },
    ],
  },
  {
    kind: "createWorkspace",
    key: () => NEW_WORKSPACE_ID,
    payload: () => ({ workspaceId: NEW_WORKSPACE_ID, name: "読書", at: 1 }),
    expected: () => [
      { method: "POST", path: "/workspaces", body: { id: NEW_WORKSPACE_ID, name: "読書" } },
    ],
  },
  {
    kind: "renameWorkspace",
    key: (c) => c.workspaceId,
    payload: (c) => ({ workspaceId: c.workspaceId, name: "遊び" }),
    expected: (c) => [
      { method: "PATCH", path: `/workspaces/${c.workspaceId}`, body: { name: "遊び" } },
    ],
  },
  {
    kind: "setDefaultWorkspace",
    key: (c) => c.workspaceId,
    payload: (c) => ({ workspaceId: c.workspaceId }),
    expected: (c) => [
      { method: "PATCH", path: `/workspaces/${c.workspaceId}`, body: { isDefault: true } },
    ],
  },
  {
    kind: "deleteWorkspace",
    key: (c) => c.workspaceId,
    payload: (c) => ({ workspaceId: c.workspaceId }),
    expected: (c) => [{ method: "DELETE", path: `/workspaces/${c.workspaceId}`, body: null }],
  },
  {
    kind: "moveFeedToWorkspace",
    key: (c) => c.feedId,
    payload: (c) => ({
      feedId: c.feedId,
      subscriptionId: c.subscriptionId,
      workspaceId: c.workspaceId,
    }),
    expected: (c) => [
      {
        method: "PATCH",
        path: `/feeds/${c.feedId}`,
        body: { workspaceId: c.workspaceId, subscriptionId: c.subscriptionId },
      },
    ],
  },
  {
    kind: "unsubscribe",
    key: (c) => c.feedId,
    payload: (c) => ({ feedId: c.feedId }),
    expected: (c) => [{ method: "DELETE", path: `/feeds/${c.feedId}`, body: null }],
  },
  {
    kind: "setBell",
    key: (c) => c.feedId,
    payload: (c) => ({ bellId: BELL_ID, on: true, at: 1, feedId: c.feedId, words: null }),
    expected: (c) => [{ method: "POST", path: "/bells", body: { id: BELL_ID, feedId: c.feedId } }],
  },
  {
    kind: "recordArticleOpens",
    key: () => "articleOpens",
    payload: (c) => ({
      events: [{ id: EVENT_ID, articleId: c.articleId, occurredAt: "2026-01-01T00:00:00.000Z" }],
    }),
    expected: (c) => [
      {
        method: "POST",
        path: "/activity",
        body: {
          events: [
            { id: EVENT_ID, articleId: c.articleId, occurredAt: "2026-01-01T00:00:00.000Z" },
          ],
        },
      },
    ],
  },
  {
    kind: "recordActivity",
    key: () => "activity",
    payload: (c) => ({ events: [viewEvent(c.articleId)] }),
    expected: (c) => [
      { method: "POST", path: "/activity", body: { events: [viewEvent(c.articleId)] } },
    ],
  },
  {
    kind: "setArticleTag",
    key: (c) => `${c.articleId} ${c.tagId}`,
    payload: (c) => ({ articleId: c.articleId, tagId: c.tagId, state: "on" }),
    expected: (c) => [
      { method: "PUT", path: `/articles/${c.articleId}/tags/${c.tagId}`, body: { on: true } },
    ],
  },
  {
    kind: "setSettings",
    key: () => "settings:desktop",
    payload: () => ({
      deviceType: "desktop",
      put: [{ name: "theme", value: "dark" }],
      remove: ["font"],
    }),
    expected: () => [
      {
        method: "PATCH",
        path: "/settings/desktop",
        body: { put: [{ name: "theme", value: "dark" }], remove: ["font"] },
      },
    ],
  },
];

function viewEvent(articleId: string) {
  return {
    id: EVENT_ID,
    type: "article_opened",
    articleId,
    startedAt: "2026-01-01T00:00:00.000Z",
    activeSeconds: 12,
    depth: 0.5,
  };
}

describe("前の版で積んだ操作の行を、同期で同じ要求として送る", () => {
  test.each(CASES)("$kind", async ({ kind, key, payload, expected }) => {
    const context = await setupWithRows();
    expect(await context.syncRow(kind, key(context), payload(context))).toEqual(expected(context));
    expect(await context.core.countPending()).toBe(0);
  });

  test("setSavedPage", async () => {
    const context = await setupWithRows();
    const id = await savedPageId(SAVED_URL);
    const page = { id, url: SAVED_URL, title: "あとで", savedAt: 1 };
    expect(await context.syncRow("setSavedPage", id, { id, page })).toEqual([
      { method: "PUT", path: "/saved", body: { url: SAVED_URL, title: "あとで" } },
    ]);
    expect(await context.core.countPending()).toBe(0);
  });

  test("すべての種類を確かめている", () => {
    expect(new Set([...CASES.map(({ kind }) => kind), "setSavedPage"]).size).toBe(21);
  });
});

/**
 * 版の違うタブが混ざると（docs/decisions/local-first.md の 5）、新しい版のタブが積んだ、この版の表にない
 * kind の行を読むことがある。分ける前と同じく、手元に重ね直すときは何もせず、送るときは同期をそこで止める
 */
describe("表にない kind の行（新しい版のタブが積んだもの）", () => {
  const FUTURE_ROW = { kind: "futureKind", key: "x", payload: { kind: "futureKind", x: 1 } };

  test("前に断られた操作を戻して重ね直すときは、その行を飛ばし、戻した操作を捨ててから止まる", async () => {
    const context = await setupWithRows();
    const { server, core, feedId } = context;
    server.renameFeed(feedId, "sendo の名前");
    await core.sync();
    await core.renameFeed(feedId, "手元だけの名前");
    await insertRow(context, FUTURE_ROW);
    server.onRequest = async (path) => {
      if (path === `PATCH /feeds/${feedId}`) server.failNext(400);
    };
    await expect(context.syncOnly()).rejects.toThrow();
    // 断られた名前の変更は戻して捨て、表にない kind の行だけが残る
    expect(await core.countPending()).toBe(1);
    expect(await core.listFeeds()).toMatchObject([{ displayName: "sendo の名前" }]);
  });

  test("同期はその行で止まり、行も、あとに積んだ操作も残り、何も送らない", async () => {
    const context = await setupWithRows();
    await insertRow(context, FUTURE_ROW);
    await context.core.setRead(context.articleId, true);
    await expect(context.syncOnly()).rejects.toThrow();
    expect(context.sent).toEqual([]);
    expect(await context.core.countPending()).toBe(2);
    expect(await context.core.getArticle(context.articleId)).toMatchObject({
      readAt: context.server.now,
    });
  });
});
