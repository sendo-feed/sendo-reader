import { expect, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";

/**
 * System の画面の、時間の変化のグラフ（docs/decisions/system.md の 4）。期間を選べ、欠けた区間は線を
 * つながず、sendo が間引いても時刻の軸が正しい。待ちと失敗の表示（6）も確かめる
 */
const MINUTE = 60_000;
/** 画面の時計（10 分の区切りにそろえる） */
const NOW = Date.parse("2026-11-01T00:00:00.000Z");

function admin(): FakeSendo {
  const server = new FakeSendo();
  server.now = NOW;
  server.adminEmails.add(USER.email);
  return server;
}

function backlog(name: string, pending: number) {
  return { name, pending, oldestPendingAt: null, lastProgressAt: null };
}

async function open(page: Page, server: FakeSendo): Promise<void> {
  await routeFakeSendo(page.context(), server);
  await page.clock.install({ time: NOW });
  await page.goto("/system");
  await signIn(page);
}

function chart(page: Page, caption: string) {
  return page.locator("main.system figure").filter({
    has: page.getByText(caption, { exact: true }),
  });
}

function range(params: URLSearchParams | undefined): { since: number; until: number } {
  return {
    since: Date.parse(params?.get("since") ?? ""),
    until: Date.parse(params?.get("until") ?? ""),
  };
}

function samplesRequests(server: FakeSendo): URLSearchParams[] {
  return server.requests
    .filter((request) => request.startsWith("GET /admin/samples?"))
    .map((request) => new URLSearchParams(request.slice(request.indexOf("?") + 1)));
}

test("24h の標本を、仕組み・種類ごとの小さなグラフと、保存容量・メモリのグラフで出し、欠けた区間はつながない", async ({
  page,
}) => {
  const server = admin();
  // 6 時間前から 10 分ごと。2 時間前の 1 つだけ欠ける。新しい仕組みは 30 分前から出てくる
  for (let minutes = 360; minutes >= 10; minutes -= 10) {
    if (minutes === 120) continue;
    server.addAdminSample(NOW - minutes * MINUTE, {
      backlogs: [
        backlog("feed-fetch", minutes),
        ...(minutes <= 30 ? [backlog("new-mechanism", 1)] : []),
      ],
    });
  }
  await open(page, server);

  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByRole("button", { name: "24h" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // 期間の端は、開いたときに 1 回だけ決める（今から 24 時間前から、今まで）
  expect(samplesRequests(server)).toHaveLength(1);
  const opened = range(samplesRequests(server)[0]);
  expect(opened.until - opened.since).toBe(24 * 60 * MINUTE);
  expect(Math.abs(opened.until - NOW)).toBeLessThan(10_000);

  // 2 時間前の欠けで、線が 2 本に分かれる
  await expect(chart(page, "feed-fetch").locator("path.line")).toHaveCount(2);
  // 新しい仕組みは、出てきてからの 3 点だけを描く
  await expect(chart(page, "new-mechanism").locator("path.line")).toHaveCount(1);
  await expect(chart(page, "fetch-feed").locator(".legend li")).toHaveText(["Due", "Retry due"]);
  await expect(chart(page, "Storage").locator(".legend li")).toHaveText([
    "Used",
    "Limit",
    "Database file",
  ]);
  await expect(chart(page, "Memory").locator(".legend li")).toHaveText(["RSS", "Heap used"]);

  // キーボードで指すと、その時刻のすべての線の値を出す
  const memory = chart(page, "Memory").getByRole("slider", { name: "Memory" });
  await memory.focus();
  await page.keyboard.press("End");
  const tooltip = chart(page, "Memory").getByRole("status");
  await expect(tooltip).toContainText("190.7MB");
  await expect(tooltip).toContainText("RSS");
  await expect(tooltip).toContainText("85.8MB");
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
});

test("期間を選ぶと、その端で読み直し、sendo が間引いても時刻の軸が正しい", async ({ page }) => {
  const server = admin();
  // 7 日の間、10 分ごと（区切りが 1,000 を超えるので、sendo は 20 分に間引く）
  for (let at = NOW - 7 * 24 * 60 * MINUTE; at < NOW; at += 10 * MINUTE) {
    server.addAdminSample(at);
  }
  await open(page, server);
  const history = page.getByRole("region", { name: "History" });
  await expect(chart(page, "Memory").locator("path.line")).toHaveCount(2);

  await history.getByRole("button", { name: "7d" }).click();
  await expect(history.getByRole("button", { name: "7d" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => samplesRequests(server).length).toBe(2);
  const selected = range(samplesRequests(server)[1]);
  expect(selected.until - selected.since).toBe(7 * 24 * 60 * MINUTE);
  // 間引いた標本も、隣り合う区切りなので 1 本の線のまま。軸は日付になる
  await expect(chart(page, "Memory").locator("path.line")).toHaveCount(2);
  await expect(chart(page, "Memory").locator("svg text.time-tick").first()).toHaveText("10/25");

  // 今の期間を選び直しても、読み直さない
  await history.getByRole("button", { name: "7d" }).click();
  await page.waitForTimeout(200);
  expect(samplesRequests(server)).toHaveLength(2);
});

test("期間を変えたら、前の期間の遅れた答えは使わない", async ({ page }) => {
  const server = admin();
  server.addAdminSample(NOW - 60 * MINUTE, { backlogs: [backlog("from-7d", 1)] });
  let releaseFirst = () => {};
  let first = true;
  await routeFakeSendo(page.context(), server);
  await page.context().route("**/api/v1/admin/samples**", async (route) => {
    if (first) {
      first = false;
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    await route.fallback();
  });
  await page.clock.install({ time: NOW });
  await page.goto("/system");
  await signIn(page);
  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByRole("status")).toHaveText("読み込んでいます…");

  // 24h の答えが遅れている間に 7d を選ぶ。7d の答えが先に届く
  server.adminSamples.length = 0;
  server.addAdminSample(NOW - 60 * MINUTE, { backlogs: [backlog("from-7d", 1)] });
  await history.getByRole("button", { name: "7d" }).click();
  await expect(chart(page, "from-7d")).toBeVisible();
  // 遅れた 24h の答え（中身が違う）が届いても、7d のまま
  server.adminSamples.length = 0;
  server.addAdminSample(NOW - 60 * MINUTE, { backlogs: [backlog("from-24h", 1)] });
  releaseFirst();
  await page.waitForTimeout(300);
  await expect(chart(page, "from-7d")).toBeVisible();
  await expect(chart(page, "from-24h")).toHaveCount(0);
});

test("標本がなければその旨を出し、読めなければ Retry で同じ端のまま読み直す", async ({ page }) => {
  const server = admin();
  server.adminSamplesFailures = { status: 500, count: 1 };
  await open(page, server);
  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByRole("alert")).toContainText("sendo でうまくいきませんでした。");

  await page.clock.runFor(60_000);
  await history.getByRole("button", { name: "Retry" }).click();
  await expect(history).toContainText("この期間の標本はまだありません。");
  const [first, retried] = samplesRequests(server);
  expect(retried?.get("since")).toBe(first?.get("since"));
  expect(retried?.get("until")).toBe(first?.get("until"));
});

test("標本の読み込みが 403 なら、画面全体を管理者だけの表示にする", async ({ page }) => {
  const server = admin();
  await routeFakeSendo(page.context(), server);
  await page.context().route("**/api/v1/admin/samples**", (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "admin_required", message: "admin only" } }),
    }),
  );
  await page.clock.install({ time: NOW });
  await page.goto("/system");
  await signIn(page);
  const main = page.locator("main.system");
  await expect(main.getByRole("alert")).toHaveText("この画面は管理者だけが見られます。");
  await expect(main.getByRole("region", { name: "History" })).toHaveCount(0);
});
