import { expect, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";

/**
 * System の画面（docs/decisions/system.md）。管理者にだけ Settings の下に入口を出し、sendo の今の状態を、
 * 見えている間だけ 15 秒ごとに読み直して出す。管理者でない（403）か古い sendo（404）なら中身を出さない
 */
function statusRequests(server: FakeSendo): number {
  return server.requests.filter((request) => request === "GET /admin/status").length;
}

test("管理者は Settings の下の入口から開き、今の状態を 15 秒ごとに読み直し、離れたら読まない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  await page.clock.install();
  await page.goto("/settings");
  await signIn(page);

  const entry = page.getByRole("link", { name: "System", exact: true });
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(page).toHaveURL(/\/system$/);

  const main = page.locator("main.system");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("System");
  const backlogs = main.getByRole("table").first();
  await expect(backlogs.locator("tbody tr")).toHaveCount(2);
  await expect(backlogs.locator("tbody tr").first()).toContainText("feed-fetch");
  await expect(backlogs.locator("tbody tr").first()).toContainText("3");
  await expect(main.getByRole("region", { name: "Job queue" })).toContainText("fetch-feed");
  await expect(main.getByRole("region", { name: "Running" })).toContainText("fetch-feed");
  const resources = main.getByRole("region", { name: "Storage and memory" });
  await expect(resources).toContainText("47.7MB / 953.7MB (5%)");
  await expect(resources).toContainText("190.7MB");
  expect(statusRequests(server)).toBe(1);

  // 15 秒たつと読み直し、届いた値で出し直す
  const body = server.defaultAdminStatus();
  body.backlogs = [
    { name: "new-mechanism", pending: 7, oldestPendingAt: null, lastProgressAt: null },
  ];
  server.adminStatus = body;
  await page.clock.runFor(14_000);
  expect(statusRequests(server)).toBe(1);
  await page.clock.runFor(1_000);
  await expect(backlogs.locator("tbody tr")).toHaveCount(1);
  await expect(backlogs.locator("tbody tr")).toContainText("new-mechanism");
  expect(statusRequests(server)).toBe(2);

  // 画面を離れたら、読み直さない
  await page.getByRole("link", { name: "Settings" }).first().click();
  await expect(page).toHaveURL(/\/settings$/);
  await page.clock.runFor(60_000);
  expect(statusRequests(server)).toBe(2);
});

test("読めなかったら Retry を出し、一度出したあとで読めなければ前の値を残して読み直しを続ける", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  server.adminStatusFailures = { status: 500, count: 1 };
  await routeFakeSendo(context, server);
  await page.clock.install();
  await page.goto("/system");
  await signIn(page);

  const main = page.locator("main.system");
  await expect(main.getByRole("alert")).toContainText("sendo でうまくいきませんでした。");
  await main.getByRole("button", { name: "Retry" }).click();
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");
  await expect(main.getByRole("alert")).toHaveCount(0);

  server.adminStatusFailures = { status: 500, count: 1 };
  await page.clock.runFor(15_000);
  await expect(main.getByRole("alert")).toContainText(
    "読み直せませんでした。前の値を出しています。",
  );
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");

  // 読み直しは続き、届けば失敗の表示を消す
  await page.clock.runFor(15_000);
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("管理者でなければ入口を出さず、直接開いても中身を出さない", async ({ page, context }) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await page.goto("/settings");
  await signIn(page);
  await expect(page.locator(".version")).toBeVisible();
  // 入口を出すかを聞き終えるまで待つ
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("link", { name: "System", exact: true })).toHaveCount(0);

  await page.goto("/system");
  const main = page.locator("main.system");
  await expect(main.getByRole("alert")).toHaveText("この画面は管理者だけが見られます。");
  await expect(main.getByRole("table")).toHaveCount(0);
});

test("管理者の API のない古い sendo では入口を出さず、直接開くと対応していないと出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  server.adminSupported = false;
  await routeFakeSendo(context, server);
  await page.goto("/settings");
  await signIn(page);
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("link", { name: "System", exact: true })).toHaveCount(0);

  await page.goto("/system");
  const main = page.locator("main.system");
  await expect(main.getByRole("alert")).toHaveText(
    "この sendo は System の画面に対応していません。",
  );
  await expect(main.getByRole("table")).toHaveCount(0);
});
