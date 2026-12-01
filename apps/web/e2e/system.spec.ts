import { expect, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";

/**
 * System の画面（docs/decisions/system.md）。管理者にだけサイドバーの Manage semantic tags の下に入口を出し、sendo の今の状態を、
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

  // Manage semantic tags の下、Settings の上に、Admin のラベル付きで出す
  const links = page.locator("nav footer .links a");
  await expect(links).toHaveText([
    "Manage feeds",
    "Manage semantic tags",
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
  const body = server.defaultAdminStatus();
  body.backlogs = [
    { name: "new-mechanism", pending: 7, oldestPendingAt: null, lastProgressAt: null },
  ];
  server.adminStatus = body;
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
  const body = server.defaultAdminStatus();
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
  server.adminStatus = body;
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
  // 色は CSS のクラスで付け、言葉は必ず出す
  await expect(rows.nth(1).locator(".badge")).toHaveClass(/warning/);
  await expect(rows.nth(2).locator(".badge")).toHaveClass(/danger/);
  await expect(rows.nth(3).locator(".badge")).toHaveClass(/idle/);
  await expect(rows.nth(4).locator(".badge")).not.toHaveClass(/warning|danger|idle/);
  await expect(rows.nth(5).locator(".badge")).not.toHaveClass(/warning|danger|idle/);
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

test("Recent issues は見出しのすぐ下に、sendo が返した健全性の記録を出し、今の状態と一緒に読み直す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.adminEmails.add(USER.email);
  const at = (ms: number) => new Date(server.now - ms).toISOString();
  const event = (fields: Record<string, unknown>) => ({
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
    ...fields,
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
    // 知らない指標・状態・単位、空の対象
    event({
      metric: "storage-pressure",
      target: "",
      state: "severe",
      lastState: "severe",
      startedAt: at(5 * 3_600_000),
      worstValue: 91,
      unit: "items",
    }),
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
  await routeFakeSendo(context, server);
  await page.clock.install();
  await page.goto("/system");
  await signIn(page);

  const main = page.locator("main.system");
  const issues = main.getByRole("region", { name: "Recent issues" });
  await expect(issues).toBeVisible();
  // 見出しと説明の文のすぐ下、今の状態（集めた時刻の行と Backlogs）より上
  const order = await main.evaluate((element) =>
    [...element.querySelectorAll("h2, p.meta")].map((node) => node.textContent?.trim() ?? ""),
  );
  expect(order[0]).toBe("Recent issues");
  expect(order[1]).toMatch(/^Collected/);
  expect(order[2]).toBe("Backlogs");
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
