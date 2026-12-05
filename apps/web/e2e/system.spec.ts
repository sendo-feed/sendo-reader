import { expect, test } from "@playwright/test";
import type { components } from "../../../packages/core/src/api/schema.gen";
import {
  breakResponseBody,
  breakRows,
  FakeSendo,
  routeFakeSendo,
  signIn,
  USER,
} from "./fake-sendo";

type HealthEvent = components["schemas"]["AdminHealthEvent"];

/**
 * System の画面（docs/decisions/system.md）。管理者にだけサイドバーの Dashboard の下に入口を出し、sendo の今の状態を、
 * 見えている間だけ 15 秒ごとに読み直して出す。管理者でない（403）か古い sendo（404）なら中身を出さない
 */
function statusRequests(server: FakeSendo): number {
  return server.requests.filter((request) => request === "GET /admin/status").length;
}

test("管理者はサイドバーの入口から開き、今の状態を 15 秒ごとに読み直し、離れたら読まない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  // 画面が出した求めを、出した順に数える（偽の sendo に届くのは、横取りの処理のあとで遅れるため）
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/v1/admin/status")) sent.push(page.url());
  });
  await page.clock.install();
  await page.goto("/");
  await signIn(page);

  // Dashboard の下、Settings の上に、Admin のラベル付きで出す
  const links = page.locator("nav footer .links a");
  await expect(links).toHaveText([
    "Manage feeds",
    "Manage semantic tags",
    "Dashboard",
    /System\s*Admin/,
    "Settings",
  ]);
  const entry = page.getByRole("link", { name: "System Admin" });
  await expect(entry).toHaveAttribute("title", /Sendo の管理者だけに出ています/);
  // Settings の画面の中には出さない
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page.locator("main.settings")).toBeVisible();
  await expect(page.locator("main.settings").getByRole("link", { name: /System/ })).toHaveCount(0);
  await entry.click();
  await expect(page).toHaveURL(/\/system$/);

  const main = page.locator("main.system");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("System");
  await expect(main.locator(".lead")).toContainText("セルフホストした Sendo の管理者");
  await expect(entry).toHaveAttribute("aria-current", "page");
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
  const body: Record<string, unknown> = server.defaultAdminStatus();
  body.backlogs = [
    { name: "new-mechanism", pending: 7, oldestPendingAt: null, lastProgressAt: null },
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  await page.clock.runFor(14_000);
  await page.clock.runFor(1_000);
  await expect(backlogs.locator("tbody tr")).toHaveCount(1);
  await expect(backlogs.locator("tbody tr")).toContainText("new-mechanism");

  // 画面を離れたら、読み直さない。戻ったときの求めより前に、離れている間の求めがないことで確かめる
  await page.getByRole("link", { name: "Settings" }).first().click();
  await expect(page).toHaveURL(/\/settings$/);
  await page.clock.runFor(60_000);
  const back = page.waitForRequest((request) => request.url().endsWith("/api/v1/admin/status"));
  await page.goBack();
  await back;
  await expect(page).toHaveURL(/\/system$/);
  // 開いたとき、15 秒あと（14 秒の時点では出さない）、戻ったときの 3 回だけ
  expect(sent).toHaveLength(3);
  await expect.poll(() => statusRequests(server)).toBe(3);
});

test("Backlogs は Due と Waited と、sendo が決めた遅れの状態を出す。前の版の sendo と知らない状態も出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const at = (ms: number) => new Date(server.now - ms).toISOString();
  const row = (name: string, fields: Record<string, unknown>) => ({
    name,
    pending: 0,
    oldestPendingAt: null,
    lastProgressAt: null,
    perRunCount: null,
    waitedSince: null,
    delayAfterMinutes: 20,
    state: "idle",
    ...fields,
  });
  const body: Record<string, unknown> = server.defaultAdminStatus();
  // 集めた時刻は、偽の sendo の今の 5 秒前
  body.backlogs = [
    row("feed-fetch", {
      pending: 2,
      perRunCount: 1800,
      waitedSince: at(5_000 + 3 * 60_000),
      oldestPendingAt: at(5_000 + 3 * 60_000),
      delayAfterMinutes: 10,
      state: "on_schedule",
    }),
    row("article-search", {
      pending: 11,
      perRunCount: 10,
      waitedSince: at(5_000 + 4 * 60_000),
      state: "delay_expected",
    }),
    row("translation", {
      pending: 3,
      waitedSince: at(5_000 + 150 * 60_000),
      delayAfterMinutes: 120,
      state: "delayed",
    }),
    row("tag-judge", { lastProgressAt: at(2 * 86_400_000) }),
    row("storage-measure", { pending: 1, waitedSince: at(5_000 + 30_000), state: "paused" }),
    row("tag-rejudge", { pending: 1, waitedSince: at(5_000), state: "constructor" }),
    row("x-long", { pending: 1, state: "s".repeat(70) }),
    // 前の版の sendo（2 つの値、起点、状態を返さない）
    {
      name: "article-language",
      pending: 4,
      oldestPendingAt: at(5_000 + 80 * 60_000),
      lastProgressAt: null,
    },
    { name: "discord-fetch", pending: 2, oldestPendingAt: null, lastProgressAt: null },
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  await routeFakeSendo(context, server);
  await page.clock.install();
  await page.goto("/system");
  await signIn(page);

  const table = page.locator("main.system").getByRole("table").first();
  await expect(table.locator("thead th")).toHaveText(["Name", "Due", "Waited", "Last progress"]);
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(9);
  const cells = (index: number) => rows.nth(index).locator("th, td");
  await expect(cells(0)).toHaveText([/^feed-fetch\s*On schedule$/, "2 / 1,800", "3m / 10m", /\S/]);
  await expect(cells(1)).toHaveText([
    /^article-search\s*Delay expected$/,
    "11 / 10",
    "4m / 20m",
    "—",
  ]);
  await expect(cells(2)).toHaveText([/^translation\s*Delayed$/, "3", "2h 30m / 2h", "—"]);
  await expect(cells(3)).toHaveText([/^tag-judge\s*Idle$/, "0", "— / 20m", /\S/]);
  await expect(cells(4)).toHaveText([/^storage-measure\s*paused$/, "1", "<1m / 20m", "—"]);
  await expect(cells(5)).toHaveText([/^tag-rejudge\s*constructor$/, "1", "<1m / 20m", "—"]);
  // 知らない状態は 64 文字で切る
  await expect(rows.nth(6).locator(".badge")).toHaveText(`${"s".repeat(64)}…`);
  await expect(cells(7)).toHaveText(["article-language", "4", "1h 20m", "—"]);
  // 前の版の sendo で、いちばん古い待ちの時刻もなければ —
  await expect(cells(8)).toHaveText(["discord-fetch", "2", "—", "—"]);
  // 色は CSS のクラスで付け、言葉は必ず出す。正常（On schedule）は緑
  await expect(rows.nth(0).locator(".badge")).toHaveClass(/success/);
  await expect(rows.nth(1).locator(".badge")).toHaveClass(/warning/);
  await expect(rows.nth(2).locator(".badge")).toHaveClass(/danger/);
  await expect(rows.nth(3).locator(".badge")).toHaveClass(/idle/);
  await expect(rows.nth(4).locator(".badge")).not.toHaveClass(/warning|danger|idle|success/);
  await expect(rows.nth(5).locator(".badge")).not.toHaveClass(/warning|danger|idle|success/);
  await expect(rows.nth(7).locator(".badge")).toHaveCount(0);
  // 待ちが 0 の仕組みの Last progress は薄くする
  await expect(rows.nth(3).locator("td").last()).toHaveClass(/faded/);
  await expect(rows.nth(0).locator("td").last()).not.toHaveClass(/faded/);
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
  await expect(main.locator(".stale")).toContainText(
    "読み直せませんでした。前の値を出しています。",
  );
  await expect(main.getByRole("alert")).toContainText("sendo でうまくいきませんでした。");
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");

  // 読み直しは続き、届けば失敗の表示を消す
  await page.clock.runFor(15_000);
  await expect(main.getByRole("alert")).toHaveCount(0);

  // ログインが切れたら、前の値を残したまま、ほかの画面と同じく Sign in again を出す
  server.sessions.clear();
  await page.clock.runFor(15_000);
  // Recent issues（docs/decisions/system.md の 7）も同じ求めの失敗を出す
  await expect(main.getByRole("alert")).toHaveText([
    /ログインが切れました。/,
    /ログインが切れました。/,
  ]);
  await expect(main.getByRole("button", { name: "Sign in again" })).toHaveCount(2);
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");
});

test("管理者でなければ入口を出さず、直接開いても中身を出さない", async ({ page, context }) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  await expect(page.getByRole("link", { name: "Manage semantic tags" })).toBeVisible();
  // 起動したときに入口を出すかを聞く（GET /me）。読み込み直して、サイドバーが答えを受け取ってから確かめる
  // （ワーカーも同期の前に /me を送るので、/me の応答では、サイドバーの答えかが分からない）
  await page.reload();
  await expect(page.locator("[data-admin-entry]")).toHaveAttribute("data-admin-entry", "answered");
  await expect(page.getByRole("link", { name: /^System/ })).toHaveCount(0);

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
  await page.goto("/");
  await signIn(page);
  await expect(page.getByRole("link", { name: "Manage semantic tags" })).toBeVisible();
  // 起動したときに入口を出すかを聞く（GET /me）。読み込み直して、サイドバーが答えを受け取ってから確かめる
  // （ワーカーも同期の前に /me を送るので、/me の応答では、サイドバーの答えかが分からない）
  await page.reload();
  await expect(page.locator("[data-admin-entry]")).toHaveAttribute("data-admin-entry", "answered");
  await expect(page.getByRole("link", { name: /^System/ })).toHaveCount(0);

  await page.goto("/system");
  const main = page.locator("main.system");
  await expect(main.getByRole("alert")).toHaveText(
    "この sendo は System の画面に対応していません。",
  );
  await expect(main.getByRole("table")).toHaveCount(0);
});

test("狭い画面では、メニューの中の同じ場所に入口を出す", async ({ page, context }) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await signIn(page);
  await page.getByRole("button", { name: "Menu" }).click();
  const entry = page.getByRole("link", { name: "System Admin" });
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(page).toHaveURL(/\/system$/);
  await expect(page.locator("main.system").getByRole("heading", { level: 1 })).toHaveText("System");
});

test("開いている間に管理者になったら、画面が前に出たときに聞き直して入口を出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  await expect(page.getByRole("link", { name: "Manage semantic tags" })).toBeVisible();
  // 最初の答え（管理者でない）を受け取ってから、管理者にする
  await expect(page.locator("[data-admin-entry]")).toHaveAttribute("data-admin-entry", "answered");
  await expect(page.getByRole("link", { name: /^System/ })).toHaveCount(0);

  server.adminEmails.add(USER.email);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("link", { name: "System Admin" })).toBeVisible();
});

test("Recent issues は Health のすぐ下に、sendo が返した健全性の記録を出し、今の状態と一緒に読み直す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const at = (ms: number) => new Date(server.now - ms).toISOString();
  const event = (fields: Partial<HealthEvent>): HealthEvent => ({
    id: crypto.randomUUID(),
    metric: "backlog-delay",
    target: "feed-fetch",
    state: "critical",
    lastState: "critical",
    startedAt: at(60 * 60_000),
    lastBadAt: at(10 * 60_000),
    endedAt: null,
    worstValue: 45,
    unit: "minutes",
    description: null,
    ...fields,
  });
  const unknownState = event({
    metric: "storage-pressure",
    target: "",
    startedAt: at(5 * 3_600_000),
    worstValue: 91,
    unit: "items",
  });
  server.adminHealthEvents.push(
    // 続いている（最後は注意）
    event({ startedAt: at(40 * 60_000), lastState: "warning", worstValue: 80 }),
    // 終えた注意
    event({
      target: "article-search",
      state: "warning",
      lastState: "warning",
      startedAt: at(3 * 3_600_000),
      endedAt: at(3 * 3_600_000 - 90 * 60_000),
      worstValue: 25,
    }),
    // 知らない指標・単位、空の対象（知らない状態は、下で応答を替えて渡す）
    unknownState,
    // 値のない行
    event({
      target: "translation",
      startedAt: at(6 * 3_600_000),
      endedAt: at(5 * 3_600_000),
      worstValue: null,
      unit: null,
    }),
    // sendo の決定 12 の指標と単位（呼び名、%、MiB、1 なら単数）
    event({
      metric: "storage-usage",
      target: "",
      startedAt: at(7 * 3_600_000),
      endedAt: at(6 * 3_600_000),
      worstValue: 91,
      unit: "percent",
    }),
    event({
      metric: "memory",
      target: "",
      startedAt: at(8 * 3_600_000),
      endedAt: at(7 * 3_600_000),
      worstValue: 1600,
      unit: "mebibytes",
    }),
    event({
      metric: "job-gave-up",
      target: "extract-page",
      state: "warning",
      lastState: "warning",
      startedAt: at(9 * 3_600_000),
      endedAt: at(8 * 3_600_000),
      worstValue: 1,
      unit: "runs",
    }),
  );
  breakRows(server, "GET /admin/health-events", "events", {
    [unknownState.id]: { state: "severe", lastState: "severe" },
  });
  await routeFakeSendo(context, server);
  await page.clock.install();
  await page.goto("/system");
  await signIn(page);

  const main = page.locator("main.system");
  const issues = main.getByRole("region", { name: "Recent issues" });
  await expect(issues).toBeVisible();
  // 今の状態の時刻の行、Health のすぐ下で、Backlogs より上（docs/decisions/system.md の 8）
  const order = await main.evaluate((element) =>
    [...element.querySelectorAll("h2, p.meta")].map((node) => node.textContent?.trim() ?? ""),
  );
  expect(order.slice(0, 4)).toEqual([
    expect.stringMatching(/^Collected/),
    "Health",
    "Recent issues",
    "Backlogs",
  ]);
  expect(server.requests.find((request) => request.startsWith("GET /admin/health-events"))).toBe(
    "GET /admin/health-events?limit=20",
  );

  const table = issues.getByRole("table");
  await expect(table.locator("thead th")).toHaveText([
    "Metric",
    "Target",
    "State",
    "Started",
    "Duration",
    "Worst",
  ]);
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(7);
  const cells = (index: number) => rows.nth(index).locator("th, td");
  await expect(cells(0)).toHaveText([
    "Backlog delay",
    "feed-fetch",
    "Critical",
    /\S/,
    "Ongoing",
    "1h 20m",
  ]);
  await expect(cells(1)).toHaveText([
    "Backlog delay",
    "article-search",
    "Warning",
    /\S/,
    "1h 30m",
    "25m",
  ]);
  await expect(cells(2)).toHaveText([
    "storage-pressure",
    "—",
    "severe",
    /\S/,
    "Ongoing",
    "91 items",
  ]);
  await expect(cells(3)).toHaveText(["Backlog delay", "translation", "Critical", /\S/, "1h", "—"]);
  await expect(cells(4)).toHaveText(["Storage usage", "—", "Critical", /\S/, "1h", "91%"]);
  await expect(cells(5)).toHaveText(["Memory", "—", "Critical", /\S/, "1h", "1,600 MiB"]);
  await expect(cells(6)).toHaveText([
    "Job gave up",
    "extract-page",
    "Warning",
    /\S/,
    "1h",
    "1 run",
  ]);
  // 色は CSS のクラスで付け、言葉は必ず出す。続いている行は最後の状態の色
  await expect(rows.nth(0).locator(".badge")).toHaveClass(/danger/);
  await expect(rows.nth(0).locator(".ongoing")).toHaveClass(/warning/);
  await expect(rows.nth(1).locator(".badge")).toHaveClass(/warning/);
  await expect(rows.nth(2).locator(".badge")).not.toHaveClass(/warning|danger/);
  await expect(rows.nth(2).locator(".ongoing")).not.toHaveClass(/warning|danger/);

  // 今の状態と一緒に 15 秒ごとに読み直す。解けた記録は Ongoing でなくなる
  const first = server.adminHealthEvents[0] as Record<string, unknown>;
  first.endedAt = at(0);
  await page.clock.runFor(15_000);
  await expect(cells(0).nth(4)).not.toHaveText("Ongoing");

  // 読み直せなければ前の行を残し、次で戻る
  server.adminHealthEventsFailures = { status: 500, count: 1 };
  await page.clock.runFor(15_000);
  await expect(issues.locator(".stale")).toContainText(
    "読み直せませんでした。前の値を出しています。",
  );
  await expect(rows).toHaveCount(7);
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");
  await page.clock.runFor(15_000);
  await expect(issues.locator(".stale")).toHaveCount(0);
});

test("Recent issues は、記録がなければ空の文を出し、今の状態が読めないときも同じ場所に出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  server.adminStatusFailures = { status: 500, count: 100 };
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);
  const main = page.locator("main.system");
  const issues = main.getByRole("region", { name: "Recent issues" });
  await expect(issues).toContainText("記録された問題はありません。");
  await expect(main.getByRole("region", { name: "Backlogs" })).toHaveCount(0);
  await expect(main.getByRole("alert")).toContainText("sendo でうまくいきませんでした。");
  // 見出しの次の区画
  const order = await main.evaluate((element) =>
    [...element.querySelectorAll("h2")].map((node) => node.textContent?.trim() ?? ""),
  );
  expect(order[0]).toBe("Recent issues");
});

test("記録の API のない sendo では、Recent issues を区画ごと出さず、画面全体は替えず、読み直さない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  server.adminHealthEventsSupported = false;
  await routeFakeSendo(context, server);
  await page.clock.install();
  await page.goto("/system");
  await signIn(page);
  const main = page.locator("main.system");
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");
  await expect(main.getByRole("region", { name: "Recent issues" })).toHaveCount(0);
  await expect(main.getByRole("alert")).toHaveCount(0);
  const healthRequests = () =>
    server.requests.filter((request) => request.startsWith("GET /admin/health-events")).length;
  await expect.poll(healthRequests).toBe(1);

  // 今の状態は読み直し続け、記録は読み直さない
  await page.clock.runFor(15_000);
  await expect.poll(() => statusRequests(server)).toBe(2);
  await page.clock.runFor(15_000);
  await expect.poll(() => statusRequests(server)).toBe(3);
  expect(healthRequests()).toBe(1);
});

test("Recent issues の 403 では、画面全体を管理者だけの文にする", async ({ page, context }) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  server.adminHealthEventsFailures = { status: 403, count: 1 };
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);
  const main = page.locator("main.system");
  await expect(main.getByRole("alert")).toHaveText("この画面は管理者だけが見られます。");
  await expect(main.getByRole("table")).toHaveCount(0);
});

/** 健全性の指標ごとの今の判定の 1 つ（sendo の system-status.md の 6） */
function healthItem(server: FakeSendo, fields: Record<string, unknown>) {
  return {
    metric: "memory",
    state: "ok",
    value: null,
    unit: null,
    judgedAt: new Date(server.now - 5_000).toISOString(),
    targets: [],
    ...fields,
  };
}

test("Health は、すべて ok なら All clear と出し、10 個の指標を sendo の順に OK で出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const main = page.locator("main.system");
  const health = main.getByRole("region", { name: "Health" });
  await expect(health.locator(".conclusion")).toHaveText("All clear");
  await expect(health.locator(".conclusion")).toHaveClass(/success/);
  await expect(health.locator(".metrics > li")).toHaveCount(10);
  await expect(health.locator(".metrics .name")).toHaveText([
    "Backlog delay",
    "Storage usage",
    "Job queue delay",
    "Job gave up",
    "Job lease expired",
    "Memory",
    "Article intake",
    "Feed fetch failure",
    "External service",
    "Sampling stalled",
  ]);
  await expect(health.locator(".metrics .badge")).toHaveText(Array(10).fill("OK"));
  for (const badge of await health.locator(".metrics .badge").all()) {
    await expect(badge).toHaveClass(/success/);
  }
  // 判定した時刻が集めた時刻と同じなら、時刻を出さない
  await expect(health.getByText("Judged")).toHaveCount(0);
});

test("Health は、悪い指標を数えて結論にし、言葉と色で出す。知らない値は文字のまま", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const body: Record<string, unknown> = server.defaultAdminStatus();
  const collectedAt = body.collectedAt as string;
  body.health = [
    healthItem(server, {
      metric: "backlog-delay",
      state: "critical",
      value: 32,
      unit: "minutes",
      judgedAt: collectedAt,
      targets: [
        { target: "feed-fetch", state: "critical", value: 32, unit: "minutes" },
        { target: "translation", state: "warning", value: 9, unit: "minutes" },
        { target: "article-search", state: "warning", value: 5, unit: "minutes" },
        { target: "tag-rejudge", state: "warning", value: 1, unit: "minutes" },
        { target: "tag-judge", state: "unknown", value: null, unit: null },
      ],
    }),
    healthItem(server, {
      metric: "storage-usage",
      state: "warning",
      value: 85,
      unit: "percent",
      judgedAt: collectedAt,
    }),
    healthItem(server, {
      metric: "external-service",
      state: "ok",
      value: 0,
      unit: "requests",
      judgedAt: new Date(server.now - 4 * 60_000).toISOString(),
      targets: [{ target: "discord-api", state: "unknown", value: null, unit: null }],
    }),
    healthItem(server, { metric: "sampling-stall", state: "unknown", judgedAt: null }),
    healthItem(server, {
      metric: "disk-free",
      state: "degraded",
      value: 3,
      unit: "widgets",
      judgedAt: collectedAt,
    }),
  ];
  // 89.9% は、Health の値と同じく切り捨てて 89% と出す
  body.storage = { usedBytes: 899_000_000, limitBytes: 1_000_000_000, databaseBytes: 1 };
  breakResponseBody(server, "GET /admin/status", () => body);
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const resources = page.locator("main.system").getByRole("region", { name: "Storage and memory" });
  await expect(resources).toContainText("(89%)");
  const health = page.locator("main.system").getByRole("region", { name: "Health" });
  const conclusion = health.locator(".conclusion");
  await expect(conclusion).toHaveText("1 critical · 1 warning · 1 unknown · 1 other");
  await expect(conclusion).toHaveClass(/danger/);

  const cards = health.locator(".metrics > li");
  await expect(cards).toHaveCount(5);
  const backlog = cards.nth(0);
  await expect(backlog.locator(".badge")).toHaveText("Critical");
  await expect(backlog.locator(".badge")).toHaveClass(/danger/);
  await expect(backlog).toContainText("32m");
  await expect(backlog).toContainText("feed-fetch, translation, article-search +1 · 1 unknown");
  await expect(cards.nth(1).locator(".badge")).toHaveText("Warning");
  await expect(cards.nth(1).locator(".badge")).toHaveClass(/warning/);
  await expect(cards.nth(1)).toContainText("85%");
  // 最後の標本の判定は、判定した時刻を出す。ok でも unknown の対象の数を出す
  await expect(cards.nth(2).locator(".badge")).toHaveText("OK");
  await expect(cards.nth(2).locator(".badge")).toHaveClass(/success/);
  await expect(cards.nth(2)).toContainText("1 unknown");
  await expect(cards.nth(2)).toContainText("Judged");
  await expect(cards.nth(2).locator("time")).toHaveAttribute(
    "datetime",
    new Date(server.now - 4 * 60_000).toISOString(),
  );
  await expect(cards.nth(3).locator(".badge")).toHaveText("Unknown");
  await expect(cards.nth(3).locator(".badge")).not.toHaveClass(/success/);
  await expect(cards.nth(3)).toContainText("—");
  await expect(cards.nth(3).getByText("Judged")).toHaveCount(0);
  // 知らない指標・状態・単位は文字のまま。区画がないので押せない
  await expect(cards.nth(4).locator(".name")).toHaveText("disk-free");
  await expect(cards.nth(4).locator(".badge")).toHaveText("degraded");
  await expect(cards.nth(4).locator(".badge")).not.toHaveClass(/success/);
  await expect(cards.nth(4)).toContainText("3 widgets");
  await expect(cards.nth(4).getByRole("button")).toHaveCount(0);
});

test("Health の指標を押すと、その区画まで送って焦点を移す。URL は変えない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const main = page.locator("main.system");
  const health = main.getByRole("region", { name: "Health" });
  await expect(health.locator(".metrics > li")).toHaveCount(10);
  const url = page.url();
  for (const [name, focused] of [
    ["Backlog delay", "Backlogs"],
    ["Job queue delay", "Job queue"],
    ["Storage usage", "Storage and memory"],
    ["Memory", "Storage and memory"],
    ["Job gave up", "Job runs"],
    ["Job lease expired", "Failed runs"],
    ["Sampling stalled", /^Collected/],
  ] as const) {
    await health.getByRole("button", { name: new RegExp(`^${name}`) }).click();
    await expect(page.locator(":focus")).toHaveText(focused);
  }
  expect(page.url()).toBe(url);
  // 区画のない指標は押せない
  for (const name of ["Article intake", "Feed fetch failure", "External service"]) {
    await expect(health.getByRole("button", { name: new RegExp(`^${name}`) })).toHaveCount(0);
  }
});

test("今の判定を返さない古い sendo と、指標が 1 つもないときは Health を出さず、今の状態が読めないときも出さない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const { health: _, ...old } = server.defaultAdminStatus();
  breakResponseBody(server, "GET /admin/status", () => old);
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);
  const main = page.locator("main.system");
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");
  await expect(main.getByRole("region", { name: "Health" })).toHaveCount(0);
  await expect(main.getByRole("region", { name: "Recent issues" })).toBeVisible();

  // 指標が 1 つもなければ、区画ごと出さない（前の版の応答への差し替えを外す）
  server.breakResponses("GET /admin/status", null);
  server.adminStatus = { ...server.defaultAdminStatus(), health: [] };
  await page.reload();
  await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");
  await expect(main.getByRole("region", { name: "Health" })).toHaveCount(0);

  // 今の状態が読めないときは、時刻と表示の場所に失敗の文を出し、Health は出さない
  const failing = new FakeSendo();
  failing.adminEmails.add(USER.email);
  failing.adminStatusFailures = { status: 500, count: 100 };
  const other = await context.browser()?.newContext();
  if (other === undefined) throw new Error("no browser");
  const otherPage = await other.newPage();
  await routeFakeSendo(other, failing);
  await otherPage.goto("/system");
  await signIn(otherPage);
  const otherMain = otherPage.locator("main.system");
  await expect(otherMain.getByRole("alert").first()).toContainText(
    "sendo でうまくいきませんでした。",
  );
  await expect(otherMain.getByRole("region", { name: "Health" })).toHaveCount(0);
  await other.close();
});

test("スマートフォンの幅では、Health を 2 列に並べ、横に流れない", async ({ page, context }) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const body: Record<string, unknown> = server.defaultAdminStatus();
  body.health = [
    healthItem(server, {
      metric: "a-very-long-metric-name-that-sendo-might-add-someday-without-any-spaces",
      state: "a-very-long-state-name-without-spaces",
    }),
    ...(body.health as unknown[]),
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  await page.setViewportSize({ width: 390, height: 844 });
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const health = page.locator("main.system").getByRole("region", { name: "Health" });
  const cards = health.locator(".metrics > li");
  await expect(cards).toHaveCount(11);
  const boxes = await Promise.all([0, 1, 2].map((index) => cards.nth(index).boundingBox()));
  expect(boxes[0]?.y).toBe(boxes[1]?.y);
  expect(boxes[2]?.y).toBeGreaterThan(boxes[0]?.y ?? 0);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});

test("スマートフォンの幅で指標を押すと、移った先の見出しを上のバーの下に出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await page.setViewportSize({ width: 390, height: 844 });
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const health = page.locator("main.system").getByRole("region", { name: "Health" });
  await expect(health.locator(".metrics > li")).toHaveCount(10);
  for (const [name, heading] of [
    ["Backlog delay", "Backlogs"],
    ["Job queue delay", "Job queue"],
    ["Sampling stalled", /^Collected/],
  ] as const) {
    await health.getByRole("button", { name: new RegExp(`^${name}`) }).click();
    const focused = page.locator(":focus");
    await expect(focused).toHaveText(heading);
    // 移った先の上端が、固定したバーの下端より下にあり、その位置にあるのがバーではない
    await expect
      .poll(() =>
        page.evaluate(() => {
          const target = document.activeElement as HTMLElement;
          const bar = document.querySelector(".bar") as HTMLElement;
          const top = target.getBoundingClientRect().top;
          return top >= bar.getBoundingClientRect().bottom && top < window.innerHeight;
        }),
      )
      .toBe(true);
  }
});

test("緑の文字は、ライトとダークのどちらのテーマでも、背景との対比が 4.5:1 以上", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);
  const conclusion = page
    .locator("main.system")
    .getByRole("region", { name: "Health" })
    .locator(".conclusion");
  await expect(conclusion).toHaveText("All clear");
  for (const [scheme, green] of [
    ["light", "rgb(53, 122, 26)"],
    ["dark", "rgb(139, 209, 95)"],
  ] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // テーマが切り替わって、そのテーマの緑で出ている
    await expect(conclusion).toHaveCSS("color", green);
    const ratio = await conclusion.evaluate((element) => {
      const parse = (value: string) =>
        (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number) as [number, number, number];
      const luminance = ([r, g, b]: [number, number, number]) => {
        const channel = (c: number) => {
          const v = c / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
      };
      // 背景は、塗られている（透明でない）いちばん近い祖先の色
      let node: Element | null = element;
      let fill = "rgb(255, 255, 255)";
      while (node !== null) {
        const color = getComputedStyle(node).backgroundColor;
        if (color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) {
          fill = color;
          break;
        }
        node = node.parentElement;
      }
      const text = luminance(parse(getComputedStyle(element).color));
      const background = luminance(parse(fill));
      return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
    });
    expect(ratio, scheme).toBeGreaterThanOrEqual(4.5);
  }
  // テーマを明示したとき（OS の設定と逆でも）も、そのテーマの緑で出る
  for (const [theme, scheme, green] of [
    ["dark", "light", "rgb(139, 209, 95)"],
    ["light", "dark", "rgb(53, 122, 26)"],
  ] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await expect(conclusion).toHaveCSS("color", green);
  }
});

test("Health のカードは、どれも同じ 3 行・同じ高さで、バッジと値の位置がそろう（スマートフォンの幅）", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const body: Record<string, unknown> = server.defaultAdminStatus();
  const old = new Date(server.now - 4 * 60_000).toISOString();
  // 知っている呼び名と、知っている状態と単位の組のうち、幅を取るもの
  body.health = [
    healthItem(server, {
      metric: "backlog-delay",
      state: "critical",
      value: 3000,
      unit: "minutes",
      targets: [
        { target: "article-analysis", state: "critical", value: 3000, unit: "minutes" },
        { target: "翻訳の仕組み", state: "warning", value: 30, unit: "minutes" },
      ],
    }),
    healthItem(server, { metric: "storage-usage", state: "critical", value: 100, unit: "percent" }),
    healthItem(server, { metric: "job-queue-delay", state: "warning", value: 45, unit: "minutes" }),
    healthItem(server, { metric: "job-gave-up", state: "warning", value: 1000, unit: "runs" }),
    healthItem(server, { metric: "job-lease-expired", state: "critical", value: 12, unit: "runs" }),
    healthItem(server, { metric: "memory", state: "critical", value: 1600, unit: "mebibytes" }),
    healthItem(server, {
      metric: "article-intake",
      state: "critical",
      value: 1440,
      unit: "minutes",
    }),
    healthItem(server, {
      metric: "feed-fetch-failure",
      state: "unknown",
      value: 100,
      unit: "percent",
    }),
    healthItem(server, {
      metric: "external-service",
      state: "unknown",
      judgedAt: old,
      targets: [{ target: "claude-api", state: "unknown", value: null, unit: null }],
    }),
    healthItem(server, {
      metric: "sampling-stall",
      state: "ok",
      value: 10,
      unit: "minutes",
      judgedAt: old,
    }),
    // 知らない長い呼び名・状態・単位は、1 行で切れ、全文は title に入る
    healthItem(server, {
      metric: "a-very-long-metric-name-that-sendo-might-add-someday",
      state: "a-very-long-unknown-state-name",
      value: 123456,
      unit: "very-long-unit-name-for-testing",
    }),
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  await page.setViewportSize({ width: 390, height: 844 });
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const health = page.locator("main.system").getByRole("region", { name: "Health" });
  await expect(health.locator(".metrics > li")).toHaveCount(11);
  const layout = await health.locator(".metric").evaluateAll((cards) =>
    cards.map((card) => {
      const box = card.getBoundingClientRect();
      const part = (selector: string) => {
        const element = card.querySelector(selector) as HTMLElement;
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left - box.left,
          top: rect.top - box.top,
          right: box.right - rect.right,
          cut: element.scrollWidth > element.clientWidth,
          title: element.getAttribute("title"),
        };
      };
      return {
        height: box.height,
        name: part(".name"),
        badge: part(".badge"),
        value: part(".value"),
        detail: part(".detail"),
      };
    }),
  );
  const first = layout[0];
  if (first === undefined) throw new Error("no cards");
  for (const [index, card] of layout.entries()) {
    // どのカードも同じ高さで、バッジは 2 行目の左端、値は 2 行目の右端、補足は 3 行目に来る
    expect(card.height, `card ${index}`).toBeCloseTo(first.height, 0);
    expect(card.badge.left, `card ${index}`).toBeCloseTo(first.badge.left, 0);
    expect(card.badge.top, `card ${index}`).toBeCloseTo(first.badge.top, 0);
    expect(card.value.right, `card ${index}`).toBeCloseTo(first.value.right, 0);
    expect(card.detail.top, `card ${index}`).toBeCloseTo(first.detail.top, 0);
  }
  // 知っている呼び名と、知っている状態と単位の組は切れない
  for (const card of layout.slice(0, 10)) {
    expect(card.name.cut, card.name.title ?? "").toBe(false);
    expect(card.badge.cut, card.badge.title ?? "").toBe(false);
    expect(card.value.cut, card.value.title ?? "").toBe(false);
  }
  // 補足：対象と判定した時刻を 1 行につなぐ。なければ空の行で、title を付けない
  const cards = health.locator(".metrics > li");
  await expect(cards.nth(8).locator(".detail")).toHaveText(/^1 unknown\s+·\s+Judged\s/);
  await expect(cards.nth(1).locator(".detail")).toHaveText("");
  await expect(cards.nth(1).locator(".detail")).not.toHaveAttribute("title");
  await expect(cards.nth(1).locator(".detail")).toHaveAttribute("aria-hidden", "true");
  await expect(cards.nth(8).locator(".detail")).not.toHaveAttribute("aria-hidden");
  // 知っているカードも、3 行ともいつも全文を title に付ける
  await expect(cards.nth(5).locator(".name")).toHaveAttribute("title", "Memory");
  await expect(cards.nth(5).locator(".badge")).toHaveAttribute("title", "Critical");
  await expect(cards.nth(5).locator(".value")).toHaveAttribute("title", "1,600 MiB");
  // 知らない長い値は 1 行で切れ、title に全文が入る
  const last = layout[10];
  expect(last?.name.cut).toBe(true);
  expect(last?.name.title).toBe("a-very-long-metric-name-that-sendo-might-add-someday");
  expect(last?.value.cut).toBe(true);
  expect(last?.value.title).toBe("123,456 very-long-unit-name-for-testing");
  // 知らない長い状態は、バッジも切れ、title に全文が入る
  expect(last?.badge.cut).toBe(true);
  expect(last?.badge.title).toBe("a-very-long-unknown-state-name");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});

test("スマートフォンの幅と既定の文字の大きさで、知っている状態と単位の組は、幅を取るものでも切れない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const body: Record<string, unknown> = server.defaultAdminStatus();
  // 幅を取る状態（Unknown がいちばん広い）と、単位ごとに幅を取る値の組
  const values = [
    { metric: "memory", value: 9999, unit: "mebibytes" },
    { metric: "job-gave-up", value: 999, unit: "runs" },
    { metric: "external-service", value: 999, unit: "requests" },
    { metric: "backlog-delay", value: 1439, unit: "minutes" },
    { metric: "article-intake", value: 43199, unit: "minutes" },
    { metric: "storage-usage", value: 100, unit: "percent" },
  ];
  // unknown が値を持つのは backlog-delay（minutes）だけ（sendo の system-status.md の 12）。ほかの unknown は値が null
  body.health = [
    ...["warning", "critical", "ok"].flatMap((state) =>
      values.map((fields) => healthItem(server, { ...fields, state })),
    ),
    healthItem(server, {
      metric: "backlog-delay",
      state: "unknown",
      value: 43199,
      unit: "minutes",
    }),
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  await page.setViewportSize({ width: 390, height: 844 });
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const health = page.locator("main.system").getByRole("region", { name: "Health" });
  await expect(health.locator(".metrics > li")).toHaveCount(19);
  const cut = await health.locator(".metric").evaluateAll((cards) =>
    cards.flatMap((card) =>
      [".name", ".badge", ".value"].flatMap((selector) => {
        const element = card.querySelector(selector) as HTMLElement;
        return element.scrollWidth > element.clientWidth ? [element.textContent ?? ""] : [];
      }),
    ),
  );
  expect(cut).toEqual([]);
});

test("Health は、sendo の説明の文を、カードの並びのすぐ下に一覧で出す（対象ごと、sendo の順、文字のまま）", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const body: Record<string, unknown> = server.defaultAdminStatus();
  const search = "検索の索引が遅れています。新しい記事が検索で見つかるまでに時間がかかっています。";
  body.health = [
    healthItem(server, {
      metric: "backlog-delay",
      state: "critical",
      value: 32,
      unit: "minutes",
      description: search,
      targets: [
        {
          target: "article-search",
          state: "critical",
          value: 32,
          unit: "minutes",
          description: search,
        },
        { target: "tag-judge", state: "unknown", value: null, unit: null, description: null },
        {
          target: "translation",
          state: "warning",
          value: 9,
          unit: "minutes",
          description: "<b>翻訳</b>が遅れています。https://example.com",
        },
      ],
    }),
    healthItem(server, { metric: "memory", state: "ok", description: null }),
    healthItem(server, {
      metric: "storage-usage",
      state: "warning",
      value: 91,
      unit: "percent",
      description: "保存容量が残り少なくなっています。",
    }),
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const health = page.locator("main.system").getByRole("region", { name: "Health" });
  const rows = health.locator(".descriptions > li");
  await expect(rows).toHaveCount(3);
  await expect(rows.locator(".heading")).toHaveText([
    "Backlog delay · article-search",
    "Backlog delay · translation",
    "Storage usage",
  ]);
  await expect(rows.locator(".text")).toHaveText([
    search,
    "<b>翻訳</b>が遅れています。https://example.com",
    "保存容量が残り少なくなっています。",
  ]);
  // 文字のまま出し、要素やリンクにしない
  await expect(health.locator(".descriptions b, .descriptions a")).toHaveCount(0);
  // カードは今の 3 行のまま（説明の文を入れない）
  await expect(health.locator(".metrics")).not.toContainText("遅れています");
  // 区画の中の並び：見出し、結論、カード、説明の文の一覧、区画の説明の文
  const order = await health.evaluate((element) =>
    [...element.children].map((child) =>
      child.tagName === "H2"
        ? "h2"
        : (["conclusion", "metrics", "descriptions", "note"].find((name) =>
            child.classList.contains(name),
          ) ?? child.tagName),
    ),
  );
  expect(order).toEqual(["h2", "conclusion", "metrics", "descriptions", "note"]);
  await expect(health.locator(".note")).toContainText(
    "sendo が説明を返した指標には、何が起きていて何に響くかを、sendo の言葉で下に添えます。",
  );
  // ライブリージョンにしない
  await expect(health.locator(".descriptions")).not.toHaveAttribute("aria-live", /.*/);
  await expect(health.locator(".descriptions")).not.toHaveAttribute("role", /.*/);
});

test("Health は、説明の文のある指標と対象がないときと、説明の文を返さない古い sendo では、一覧を出さない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const body: Record<string, unknown> = server.defaultAdminStatus();
  // 既定（すべて ok で description は null）に、項目のない古い sendo の悪い指標を足す
  body.health = [
    ...(body.health as unknown[]),
    healthItem(server, {
      metric: "backlog-delay",
      state: "critical",
      value: 32,
      unit: "minutes",
      targets: [{ target: "feed-fetch", state: "critical", value: 32, unit: "minutes" }],
    }),
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  const eventId = crypto.randomUUID();
  server.adminHealthEvents.push({
    id: eventId,
    metric: "backlog-delay",
    target: "feed-fetch",
    state: "critical",
    lastState: "critical",
    startedAt: new Date(server.now - 60_000).toISOString(),
    lastBadAt: new Date(server.now - 60_000).toISOString(),
    endedAt: null,
    worstValue: 45,
    unit: "minutes",
    description: null,
  });
  // 記録も、説明の項目のない古い sendo の形で返す
  breakRows(server, "GET /admin/health-events", "events", {
    [eventId]: { description: undefined },
  });
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const main = page.locator("main.system");
  const health = main.getByRole("region", { name: "Health" });
  await expect(health.locator(".metrics > li")).toHaveCount(11);
  await expect(health.locator(".descriptions")).toHaveCount(0);
  const issues = main.getByRole("region", { name: "Recent issues" });
  await expect(issues.locator("tbody tr")).toHaveCount(1);
  await expect(issues.locator("tbody tr.description")).toHaveCount(0);
});

test("Recent issues は、説明の文のある記録のすぐ下に、6 列をまたぐ 1 つのセルの行を足す。null の記録には足さない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const at = (ms: number) => new Date(server.now - ms).toISOString();
  const event = (fields: Partial<HealthEvent>): HealthEvent => ({
    id: crypto.randomUUID(),
    metric: "backlog-delay",
    target: "article-search",
    state: "critical",
    lastState: "critical",
    startedAt: at(60_000),
    lastBadAt: at(60_000),
    endedAt: null,
    worstValue: 45,
    unit: "minutes",
    description: null,
    ...fields,
  });
  server.adminHealthEvents.push(
    event({ description: "検索の索引が遅れています。" }),
    event({ target: "translation", startedAt: at(2 * 60_000) }),
    event({
      metric: "storage-usage",
      target: "",
      startedAt: at(3 * 60_000),
      description: "<a href='https://example.com'>保存容量</a>",
    }),
  );
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const issues = page.locator("main.system").getByRole("region", { name: "Recent issues" });
  const rows = issues.locator("tbody tr");
  await expect(rows).toHaveCount(5);
  const shape = await rows.evaluateAll((elements) =>
    elements.map((row) => ({
      description: row.classList.contains("description"),
      cells: row.children.length,
      colspan: row.children[0]?.getAttribute("colspan") ?? null,
      text: row.textContent?.trim() ?? "",
    })),
  );
  expect(shape.map((row) => [row.description, row.cells, row.colspan])).toEqual([
    [false, 6, null],
    [true, 1, "6"],
    [false, 6, null],
    [false, 6, null],
    [true, 1, "6"],
  ]);
  expect(shape[0]?.text).toContain("article-search");
  expect(shape[1]?.text).toBe("検索の索引が遅れています。");
  expect(shape[2]?.text).toContain("translation");
  expect(shape[4]?.text).toBe("<a href='https://example.com'>保存容量</a>");
  await expect(issues.locator("tbody a")).toHaveCount(0);
});

test("スマートフォンの幅で、Health の説明の文の一覧と、Recent issues の説明の文が、折り返して全部読め、画面が横に流れない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const long = `${"検索の索引が遅れています。".repeat(8)}${"x".repeat(120)}`;
  const longTarget = "a-very-long-target-name-without-any-spaces-that-sendo-might-return-xx";
  const body: Record<string, unknown> = server.defaultAdminStatus();
  body.health = [
    healthItem(server, {
      metric: "backlog-delay",
      state: "critical",
      value: 32,
      unit: "minutes",
      targets: [
        { target: longTarget, state: "critical", value: 32, unit: "minutes", description: long },
      ],
    }),
  ];
  breakResponseBody(server, "GET /admin/status", () => body);
  server.adminHealthEvents.push({
    id: crypto.randomUUID(),
    metric: "backlog-delay",
    target: longTarget,
    state: "critical",
    lastState: "critical",
    startedAt: new Date(server.now - 60_000).toISOString(),
    lastBadAt: new Date(server.now - 60_000).toISOString(),
    endedAt: null,
    worstValue: 1600,
    unit: "minutes",
    description: long,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await routeFakeSendo(context, server);
  await page.goto("/system");
  await signIn(page);

  const main = page.locator("main.system");
  const health = main.getByRole("region", { name: "Health" });
  await expect(health.locator(".descriptions .text")).toHaveText(long);
  const issues = main.getByRole("region", { name: "Recent issues" });
  const text = issues.locator("tr.description p");
  await expect(text).toHaveText(long);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
  // 一覧の見出しと文は、区画の幅に収まって折り返す（切らない）
  const list = await health.locator(".descriptions").evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      fits: element.scrollWidth <= element.clientWidth,
      items: [...element.querySelectorAll(".heading, .text")].map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          inside: rect.left >= box.left && rect.right <= box.right + 0.5,
          cut: node.scrollWidth > node.clientWidth,
          lines: rect.height,
        };
      }),
    };
  });
  expect(list.fits).toBe(true);
  for (const item of list.items) {
    expect(item.inside).toBe(true);
    expect(item.cut).toBe(false);
  }
  // Recent issues の表は横に流れるが、説明の文は囲みの見えている幅で折り返す
  const recent = await issues.locator(".scroll").evaluate((element) => {
    const box = element.getBoundingClientRect();
    const paragraph = element.querySelector("tr.description p") as HTMLElement;
    const rect = paragraph.getBoundingClientRect();
    return {
      tableScrolls: element.scrollWidth > element.clientWidth,
      left: rect.left >= box.left,
      right: rect.right <= box.left + element.clientWidth + 0.5,
      cut: paragraph.scrollWidth > paragraph.clientWidth,
      wrapped: rect.height > 40,
    };
  });
  expect(recent).toEqual({
    tableScrolls: true,
    left: true,
    right: true,
    cut: false,
    wrapped: true,
  });
  // 表を横に送っても、説明の文は見えている幅に留まる
  await issues.locator(".scroll").evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  const scrolled = await issues.locator(".scroll").evaluate((element) => {
    const box = element.getBoundingClientRect();
    const rect = (element.querySelector("tr.description p") as HTMLElement).getBoundingClientRect();
    return rect.left >= box.left - 0.5 && rect.right <= box.left + element.clientWidth + 0.5;
  });
  expect(scrolled).toBe(true);
});
