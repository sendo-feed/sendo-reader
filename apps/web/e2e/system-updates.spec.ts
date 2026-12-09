import { expect, test } from "@playwright/test";
import { breakResponseBody, FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";
import { type FakeUpdates, startFakeUpdates, type UpdatesConnection } from "./fake-updates";
import { type RunningPreview, startPreview } from "./x-embed-preview";

/**
 * System の画面は、見えている間だけ sendo の今の状態の通知（WebSocket の /api/v1/admin/status/updates）に
 * つなぎ、知らせを受けたら 15 秒を待たずに今の状態と Recent issues を読み直す（docs/decisions/system.md の 3）。
 * 本番のビルドと本番の CSP のまま、ページから vite preview の中継を通って、偽の通知のサーバーにつなぐ
 */

// 通知のサーバーは、このファイルの preview の中継の先にだけ立てる（fake-updates.ts）。ポートは決まった番号
// なので、このファイルのテストは 1 本ずつ流す（playwright.config.ts）
const PORT = 4192;
const UPDATES_PORT = 8792;
const READER = `http://localhost:${PORT}`;
test.use({ baseURL: READER });

let preview: RunningPreview | null = null;
test.beforeAll(async () => {
  preview = await startPreview(PORT, {
    SENDO_DEV_URL: `http://127.0.0.1:${UPDATES_PORT}`,
    E2E_QUIET_UPDATES_REFUSED: "1",
  });
});
test.afterAll(async () => {
  await preview?.stop();
});

let updates: FakeUpdates;
test.beforeEach(async () => {
  updates = await startFakeUpdates(UPDATES_PORT);
});
test.afterEach(async () => {
  await updates.stop();
});

const STATUS_PATH = "/api/v1/admin/status/updates";

function statusConnections(): UpdatesConnection[] {
  return updates.connections.filter((connection) => connection.request.url === STATUS_PATH);
}

function count(server: FakeSendo, request: string): number {
  return server.requests.filter((sent) => sent === request).length;
}

test("開くとつなぎ、つながったときと知らせを受けたときに、15 秒を待たずに読み直す。離れたら閉じる", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
  });
  await page.clock.install();
  await page.goto("/");
  await signIn(page);
  await page.getByRole("link", { name: "System Admin" }).click();
  const main = page.locator("main.system");
  await expect(main.getByRole("heading", { name: "Backlogs" })).toBeVisible();
  // 15 秒ごとの読み直しで数がぶれないよう、ここから時計を止める（読み直しは知らせだけで起きる）
  await page.clock.pauseAt(Date.now() + 1_000);

  // 同じオリジンから、ブラウザーのセッションのクッキーを付けてつなぐ
  await expect.poll(() => statusConnections().length).toBe(1);
  const [ws] = statusConnections();
  if (ws === undefined) throw new Error("今の状態の通知につながなかった");
  expect(ws.request.headers.origin).toBe(READER);
  expect(ws.request.headers.cookie).toContain("sendo_session=");

  // 開いたとき（1 回）と、つながったとき（1 回）
  await expect.poll(() => count(server, "GET /admin/status")).toBe(2);
  await expect.poll(() => count(server, "GET /admin/health-events?limit=20")).toBe(2);

  // 知らせで、時計を進めずに読み直し、届いた値で出し直す
  const body: Record<string, unknown> = server.defaultAdminStatus();
  body.backlogs = [
    {
      name: "new-mechanism",
      pending: 7,
      oldestPendingAt: null,
      lastProgressAt: null,
      perRunCount: null,
      waitedSince: null,
      delayAfterMinutes: null,
      state: null,
    },
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  ws.send(JSON.stringify({ type: "status_changed" }));
  const backlogs = main.getByRole("table").first();
  await expect(backlogs.locator("tbody tr")).toHaveCount(1);
  await expect(backlogs.locator("tbody tr")).toContainText("new-mechanism");
  await expect.poll(() => count(server, "GET /admin/status")).toBe(3);
  await expect.poll(() => count(server, "GET /admin/health-events?limit=20")).toBe(3);

  // 知らない形の知らせでは読み直さない
  ws.send(JSON.stringify({ type: "sync_required" }));
  ws.send("not json");
  await page.waitForTimeout(300);
  expect(count(server, "GET /admin/status")).toBe(3);

  // 画面を離れたら閉じる
  await page.getByRole("link", { name: "Settings" }).first().click();
  await expect(page).toHaveURL(/\/settings$/);
  expect(await ws.closedByBrowser).toBe(1000);
  expect(violations).toEqual([]);
});

test("1008 で閉じられたら、今の状態を 1 回読み直して確かめ、読めたら間を置いてつなぎ直す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  await page.clock.install();
  await page.goto("/");
  await signIn(page);
  await page.getByRole("link", { name: "System Admin" }).click();
  await expect.poll(() => statusConnections().length).toBe(1);
  await expect.poll(() => count(server, "GET /admin/status")).toBe(2);
  // つなぎ直しの待ちを時計で確かめるため、ここから時計を止める
  await page.clock.pauseAt(Date.now() + 1_000);
  const [ws] = statusConnections();
  ws?.close(1008);
  // 確かめは今の状態だけ
  await expect.poll(() => count(server, "GET /admin/status")).toBe(3);
  expect(count(server, "GET /admin/health-events?limit=20")).toBe(2);
  // すぐにはつなぎ直さない
  await page.waitForTimeout(300);
  expect(statusConnections()).toHaveLength(1);
  // 2 秒から（ずらす分を足して最大 2.5 秒）待ってつなぎ直す
  await page.clock.runFor(2_500);
  await expect.poll(() => statusConnections().length).toBe(2);
});
