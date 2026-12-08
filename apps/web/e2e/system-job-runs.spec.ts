import { expect, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";

/**
 * System の画面の、実行の記録（docs/decisions/system.md の 5）。種類ごとの集計の表と、retrying と gave_up を
 * 混ぜた失敗の一覧（More で続き）。行を押すと、同じ仕事のすべての回を出す。待ちと失敗の表示（6）も確かめる
 */
const MINUTE = 60_000;
const NOW = Date.parse("2026-11-01T00:00:00.000Z");

test.use({ timezoneId: "UTC" });

function admin(): FakeSendo {
  const server = new FakeSendo();
  server.now = NOW;
  server.adminEmails.add(USER.email);
  return server;
}

async function open(page: Page, server: FakeSendo): Promise<void> {
  await routeFakeSendo(page.context(), server);
  await page.clock.install({ time: NOW });
  await page.goto("/system");
  await signIn(page);
}

function failedRows(page: Page) {
  return page.getByRole("table", { name: "Failed runs" }).locator("tbody tr:not(.attempts)");
}

function jobRunRequests(server: FakeSendo): URLSearchParams[] {
  return server.requests
    .filter((request) => request.startsWith("GET /admin/job-runs?"))
    .map((request) => new URLSearchParams(request.slice(request.indexOf("?") + 1)));
}

test("種類ごとの集計と、retrying と gave_up を混ぜた新しい順の失敗の一覧を出し、More で続きを読む", async ({
  page,
}) => {
  const server = admin();
  // retrying は 1 分おきに 60 行（2 ページになる）。gave_up は 5 行で、retrying の間に挟まる
  for (let i = 1; i <= 60; i++) {
    server.addJobRun({
      id: `r${String(i).padStart(3, "0")}`,
      jobId: `retry-${i}`,
      type: "fetch-feed",
      attempt: 1,
      result: "retrying",
      finishedAt: NOW - i * MINUTE,
      durationMs: 2_000,
    });
  }
  for (const i of [5, 30, 55, 58, 70]) {
    server.addJobRun({
      id: `g${i}`,
      jobId: `gave-${i}`,
      type: "translate",
      attempt: 3,
      result: "gave_up",
      errorKind: "SQLITE_BUSY",
      finishedAt: NOW - i * MINUTE - 30_000,
      durationMs: 9_000,
    });
  }
  server.addJobRun({
    jobId: "ok",
    type: "fetch-feed",
    attempt: 1,
    result: "succeeded",
    finishedAt: NOW - 3 * MINUTE,
    durationMs: 100_000,
  });
  await open(page, server);

  const summary = page.getByRole("table", { name: "Job runs" });
  await expect(summary.locator("tbody tr")).toHaveCount(2);
  const fetchRow = summary.locator("tbody tr").filter({ hasText: "fetch-feed" });
  // Succeeded 1、Retrying 60、Gave up 0、Avg (60 × 2s + 100s) ÷ 61 回 = 3.6s（失敗だけで割ると 3.7s）、
  // Max 100s
  await expect(fetchRow.locator("td")).toHaveText(["1", "60", "0", "3.6s", "1m 40s"]);
  await expect(
    summary.locator("tbody tr").filter({ hasText: "translate" }).locator("td"),
  ).toHaveText(["0", "0", "5", "9.0s", "9.0s"]);

  // 1 ページ目：retrying の 50 行目（50 分前）までだけを出す。それより古い gave_up（55 分前など）はまだ
  const rows = failedRows(page);
  await expect(rows).toHaveCount(50 + 2);
  await expect(rows.nth(5)).toContainText("translate");
  await expect(rows.nth(5)).toContainText("Gave up");
  await expect(rows.nth(5)).toContainText("SQLITE_BUSY");
  await page.getByRole("button", { name: "More" }).click();
  await expect(rows).toHaveCount(65);
  await expect(page.getByRole("button", { name: "More" })).toHaveCount(0);
  // 抜けも重なりもなく、新しい順
  const times = await rows
    .locator("time")
    .evaluateAll((elements) =>
      elements.map((element) => Date.parse(element.getAttribute("datetime") ?? "")),
    );
  expect(times).toHaveLength(65);
  expect([...times].sort((a, b) => b - a)).toEqual(times);
  // 一覧は期間の端で読む（retrying と gave_up を別々に）
  const results = jobRunRequests(server).map((params) => params.get("result"));
  expect(results.sort()).toEqual(["gave_up", "retrying", "retrying"]);
  expect(jobRunRequests(server).every((params) => params.has("since") && params.has("until"))).toBe(
    true,
  );
});

test("行を押すと、同じ仕事のすべての回を、期間の外の回と記録のない回も含めて出し、もう一度押すと閉じる", async ({
  page,
}) => {
  const server = admin();
  // 1 回目は 30 時間前（24h の期間の外）。2 回目は記録がない。3 回目と 4 回目は期間の中
  server.addJobRun({
    jobId: "job-x",
    type: "extract-page",
    attempt: 1,
    result: "retrying",
    finishedAt: NOW - 30 * 60 * MINUTE,
  });
  server.addJobRun({
    jobId: "job-x",
    type: "extract-page",
    attempt: 3,
    result: "retrying",
    finishedAt: NOW - 60 * MINUTE,
  });
  server.addJobRun({
    jobId: "job-x",
    type: "extract-page",
    attempt: 4,
    result: "gave_up",
    finishedAt: NOW - 10 * MINUTE,
  });
  server.addJobRun({
    jobId: "job-y",
    type: "fetch-feed",
    attempt: 1,
    result: "retrying",
    finishedAt: NOW - 5 * MINUTE,
  });
  await open(page, server);

  const rows = failedRows(page);
  await expect(rows).toHaveCount(3);
  const toggle = rows.filter({ hasText: "Gave up" }).getByRole("button", { name: /extract-page/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const attempts = page.getByRole("list", { name: "Attempts of extract-page" }).locator("li");
  await expect(attempts).toHaveCount(4);
  await expect(attempts.nth(0)).toContainText("#1");
  await expect(attempts.nth(0)).toContainText("Retrying");
  await expect(attempts.nth(1)).toContainText("#2");
  await expect(attempts.nth(1)).toContainText("No record");
  await expect(attempts.nth(1)).toContainText(
    "途中で落ちたか、記録を書けなかったか、残す日数を過ぎて消えた回です。",
  );
  await expect(attempts.nth(3)).toContainText("Gave up");
  // 同じ仕事の回は jobId だけで絞る（期間の端を渡さない）
  const byJob = jobRunRequests(server).filter((params) => params.get("jobId") === "job-x");
  expect(byJob).toHaveLength(1);
  expect(byJob[0]?.has("since")).toBe(false);

  // ほかの行を押すと、前の行は閉じる（広げるのは 1 行だけ）
  await rows.filter({ hasText: "fetch-feed" }).getByRole("button").click();
  await expect(page.getByRole("list", { name: "Attempts of extract-page" })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Attempts of fetch-feed" })).toBeVisible();
  // もう一度押すと閉じる
  await rows.filter({ hasText: "fetch-feed" }).getByRole("button").click();
  await expect(page.getByRole("list", { name: "Attempts of fetch-feed" })).toHaveCount(0);

  // 期間を変えると、広げた行を閉じ、新しい端で読み直す
  await toggle.click();
  await expect(attempts).toHaveCount(4);
  await page.getByRole("button", { name: "7d" }).click();
  await expect(page.getByRole("list", { name: "Attempts of extract-page" })).toHaveCount(0);
  await expect(failedRows(page)).toHaveCount(4);
});

test("記録がなければその旨を出し、片方の一覧が読めなければ区画ごと失敗にして、Retry で読み直す", async ({
  page,
}) => {
  const server = admin();
  server.adminJobRunsFailures.set("gave_up", { status: 500, count: 1 });
  server.addJobRun({
    jobId: "j",
    type: "fetch-feed",
    attempt: 1,
    result: "retrying",
    finishedAt: NOW - MINUTE,
  });
  await open(page, server);

  // 集計の表が出てから（読み込み中ではなく）、記録があることを確かめる
  await expect(page.getByRole("table", { name: "Job runs" })).toBeVisible();
  await expect(page.getByText("この期間の実行の記録はありません。")).toHaveCount(0);
  const failed = page.locator("main.system .job-runs .group").filter({ hasText: "Failed runs" });
  await expect(failed.getByRole("alert")).toContainText("sendo でうまくいきませんでした。");
  // 取れた retrying の行だけを出さない
  await expect(page.getByRole("table", { name: "Failed runs" })).toHaveCount(0);
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(failedRows(page)).toHaveCount(1);

  server.adminJobRuns.length = 0;
  await page.getByRole("button", { name: "30d" }).click();
  await expect(page.getByText("この期間の実行の記録はありません。")).toBeVisible();
  await expect(page.getByText("この期間に失敗した実行はありません。")).toBeVisible();
});

test("More が読めなければ、出した行を残して Retry を出し、やり直すと続きから読む", async ({
  page,
}) => {
  const server = admin();
  for (let i = 1; i <= 55; i++) {
    server.addJobRun({
      jobId: `j${i}`,
      type: "fetch-feed",
      attempt: 1,
      result: "retrying",
      finishedAt: NOW - i * MINUTE,
    });
  }
  await open(page, server);
  const rows = failedRows(page);
  await expect(rows).toHaveCount(50);
  server.adminJobRunsFailures.set("retrying", { status: 500, count: 1 });
  await page.getByRole("button", { name: "More" }).click();
  const failed = page.locator("main.system .job-runs .group").filter({ hasText: "Failed runs" });
  await expect(failed.getByRole("alert")).toContainText("sendo でうまくいきませんでした。");
  await expect(rows).toHaveCount(50);
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(rows).toHaveCount(55);
});

for (const [label, pattern, status, code, message] of [
  [
    "集計",
    (url: URL) => url.pathname === "/api/v1/admin/job-runs/summary",
    403,
    "admin_required",
    "この画面は管理者だけが見られます。",
  ],
] as const) {
  test(`${label}の読み込みが ${status} なら、画面全体を替える`, async ({ page }) => {
    const server = admin();
    await routeFakeSendo(page.context(), server);
    await page.context().route(pattern, (route) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify({ error: { code, message: "failed" } }),
      }),
    );
    await page.clock.install({ time: NOW });
    await page.goto("/system");
    await signIn(page);
    const main = page.locator("main.system");
    await expect(main.getByRole("alert")).toHaveText(message);
    await expect(main.getByRole("region", { name: "History" })).toHaveCount(0);
  });
}

test("失敗の一覧の 404 は、ほかの失敗と同じく区画に失敗と Retry を出し、画面全体は替えない", async ({
  page,
}) => {
  const server = admin();
  server.adminJobRunsFailures.set("retrying", { status: 404, count: 1 });
  await open(page, server);
  const failed = page.locator("main.system .job-runs .group").filter({ hasText: "Failed runs" });
  await expect(failed.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("region", { name: "History" })).toBeVisible();
  await expect(page.getByText("この画面は管理者だけが見られます。")).toHaveCount(0);
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("この期間に失敗した実行はありません。")).toBeVisible();
});

test("グラフ、集計、失敗の一覧は、同じ期間の端で読む", async ({ page }) => {
  const server = admin();
  await open(page, server);
  await expect(page.getByText("この期間に失敗した実行はありません。")).toBeVisible();
  await expect(page.getByText("この期間の実行の記録はありません。")).toBeVisible();
  const ranges = server.requests
    .filter((request) => /^GET \/admin\/(samples|job-runs)/.test(request))
    .map((request) => {
      const params = new URLSearchParams(request.slice(request.indexOf("?") + 1));
      return `${params.get("since")} ${params.get("until")}`;
    });
  // 標本、集計、retrying、gave_up の 4 つ
  expect(ranges).toHaveLength(4);
  expect(new Set(ranges).size).toBe(1);
});

test("More を読んでいる間は押せず、期間を変えたら、読みかけの続きは使わない", async ({ page }) => {
  const server = admin();
  for (let i = 1; i <= 55; i++) {
    server.addJobRun({
      jobId: `j${i}`,
      type: "fetch-feed",
      attempt: 1,
      result: "retrying",
      finishedAt: NOW - i * MINUTE,
    });
  }
  await routeFakeSendo(page.context(), server);
  let release = () => {};
  await page.context().route(
    (url) => url.pathname === "/api/v1/admin/job-runs" && url.searchParams.has("cursor"),
    async (route) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await route.fallback();
    },
  );
  await page.clock.install({ time: NOW });
  await page.goto("/system");
  await signIn(page);
  const rows = failedRows(page);
  await expect(rows).toHaveCount(50);
  const more = page.getByRole("button", { name: "More" });
  await more.click();
  await expect(page.getByRole("button", { name: "読み込んでいます…" })).toBeDisabled();

  // 続きを待っている間に 7d を選ぶ。7d の一覧は 1 ページ目から読み直す
  await page.getByRole("button", { name: "7d" }).click();
  await expect(rows).toHaveCount(50);
  await expect(page.getByRole("button", { name: "More" })).toBeEnabled();
  // 遅れた 24h の続き（5 行）が届いても、7d の一覧には足さない
  release();
  await expect
    .poll(() => server.requests.filter((request) => request.includes("cursor=")).length)
    .toBe(1);
  await page.evaluate(() => fetch("/api/v1/me").then((response) => response.status));
  await expect(rows).toHaveCount(50);
});

test("同じ仕事の回を読めなければ、その行の下に失敗と Retry を出し、やり直すと出す", async ({
  page,
}) => {
  const server = admin();
  server.addJobRun({
    jobId: "job-x",
    type: "extract-page",
    attempt: 2,
    result: "gave_up",
    finishedAt: NOW - MINUTE,
  });
  await open(page, server);
  const toggle = failedRows(page).getByRole("button", { name: /extract-page/ });
  await expect(toggle).toBeVisible();
  // jobId で絞る求め（結果で絞らない）だけを失敗させる
  server.adminJobRunsFailures.set("all", { status: 500, count: 1 });
  await toggle.click();
  const area = page.locator("tr.attempts");
  await expect(area.getByRole("alert")).toContainText("sendo でうまくいきませんでした。");
  await area.getByRole("button", { name: "Retry" }).click();
  await expect(
    page.getByRole("list", { name: "Attempts of extract-page" }).locator("li"),
  ).toHaveCount(2);
});
