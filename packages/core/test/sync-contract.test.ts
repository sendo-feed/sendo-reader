import { describe, expect, test } from "vitest";
import { ApiError } from "../src";
import { getSetting } from "../src/db/settings";
import { CURSOR_KEY } from "../src/db/synced";
import { breakResponseBody, breakSyncRows } from "./broken-response";
import { setup } from "./helpers";

/*
 * 差分同期の応答の形（api/sync-contract.ts）。相手は同じかそれより新しい sendo だけなので
 * （docs/decisions/container.md の 10）、今の sendo が必ず返す項目がなければ、古い sendo として受けずに、
 * 形の違う応答として失敗にする。失敗の扱いは、ほかの形の誤りと同じ（server として投げ、カーソルも手元も
 * 変えない。直った応答で、次の同期が続きから進む）
 */

/** 同期し終えた端末と、次の同期で届く購読、記事、ワークスペース */
async function syncedWithChanges() {
  const context = await setup();
  const { server, core } = context;
  const first = server.subscribe({ url: "https://first.example/feed" });
  await core.sync();
  const cursor = await getSetting(context.db, CURSOR_KEY);
  const feed = server.subscribe({ url: "https://second.example/feed" });
  const article = server.deliver(first.id, { title: "新しい記事" });
  const workspace = server.createWorkspace("Home");
  return { ...context, cursor, feed, article, workspace };
}

/** 形の誤りで失敗したあと、カーソルも手元も前のままで、直った応答で続きから進む */
async function expectRejected(
  context: Awaited<ReturnType<typeof syncedWithChanges>>,
  field: string,
) {
  const { server, core, db, cursor, feed, article, workspace } = context;
  const error = (await core.sync().catch((e: unknown) => e)) as ApiError;
  expect(error.kind).toBe("server");
  expect(error.message).toContain(field);
  expect(await getSetting(db, CURSOR_KEY)).toBe(cursor);
  expect((await core.listFeeds()).map((row) => row.id)).not.toContain(feed.id);
  expect(await core.getArticle(article.id)).toBeNull();
  expect(await core.listWorkspaces()).toEqual([]);

  server.breakResponses("GET /sync", null);
  await core.sync();
  expect((await core.listFeeds()).map((row) => row.id)).toContain(feed.id);
  expect(await core.getArticle(article.id)).not.toBeNull();
  expect((await core.listWorkspaces()).map((row) => row.id)).toEqual([workspace.id]);
}

describe("形の違う応答の失敗の種類と文（api/shape.ts）", () => {
  test.each([
    [
      "必須の項目がない",
      ({ cursor: _, ...rest }: Record<string, unknown>) => rest,
      "sendo の同期の応答の形が正しくない：cursor",
    ],
    [
      "配列のはずが文字列",
      (body: Record<string, unknown>) => ({ ...body, folders: "none" }),
      "sendo の同期の応答の形が正しくない：folders",
    ],
  ])("%s", async (_, change, message) => {
    const { server, core } = await setup();
    breakResponseBody(server, "GET /sync", change);
    const error = await core.sync().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "server", message });
  });
});

describe("今の sendo が必ず返す項目がない /sync の応答", () => {
  test.each([
    "settings",
    "savedPages",
    "workspaces",
    "bells",
    "tags",
    "articleTags",
    "defaultWorkspaceOnSubscribe",
  ])("最上位の %s がなければ、形の違う応答として失敗する", async (key) => {
    const context = await syncedWithChanges();
    breakResponseBody(context.server, "GET /sync", (body) => {
      const { [key]: _, ...rest } = body;
      return rest;
    });
    await expectRejected(context, key);
  });

  test.each([
    "displayName",
    "iconUrl",
    "autoTagging",
    "status",
    "lastErrorCode",
    "relocationCandidate",
    "workspaceId",
    "subscriptionId",
  ])("有効な購読に %s がなければ、形の違う応答として失敗する", async (key) => {
    const context = await syncedWithChanges();
    breakSyncRows(context.server, "feeds", { [context.feed.id]: { [key]: undefined } });
    await expectRejected(context, `feeds[0].${key}`);
  });

  test.each(["thumbnailUrl", "hasContent", "translation"])(
    "受信箱の記事に %s がなければ、形の違う応答として失敗する",
    async (key) => {
      const context = await syncedWithChanges();
      breakSyncRows(context.server, "articles", { [context.article.id]: { [key]: undefined } });
      await expectRejected(context, `articles[0].${key}`);
    },
  );

  test("ワークスペースに isDefault がなければ、形の違う応答として失敗する", async () => {
    const context = await syncedWithChanges();
    breakResponseBody(context.server, "GET /sync", (body) => ({
      ...body,
      workspaces: (body.workspaces as Record<string, unknown>[]).map(
        ({ isDefault: _, ...row }) => row,
      ),
    }));
    await expectRejected(context, "workspaces[0].isDefault");
  });

  test("消した印の購読は、所属、自動のタグ付け、取得の状態がなくても受ける", async () => {
    const { server, core, feed } = await syncedWithChanges();
    await core.sync();
    server.unsubscribe(feed.id);
    breakSyncRows(server, "feeds", {
      [feed.id]: {
        workspaceId: undefined,
        subscriptionId: undefined,
        autoTagging: undefined,
        status: undefined,
        lastErrorCode: undefined,
        relocationCandidate: undefined,
      },
    });
    await core.sync();
    expect((await core.listFeeds()).map((row) => row.id)).not.toContain(feed.id);
  });
});
