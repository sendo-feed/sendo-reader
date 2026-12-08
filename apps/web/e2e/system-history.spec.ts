import { expect, type Page, test } from "@playwright/test";
import type { components } from "../../../packages/core/src/api/schema.gen";
import { FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";

type BacklogName = components["schemas"]["AdminSampleBacklog"]["name"];

/**
 * System の画面の、時間の変化のグラフ（docs/decisions/system.md の 4）。期間を選べ、欠けた区間は線を
 * つながず、sendo が間引いても時刻の軸が正しい。待ちと失敗の表示（6）も確かめる
 */
const MINUTE = 60_000;
/** 画面の時計（10 分の区切りにそろえる） */
const NOW = Date.parse("2026-11-01T00:00:00.000Z");
/** 線の左端（LineChart の目盛りの文字の幅） */
const PLOT_LEFT = 64;

// 軸の日付が、手元のタイムゾーンで変わらないようにする
test.use({ timezoneId: "UTC" });

function admin(): FakeSendo {
  const server = new FakeSendo();
  server.now = NOW;
  server.adminEmails.add(USER.email);
  return server;
}

function backlog(name: BacklogName, pending: number) {
  return {
    name,
    pending,
    oldestPendingAt: null,
    lastProgressAt: null,
    perRunCount: null,
    waitedSince: null,
    delayAfterMinutes: null,
    state: null,
  };
}

/** 画面が出した管理者の API の求めを、出した順に覚える（偽の sendo に届くのは、横取りの処理のあと） */
function recordAdminRequests(page: Page): string[] {
  const sent: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/admin/")) sent.push(url.pathname + url.search);
  });
  return sent;
}

/**
 * それまでに画面が出した求めを、出し終えたことにする目印。画面から別の求めを 1 つ出して、届くまで待つ。
 * 画面の求めは出した順に request の知らせが来るので、これより前の求めは、もう sent に載っている
 */
async function barrier(page: Page): Promise<void> {
  await page.evaluate(() => fetch("/api/v1/me").then((response) => response.status));
}

async function open(page: Page, server: FakeSendo): Promise<string[]> {
  await routeFakeSendo(page.context(), server);
  const sent = recordAdminRequests(page);
  await page.clock.install({ time: NOW });
  await page.goto("/system");
  await signIn(page);
  return sent;
}

function chart(page: Page, caption: string) {
  return page.locator("main.system figure").filter({
    has: page.getByText(caption, { exact: true }),
  });
}

function samplesSent(sent: string[]): URLSearchParams[] {
  return sent
    .filter((request) => request.startsWith("/api/v1/admin/samples?"))
    .map((request) => new URLSearchParams(request.slice(request.indexOf("?") + 1)));
}

function statusSent(sent: string[]): number {
  return sent.filter((request) => request === "/api/v1/admin/status").length;
}

function range(params: URLSearchParams | undefined): { since: number; until: number } {
  return {
    since: Date.parse(params?.get("since") ?? ""),
    until: Date.parse(params?.get("until") ?? ""),
  };
}

test("24h の標本を、仕組み・種類ごとの小さなグラフと、保存容量・メモリのグラフで出し、欠けた区間はつながない", async ({
  page,
}) => {
  const server = admin();
  // 6 時間前から 10 分ごと。2 時間前の 1 つだけ欠ける。あとから出てきた仕組み（page-article）は 30 分前から出てくる
  for (let minutes = 360; minutes >= 10; minutes -= 10) {
    if (minutes === 120) continue;
    server.addAdminSample(NOW - minutes * MINUTE, {
      backlogs: [
        backlog("feed-fetch", minutes),
        ...(minutes <= 30 ? [backlog("page-article", 1)] : []),
      ],
    });
  }
  const sent = await open(page, server);

  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByRole("button", { name: "24h" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // 2 時間前の欠けで、線が 2 本に分かれる
  await expect(chart(page, "feed-fetch").locator("path.line")).toHaveCount(2);
  // 新しい仕組みは、出てきてからの 3 点だけを描く
  await expect(chart(page, "page-article").locator("path.line")).toHaveCount(1);
  await expect(chart(page, "fetch-feed").locator(".legend li")).toHaveText(["Due", "Retry due"]);
  await expect(chart(page, "Storage").locator(".legend li")).toHaveText([
    "Used",
    "Limit",
    "Database file",
  ]);
  await expect(chart(page, "Memory").locator(".legend li")).toHaveText(["RSS", "Heap used"]);

  // 期間の端は、開いたときに 1 回だけ決める（今から 24 時間前から、今まで）
  expect(samplesSent(sent)).toHaveLength(1);
  const opened = range(samplesSent(sent)[0]);
  expect(opened.until - opened.since).toBe(24 * 60 * MINUTE);
  expect(Math.abs(opened.until - NOW)).toBeLessThan(10_000);

  // キーボードで指すと、その時刻のすべての線の値を出し、読み上げる値にもする
  const memory = chart(page, "Memory").getByRole("slider", { name: "Memory" });
  await memory.focus();
  await page.keyboard.press("End");
  const tooltip = chart(page, "Memory").locator(".tooltip");
  await expect(tooltip).toContainText("190.7MB");
  await expect(tooltip).toContainText("RSS");
  await expect(tooltip).toContainText("85.8MB");
  await expect(memory).toHaveAttribute("aria-valuetext", /RSS 190\.7MB、Heap used 85\.8MB/);
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);

  // マウスで線の上を指すと出し、外れると消す
  const box = await memory.boundingBox();
  if (box === null) throw new Error("グラフが描かれていない");
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
  await expect(tooltip).toContainText("RSS");
  await page.mouse.move(box.x + box.width / 2, box.y - 200);
  await expect(tooltip).toHaveCount(0);
});

test.describe("タッチ", () => {
  test.use({ hasTouch: true });

  test("タップすると、離したあとも値を出したままにし、ほかの場所をタップすると消す", async ({
    page,
  }) => {
    const server = admin();
    for (let minutes = 60; minutes >= 10; minutes -= 10) {
      server.addAdminSample(NOW - minutes * MINUTE);
    }
    await open(page, server);
    const memory = chart(page, "Memory").getByRole("slider", { name: "Memory" });
    await expect(chart(page, "Memory").locator("path.line")).toHaveCount(2);
    await memory.tap({ position: { x: 200, y: 60 } });
    const tooltip = chart(page, "Memory").locator(".tooltip");
    await expect(tooltip).toContainText("RSS");
    await page.waitForTimeout(300);
    await expect(tooltip).toContainText("RSS");
    await page.getByRole("heading", { level: 1 }).tap();
    await expect(tooltip).toHaveCount(0);
  });
});

test("期間を選ぶと、その端で読み直し、sendo が間引いても時刻の軸が正しい", async ({ page }) => {
  const server = admin();
  // 7 日の間、10 分ごと（区切りが 1,000 を超えるので、sendo は 20 分に間引く）
  for (let at = NOW - 7 * 24 * 60 * MINUTE; at < NOW; at += 10 * MINUTE) {
    server.addAdminSample(at);
  }
  const sent = await open(page, server);
  const history = page.getByRole("region", { name: "History" });
  await expect(chart(page, "Memory").locator("path.line")).toHaveCount(2);

  await history.getByRole("button", { name: "7d" }).click();
  await expect(history.getByRole("button", { name: "7d" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => samplesSent(sent).length).toBe(2);
  const selected = range(samplesSent(sent)[1]);
  expect(selected.until - selected.since).toBe(7 * 24 * 60 * MINUTE);
  // 間引いた標本も、隣り合う区切りなので 1 本の線のまま。軸は日付になる
  const lines = chart(page, "Memory").locator("path.line");
  await expect(lines).toHaveCount(2);
  await expect(chart(page, "Memory").locator("svg text.time-tick").first()).toHaveText("10/25");
  // 横の軸は sendo が返した期間。いちばん古い標本（期間の始まりちょうど）は、線の左端に来る
  const start = (await lines.first().getAttribute("d"))?.match(/^M([\d.]+),/)?.[1];
  expect(Number(start)).toBeCloseTo(PLOT_LEFT, 0);

  // 今の期間を選び直しても、読み直さない
  await history.getByRole("button", { name: "7d" }).click();
  await barrier(page);
  expect(samplesSent(sent)).toHaveLength(2);
});

test("期間を変えたら、前の期間の遅れた答えは使わない", async ({ page }) => {
  const server = admin();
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
  // グラフ（History の最初の区画）が読み込み中。実行の記録の区画も、答えが届くまでは読み込み中と出る
  await expect(history.getByRole("status").first()).toHaveText("読み込んでいます…");

  // 24h の答えが遅れている間に 7d を選ぶ。7d の答えが先に届く
  server.addAdminSample(NOW - 60 * MINUTE, { backlogs: [backlog("tag-judge", 1)] });
  await history.getByRole("button", { name: "7d" }).click();
  await expect(chart(page, "tag-judge")).toBeVisible();
  // 遅れた 24h の答え（中身が違う）を、偽の sendo が返し終えてから確かめる
  server.adminSamples.length = 0;
  server.addAdminSample(NOW - 60 * MINUTE, { backlogs: [backlog("tag-rejudge", 1)] });
  // 画面は前の求めを中断しているので、応答は画面に届かない。偽の sendo が答え終えたことで待つ
  releaseFirst();
  await expect
    .poll(
      () => server.requests.filter((request) => request.startsWith("GET /admin/samples")).length,
    )
    .toBe(2);
  await barrier(page);
  await expect(chart(page, "tag-judge")).toBeVisible();
  await expect(chart(page, "tag-rejudge")).toHaveCount(0);
});

for (const status of [500, 404]) {
  test(`標本がなければその旨を出し、読めなければ（${status}）Retry で同じ端のまま読み直す`, async ({
    page,
  }) => {
    const server = admin();
    server.adminSamplesFailures = { status, count: 1 };
    const sent = await open(page, server);
    const history = page.getByRole("region", { name: "History" });
    await expect(history.getByRole("alert")).toBeVisible();
    // 画面全体は替えない
    await expect(page.getByText("この画面は管理者だけが見られます。")).toHaveCount(0);

    await page.clock.runFor(60_000);
    await history.getByRole("button", { name: "Retry" }).click();
    await expect(history).toContainText("この期間の標本はまだありません。");
    const [first, retried] = samplesSent(sent);
    expect(retried?.get("since")).toBe(first?.get("since"));
    expect(retried?.get("until")).toBe(first?.get("until"));
  });
}

for (const [status, code, message] of [
  [403, "admin_required", "この画面は管理者だけが見られます。"],
] as const) {
  test(`標本の読み込みが ${status} なら、画面全体を替え、今の状態の読み直しも止める`, async ({
    page,
  }) => {
    const server = admin();
    await routeFakeSendo(page.context(), server);
    // 今の状態は読めるが、標本だけが失敗する
    await page.context().route("**/api/v1/admin/samples**", (route) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify({ error: { code, message: "failed" } }),
      }),
    );
    const sent = recordAdminRequests(page);
    await page.clock.install({ time: NOW });
    await page.goto("/system");
    await signIn(page);
    const main = page.locator("main.system");
    await expect(main.getByRole("alert")).toHaveText(message);
    await expect(main.getByRole("region", { name: "History" })).toHaveCount(0);
    await barrier(page);
    // 健全性の記録（docs/decisions/system.md の 7）の読み直しも止める
    const healthSent = () =>
      sent.filter((request) => request.startsWith("/api/v1/admin/health-events")).length;
    const before = statusSent(sent);
    const healthBefore = healthSent();
    await page.clock.runFor(60_000);
    await barrier(page);
    expect(statusSent(sent)).toBe(before);
    expect(healthSent()).toBe(healthBefore);
  });
}
