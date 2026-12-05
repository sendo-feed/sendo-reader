import { expect, type Page, test } from "@playwright/test";
import { breakResponseBody, breakSyncRows, FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * Dashboard の Issues のタブ（docs/decisions/dashboard-issues.md）と、Reading と Issues のタブの分け方
 * （docs/decisions/dashboard.md の 1）。sendo の利用者の健全性の指標（GET /health）を、タブで選んでいるワークスペースの
 * 範囲で読んで出す
 */

test.use({ timezoneId: "Asia/Tokyo" });

/** 端末の今 */
const NOW = new Date("2026-12-01T12:00:00+09:00");
/** sendo が判定した時刻（2 分前） */
const JUDGED = NOW.getTime() - 2 * 60_000;
const DAY = 86_400_000;

function healthRequests(server: FakeSendo): URLSearchParams[] {
  return server.requests
    .filter((request) => request.startsWith("GET /health"))
    .map((request) => new URLSearchParams(request.split("?")[1] ?? ""));
}

function summaryCount(server: FakeSendo): number {
  return server.requests.filter((request) => request.startsWith("GET /activity/summary")).length;
}

async function open(page: Page, server: FakeSendo, path = "/") {
  await routeFakeSendo(page.context(), server);
  await page.clock.setFixedTime(NOW);
  await page.goto(path);
  await signIn(page);
}

const main = (page: Page) => page.locator("main.dashboard");
const tab = (page: Page, name: RegExp | string) =>
  main(page).getByRole("tablist", { name: "Dashboard" }).getByRole("tab", { name });
const panel = (page: Page) => main(page).getByRole("tabpanel");

interface Target {
  target: string;
  state: string;
  value: number | null;
  unit: string | null;
  description: string | null;
}

function metric(name: string, state: string, targets: Target[], extra: object = {}) {
  const worst = targets.find((target) => target.state === state);
  return {
    metric: name,
    state,
    value: worst?.value ?? null,
    unit: worst?.unit ?? null,
    judgedAt: new Date(JUDGED).toISOString(),
    description: worst?.description ?? null,
    targets,
    ...extra,
  };
}

const FAILING =
  "フィードの取得が失敗し続けています。新しい記事が届いていません。取得は週 1 回に減らしています。";
const QUIET =
  "フィードに新しい記事が長く出ていません。配信が止まったか、移転したおそれがあります。";
const LIMITED =
  "ベルの通知の一部を、上限のため送っていません。通知は 1 時間に 20 通までで、アカウントのすべてのベルを合わせて数えます。送らなかった記事も受信箱に未読で入っています。";

/** 止まった購読、記事のある古い購読、記事のない購読、上限に当たったベル */
function seed() {
  const server = new FakeSendo();
  // 記事のない購読は、判定した時刻の 45 日前に購読した
  server.now = JUDGED - 45 * DAY;
  const empty = server.subscribe({ url: "https://empty.example/feed", title: "Empty feed" });
  server.now = Date.parse("2026-11-01T00:00:00.000Z");
  const broken = server.subscribe({
    url: "https://broken.example/feed",
    title: "<script>alert(1)</script> Broken",
  });
  const old = server.subscribe({ url: "https://old.example/feed", title: "Old blog" });
  server.deliver(old.id, { title: "Last post" });
  const bell = server.addBell({ feedId: old.id, words: "Rust" });
  server.userHealth = [
    metric("subscription-fetch-failure", "critical", [
      { target: broken.id, state: "critical", value: 4560, unit: "minutes", description: FAILING },
      { target: "feed-gone", state: "warning", value: 1500, unit: "minutes", description: FAILING },
      { target: "feed-new", state: "unknown", value: null, unit: null, description: null },
    ]),
    metric("subscription-quiet", "warning", [
      { target: old.id, state: "warning", value: 120 * 1440, unit: "minutes", description: QUIET },
      { target: empty.id, state: "warning", value: 45 * 1440, unit: "minutes", description: QUIET },
      {
        target: "feed-gone",
        state: "warning",
        value: 30 * 1440,
        unit: "minutes",
        description: QUIET,
      },
    ]),
    metric("bell-limited", "warning", [
      { target: bell.id, state: "warning", value: 5, unit: "notifications", description: LIMITED },
    ]),
    metric("mystery-metric", "ok", []),
  ];
  return { server, empty, broken, old, bell };
}

test("サイドバーから Reading で開き、両方を読む。タブは URL に持ち、替えると履歴の項目を置き換え、期間は残す", async ({
  page,
}) => {
  const server = new FakeSendo();
  await open(page, server);
  // 起動したときに、サイドバーの入口の印のために 1 回読む（7）
  await expect.poll(() => healthRequests(server).length).toBe(1);
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(tab(page, "Reading")).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, /^Issues/)).toHaveAttribute("aria-selected", "false");
  const periods = main(page).getByRole("group", { name: "Period" });
  await expect(periods.getByRole("button", { name: "Today" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // 開くと、どちらのタブでも集計と指標の両方を読む。範囲の表示はタブの上に 1 つだけ
  await expect(main(page).locator(".scope")).toHaveText(/Workspaces:\s*All/);
  await expect(main(page).locator(".scope")).toHaveCount(1);
  expect(healthRequests(server)).toHaveLength(2);
  expect(summaryCount(server)).toBe(3);

  await periods.getByRole("button", { name: "7d" }).click();
  await expect(page).toHaveURL(/\/dashboard\?period=7d$/);
  const length = await page.evaluate(() => history.length);
  await tab(page, /^Issues/).click();
  await expect(page).toHaveURL(/\/dashboard\?period=7d&tab=issues$/);
  await expect(panel(page)).toContainText("All clear");
  // 期間の選択は Reading のタブの中にだけ出す。範囲の表示は Issues でもタブの上に 1 つ
  await expect(periods).toHaveCount(0);
  await expect(main(page).locator(".scope")).toHaveCount(1);
  expect(await page.evaluate(() => history.length)).toBe(length);
  // タブを替えても指標は読み直さない
  expect(healthRequests(server)).toHaveLength(2);

  // 戻るで前のタブに戻らない（置き換えたので、Dashboard の前の画面に戻る）
  await page.goBack();
  await expect(page).not.toHaveURL(/\/dashboard/);
  await page.goForward();
  await expect(page).toHaveURL(/\/dashboard\?period=7d&tab=issues$/);
  await expect(tab(page, /^Issues/)).toHaveAttribute("aria-selected", "true");
  await tab(page, "Reading").click();
  await expect(page).toHaveURL(/\/dashboard\?period=7d$/);
  await expect(periods.getByRole("button", { name: "7d" })).toHaveAttribute("aria-pressed", "true");

  // キーボードでタブを移る
  await tab(page, "Reading").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, /^Issues/)).toBeFocused();
  await expect(page).toHaveURL(/tab=issues/);
});

test("?tab=issues で Issues を、?tab=foo で Reading を出す", async ({ page }) => {
  const server = new FakeSendo();
  await open(page, server, "/dashboard?tab=issues");
  await expect(tab(page, /^Issues/)).toHaveAttribute("aria-selected", "true");
  await page.goto("/dashboard?tab=foo");
  await expect(tab(page, "Reading")).toHaveAttribute("aria-selected", "true");
  await expect(main(page).getByRole("group", { name: "Period" })).toBeVisible();
});

test("片方が届かなくても、もう片方は出す", async ({ page }) => {
  const server = new FakeSendo();
  server.onRequest = async (path) => {
    if (path === "GET /health") throw new TypeError("offline");
  };
  await open(page, server, "/dashboard?tab=issues");
  await expect(
    panel(page).getByText("Sendo に届かないため、対処の要る問題を表示できません。"),
  ).toBeVisible();
  await tab(page, "Reading").click();
  await expect(
    panel(page).getByText("この期間の読書の記録はありません。", { exact: false }),
  ).toBeVisible();

  server.onRequest = async (path) => {
    if (path === "GET /activity/summary") throw new TypeError("offline");
  };
  await tab(page, /^Issues/).click();
  await panel(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel(page)).toContainText("All clear");
});

test("タブの名前に危険と注意の指標の数を添える。unknown と知らない状態は数えない", async ({
  page,
}) => {
  const server = new FakeSendo();
  const target = (state: string): Target => ({
    target: "x",
    state,
    value: 1,
    unit: "minutes",
    description: null,
  });
  server.userHealth = [
    metric("subscription-fetch-failure", "critical", [target("critical")]),
    metric("subscription-quiet", "warning", [target("warning")]),
    metric("bell-limited", "unknown", [target("unknown")]),
    metric("mystery-metric", "surprising", []),
  ];
  await open(page, server, "/dashboard");
  const issues = tab(page, /^Issues/);
  await expect(issues).toHaveText("Issues · 2");
  await expect(issues.locator(".count")).toHaveClass(/danger/);
  await expect(issues).toHaveAccessibleName("Issues, 1 critical · 1 warning · 1 unknown · 1 other");

  // 注意だけなら黄
  server.userHealth = [metric("subscription-quiet", "warning", [target("warning")])];
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(issues).toHaveText("Issues · 1");
  await expect(issues.locator(".count")).toHaveClass(/warning/);
  await expect(issues).toHaveAccessibleName("Issues, 1 warning");

  // 危険も注意もなければ数を出さない
  server.userHealth = [metric("bell-limited", "unknown", [target("unknown")])];
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(issues).toHaveText("Issues");
  await expect(issues).toHaveAccessibleName("Issues");
});

test("結論の行、指標ごとのカード、Subscriptions と Bells の区画の行を出す", async ({ page }) => {
  const { server } = seed();
  await open(page, server, "/dashboard?tab=issues");
  const content = panel(page);

  // 結論の行（Health と同じ書き方と色）と、判定した時刻を 1 つだけ
  await expect(content.locator(".conclusion")).toHaveText("1 critical · 2 warnings");
  await expect(content.locator(".conclusion")).toHaveClass(/danger/);
  await expect(content.locator(".judged")).toHaveText(/^Judged\s+2m$/);
  await expect(content.getByText(/^Judged/)).toHaveCount(1);

  // カード：呼び名、状態、値、補足。知らない指標は文字のまま出し、押せない
  const cards = content.locator(".metrics li");
  await expect(cards.locator(".name")).toHaveText([
    "Fetch failures",
    "Quiet subscriptions",
    "Limited bells",
    "mystery-metric",
  ]);
  await expect(cards.locator(".value")).toHaveText(["3d 4h", "120d", "5 notifications", "—"]);
  await expect(cards.nth(0).locator(".detail")).toHaveText(
    "<script>alert(1)</script> Broken, Not synced · 1 unknown",
  );
  await expect(cards.nth(1).locator(".detail")).toHaveText("Old blog, Empty feed, Not synced");
  await expect(cards.nth(2).locator(".detail")).toHaveText("Old blog · Rust");
  await expect(cards.nth(0).getByRole("button")).toHaveCount(1);
  await expect(cards.nth(3).getByRole("button")).toHaveCount(0);

  // 区画の見出しと、sendo の説明の文（同じ文は 1 つに）
  const failures = content.locator("section.metric-section", {
    has: page.getByRole("heading", { name: "Fetch failures" }),
  });
  const quiet = content.locator("section.metric-section", {
    has: page.getByRole("heading", { name: "Quiet subscriptions" }),
  });
  const bells = content.locator("section.metric-section", {
    has: page.getByRole("heading", { name: "Limited bells" }),
  });
  await expect(content.getByRole("heading", { name: "Subscriptions", level: 3 })).toBeVisible();
  await expect(content.getByRole("heading", { name: "Bells", level: 3 })).toBeVisible();
  await expect(content.getByRole("heading", { name: "mystery-metric" })).toHaveCount(0);
  await expect(failures.locator(".description")).toHaveText([FAILING]);
  await expect(quiet.locator(".description")).toHaveText([QUIET]);

  // 止まった購読：名前はプレーンテキストのまま、状態、失敗が続いた長さ
  const failureRows = failures.locator(".rows li");
  await expect(failureRows).toHaveCount(2);
  await expect(failureRows.nth(0).locator(".row-name")).toHaveText(
    "<script>alert(1)</script> Broken",
  );
  await expect(failureRows.nth(0).locator(".row-meta")).toHaveText(/Critical\s+Failing 3d 4h/);
  await expect(failureRows.nth(1).locator(".row-name")).toHaveText(
    "この購読は、まだ手元にありません。",
  );
  await expect(failureRows.nth(1).locator(".row-meta")).toHaveText(/Warning\s+Failing 1d 1h/);
  await expect(failures.getByText("ほかに 1 件は、まだ判定できません。")).toBeVisible();

  // 長く記事のない購読：記事がある購読は最後の記事から、記事のない購読はそう出す
  const quietRows = quiet.locator(".rows li");
  await expect(quietRows.nth(0)).toContainText("Old blog");
  await expect(quietRows.nth(0).locator(".row-meta")).toHaveText(/Warning\s+Last article 120d/);
  await expect(quietRows.nth(1)).toContainText("Empty feed");
  await expect(quietRows.nth(1).locator(".row-meta")).toHaveText(
    /Warning\s+No articles · subscribed 45d/,
  );
  // 手元にない購読は、名前の代わりの文と、状態と値だけ
  await expect(quietRows.nth(2).locator(".row-name")).toHaveText(
    "この購読は、まだ手元にありません。",
  );
  await expect(quietRows.nth(2).locator(".row-meta")).toHaveText(/Warning\s+Last article 30d/);
  // 手元にない対象の行には、操作を出さない。手元にある購読には Unsubscribe（候補がなければ Subscribe は出さない）
  await expect(failureRows.nth(1).getByRole("button")).toHaveCount(0);
  await expect(quietRows.nth(2).getByRole("button")).toHaveCount(0);
  await expect(quietRows.nth(2).getByRole("link")).toHaveCount(0);
  await expect(failureRows.nth(0).getByRole("button")).toHaveText(["Unsubscribe"]);
  await expect(quietRows.nth(0).getByRole("button")).toHaveText(["Unsubscribe"]);

  // ベル：Settings の Bells と同じ書き方と、送らなかった数
  const bellRows = bells.locator(".rows li");
  await expect(bellRows.locator(".row-name")).toHaveText(["Old blog · Rust"]);
  await expect(bellRows.locator(".row-meta")).toHaveText(/Warning\s+5 not sent/);

  await expect(content.locator(".about")).toContainText(
    "あなたの購読とベルで、対処の要る問題です。",
  );
});

test("取得に失敗した購読の行に、失敗の理由の文と移転先の候補を出す。候補の URL はリンクにしない", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.now = Date.parse("2026-11-01T00:00:00.000Z");
  const moved = server.subscribe({ url: "https://moved.example/feed", title: "Moved blog" });
  const odd = server.subscribe({ url: "https://odd.example/feed", title: "Odd feed" });
  const plain = server.subscribe({ url: "https://plain.example/feed", title: "Plain feed" });
  const code = `${"x".repeat(64)}yz`;
  server.setFeedFetchState(moved.id, {
    status: "stalled",
    lastErrorCode: "dns",
    relocationCandidate: {
      url: "https://new.example/feed.xml",
      title: "<script>alert(1)</script> New home",
      siteUrl: "https://new.example/",
    },
  });
  server.setFeedFetchState(odd.id, {
    status: "stalled",
    lastErrorCode: "network",
    relocationCandidate: { url: "https://odd2.example/feed", title: null, siteUrl: null },
  });
  // 知らない長いコードは OpenAPI の外なので、応答を替えて渡す
  breakSyncRows(server, "feeds", { [odd.id]: { lastErrorCode: code } });
  server.setFeedFetchState(plain.id, { status: "failing", lastErrorCode: null });
  const target = (id: string) => ({
    target: id,
    state: "critical",
    value: 4560,
    unit: "minutes",
    description: FAILING,
  });
  server.userHealth = [
    metric("subscription-fetch-failure", "critical", [
      target(moved.id),
      target(odd.id),
      target(plain.id),
    ]),
  ];
  await open(page, server, "/dashboard?tab=issues");
  const rows = panel(page).locator("section.metric-section .rows li");
  await expect(rows).toHaveCount(3);

  // 決定の表の文と、候補のタイトル（プレーンテキスト）と URL
  await expect(rows.nth(0).locator(".row-reason")).toHaveText(
    "サイトの名前が見つかりません。ドメインが切れたおそれがあります。",
  );
  await expect(rows.nth(0).locator(".candidate-title")).toHaveText(
    "<script>alert(1)</script> New home",
  );
  await expect(rows.nth(0).locator(".candidate-url")).toHaveText("https://new.example/feed.xml");
  await expect(rows.nth(0).getByRole("link")).toHaveCount(0);

  // 知らないコードは文字のまま 64 文字で切り、タイトルのない候補は URL だけ
  await expect(rows.nth(1).locator(".row-reason")).toHaveText(
    `取得に失敗しました（${"x".repeat(64)}…）。`,
  );
  await expect(rows.nth(1).locator(".candidate-title")).toHaveCount(0);
  await expect(rows.nth(1).locator(".candidate-url")).toHaveText("https://odd2.example/feed");

  // 理由のコードも候補もなければ、どちらも出さない
  await expect(rows.nth(2).locator(".row-name")).toHaveText("Plain feed");
  await expect(rows.nth(2).locator(".row-reason")).toHaveCount(0);
  await expect(rows.nth(2).locator(".row-candidate")).toHaveCount(0);
});

test("カードを押すと、その見出しまで送って焦点を移す。URL と履歴は変えない", async ({ page }) => {
  const { server } = seed();
  await page.setViewportSize({ width: 390, height: 600 });
  await open(page, server, "/dashboard?tab=issues");
  const content = panel(page);
  await expect(content.locator(".metrics li")).toHaveCount(4);
  const url = page.url();
  const length = await page.evaluate(() => history.length);
  await content.locator(".metrics li").nth(2).getByRole("button").click();
  const heading = content.getByRole("heading", { name: "Limited bells" });
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => history.length)).toBe(length);
});

test("行も unknown もない見出しには「問題はありません。」、指標がなければその文を出す", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.userHealth = [
    metric("subscription-fetch-failure", "ok", []),
    metric("bell-limited", "ok", []),
  ];
  await open(page, server, "/dashboard?tab=issues");
  await expect(panel(page).locator(".conclusion")).toHaveText("All clear");
  await expect(panel(page).locator(".conclusion")).toHaveClass(/success/);
  await expect(panel(page).getByText("問題はありません。")).toHaveCount(2);
  await expect(panel(page).getByRole("heading", { name: "Quiet subscriptions" })).toHaveCount(0);

  server.userHealth = [];
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(panel(page).getByText("対処の要る問題はありません。")).toBeVisible();
  await expect(panel(page).locator(".conclusion")).toHaveCount(0);
});

test("ワークスペースを選ぶと範囲の ID を付けて読み、All では付けない。0 件選択では読まない", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const work = server.createWorkspace("Public");
  server.createWorkspace("Personal");
  await open(page, server);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const choice = nav.getByRole("button", { name: /^Workspaces:/ });
  const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
  await choice.click();
  await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page.goto("/dashboard?tab=issues");
  await expect(main(page).locator(".scope")).toHaveText(/Workspaces:\s*Public/);
  await expect(panel(page)).toContainText("All clear");
  expect(healthRequests(server).at(-1)?.get("workspaceIds")).toBe(work.id);

  await choice.click();
  await dialog.getByRole("button", { name: "All workspaces", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(main(page).locator(".scope")).toHaveText(/Workspaces:\s*All/);
  await expect.poll(() => healthRequests(server).at(-1)?.has("workspaceIds")).toBe(false);

  await choice.click();
  await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(main(page).locator(".scope")).toHaveText(/Workspaces:\s*Public/);
  const before = healthRequests(server).length;
  await choice.click();
  await dialog.getByRole("button", { name: "Clear selection", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(main(page).getByText("ワークスペースを選んでいません。")).toBeVisible();
  await expect(panel(page).locator(".conclusion")).toHaveCount(0);
  expect(healthRequests(server)).toHaveLength(before);
});

test("購読を移す操作が残っている間は読まず、送り終えたら読む", async ({ page }) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const work = server.createWorkspace("Public");
  const home = server.createWorkspace("Personal");
  const feed = server.subscribe({
    url: "https://blog.example/feed",
    title: "Blog",
    workspaceId: home.id,
  });
  await open(page, server, "/manage");
  // 起動したときに、サイドバーの入口の印のために 1 回読む（7）
  await expect.poll(() => healthRequests(server).length).toBe(1);
  server.onRequest = async (path) => {
    if (path.startsWith("PATCH /feeds/")) throw new TypeError("offline");
  };
  const manage = page.getByRole("main");
  await manage.getByRole("button", { name: "Feed options: Blog" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Move to workspace…" }).click();
  await dialog.getByLabel("Workspace", { exact: true }).selectOption({ label: "Public" });
  await dialog.getByRole("button", { name: "Move feed", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await tab(page, /^Issues/).click();
  await expect(
    panel(page).getByText("Sendo に届かないため、対処の要る問題を表示できません。"),
  ).toBeVisible();
  expect(healthRequests(server)).toHaveLength(1);

  server.onRequest = null;
  await panel(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel(page)).toContainText("All clear");
  expect(server.feeds.get(feed.id)?.workspaceId).toBe(work.id);
  // Dashboard の読み込みのほか、印は Dashboard を開いている間は読まない
  expect(healthRequests(server)).toHaveLength(2);
});

test("400 はその文、401 はログインし直す表示、形の違う答えは届かないときと同じに出す", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.userHealthStatus = 400;
  await open(page, server, "/dashboard?tab=issues");
  await expect(panel(page).getByText("対処の要る問題を調べられませんでした。")).toBeVisible();

  server.userHealthStatus = 401;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(panel(page).getByRole("button", { name: "Sign in again" })).toBeVisible();

  server.userHealthStatus = null;
  breakResponseBody(server, "GET /health", () => ({ health: {}, workspaces: null }));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(
    panel(page).getByText("Sendo に届かないため、対処の要る問題を表示できません。"),
  ).toBeVisible();
});

test("指標の API のない sendo（404）では Issues のタブごと出さず、?tab=issues を履歴を足さずに外す", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.userHealthSupported = false;
  await open(page, server, "/dashboard?period=7d&tab=issues");
  await expect(page).toHaveURL(/\/dashboard\?period=7d$/);
  await expect(tab(page, "Reading")).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, /^Issues/)).toHaveCount(0);
  await expect(main(page).getByRole("group", { name: "Period" })).toBeVisible();
  // Dashboard を開いている間は読み直さない
  const count = healthRequests(server).length;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => summaryCount(server)).toBe(6);
  expect(healthRequests(server)).toHaveLength(count);
});

test("Issues のタブに焦点があるときに 404 を受けたら、焦点を Reading のタブに移す", async ({
  page,
}) => {
  const server = new FakeSendo();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.onRequest = async (path) => {
    if (path === "GET /health") await held;
  };
  await open(page, server, "/dashboard");
  await tab(page, /^Issues/).click();
  await expect(tab(page, /^Issues/)).toBeFocused();
  server.userHealthSupported = false;
  release();
  await expect(tab(page, /^Issues/)).toHaveCount(0);
  await expect(tab(page, "Reading")).toBeFocused();
  await expect(page).toHaveURL(/\/dashboard$/);
});

/** 移転先の候補を持つ止まった購読（ワークスペースの範囲を選んだ端末で出す） */
function relocated(options: { workspace: boolean }) {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  server.defaultWorkspaceOnSubscribe = true;
  const work = server.createWorkspace("Public");
  const home = server.createWorkspace("Personal");
  server.setDefaultWorkspace(home.id);
  server.now = Date.parse("2026-11-01T00:00:00.000Z");
  const moved = server.subscribe({
    url: "https://moved.example/feed",
    title: "Moved blog",
    workspaceId: options.workspace ? work.id : null,
  });
  server.setFeedFetchState(moved.id, {
    status: "stalled",
    lastErrorCode: "gone",
    relocationCandidate: {
      url: "https://new.example/feed.xml",
      title: "New home",
      siteUrl: "https://new.example/",
    },
  });
  server.fetchable.set("https://new.example/feed.xml", "New home");
  server.userHealth = [
    metric("subscription-fetch-failure", "critical", [
      { target: moved.id, state: "critical", value: 4560, unit: "minutes", description: FAILING },
    ]),
  ];
  return { server, work, home, moved };
}

async function selectOnly(page: Page, name: string) {
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  await nav.getByRole("button", { name: /^Workspaces:/ }).click();
  const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
  await dialog.getByRole("button", { name: `Only ${name}`, exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
}

const issueRow = (page: Page, name: string) =>
  panel(page).locator("section.metric-section .rows li").filter({ hasText: name });

test("Subscribe は、待っている間の表示を出し、候補を元の購読と同じワークスペースに足して読み直す。元の購読はやめない", async ({
  page,
}) => {
  const { server, work, moved } = relocated({ workspace: true });
  await open(page, server);
  await selectOnly(page, "Public");
  await page.goto("/dashboard?tab=issues");
  const row = issueRow(page, "Moved blog");
  await expect(row.locator(".candidate-url")).toHaveText("https://new.example/feed.xml");
  const before = healthRequests(server).length;

  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.onRequest = async (path) => {
    if (path === "POST /feeds") await gate;
  };
  await row.getByRole("button", { name: "Subscribe: Moved blog", exact: true }).click();
  await expect(
    row.getByRole("button", { name: "Subscribing…: Moved blog", exact: true }),
  ).toBeDisabled();
  await expect(row.getByRole("status")).toHaveText("購読しています…");
  release();

  await expect(row.getByText("Subscribed", { exact: true })).toBeVisible();
  await expect(row.getByRole("status")).toHaveText("購読しました。");
  await expect(row.getByRole("button", { name: /^Subscribe/ })).toHaveCount(0);
  expect(server.subscribeRequests.at(-1)).toMatchObject({
    url: "https://new.example/feed.xml",
    folderId: null,
    workspaceId: work.id,
  });
  const added = [...server.feeds.values()].find(
    (feed) => feed.url === "https://new.example/feed.xml",
  );
  expect(added?.workspaceId).toBe(work.id);
  // 元の購読はやめない
  expect(server.feeds.get(moved.id)?.deletedAt).toBeNull();
  await expect.poll(() => healthRequests(server).length).toBe(before + 1);
  await expect(row.locator(".row-name")).toHaveText("Moved blog");
});

test("元の購読が未割り当てなら、所属を指定せずに足す（sendo のデフォルトに入る）", async ({
  page,
}) => {
  const { server, home } = relocated({ workspace: false });
  await open(page, server, "/dashboard?tab=issues");
  const row = issueRow(page, "Moved blog");
  await row.getByRole("button", { name: "Subscribe: Moved blog", exact: true }).click();
  await expect(row.getByText("Subscribed", { exact: true })).toBeVisible();
  await expect(row.getByRole("status")).toHaveText("購読しました。");
  const body = server.subscribeRequests.at(-1);
  expect(body).toMatchObject({ url: "https://new.example/feed.xml" });
  expect(body).not.toHaveProperty("workspaceId");
  const added = [...server.feeds.values()].find(
    (feed) => feed.url === "https://new.example/feed.xml",
  );
  expect(added?.workspaceId).toBe(home.id);
});

test("所属先の省略に対応していない sendo では、未割り当ての購読の候補を足さずに行に失敗の文を出す", async ({
  page,
}) => {
  const { server } = relocated({ workspace: false });
  server.defaultWorkspaceOnSubscribe = false;
  await open(page, server, "/dashboard?tab=issues");
  const row = issueRow(page, "Moved blog");
  const requests = server.subscribeRequests.length;
  await row.getByRole("button", { name: "Subscribe: Moved blog", exact: true }).click();
  await expect(row.getByRole("alert")).not.toBeEmpty();
  await expect(row.getByText("Subscribed", { exact: true })).toHaveCount(0);
  expect(server.subscribeRequests).toHaveLength(requests);
});

test("足した購読の実際の所属が今の範囲の外なら知らせる", async ({ page }) => {
  const { server, home } = relocated({ workspace: true });
  await open(page, server);
  await selectOnly(page, "Public");
  await page.goto("/dashboard?tab=issues");
  const row = issueRow(page, "Moved blog");
  await expect(
    row.getByRole("button", { name: "Subscribe: Moved blog", exact: true }),
  ).toBeVisible();
  // ほかの端末が、候補を Personal で購読していた（sendo は今の購読を返す）
  server.subscribe({ url: "https://new.example/feed.xml", workspaceId: home.id });
  await row.getByRole("button", { name: "Subscribe: Moved blog", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("購読しました。追加先は現在の閲覧範囲外です。");
  await expect(row.getByText("Subscribed", { exact: true })).toBeVisible();
});

test("候補の URL と同じ URL の購読が手元にあれば、はじめから Subscribed", async ({ page }) => {
  const { server, work } = relocated({ workspace: true });
  server.subscribe({ url: "https://new.example/feed.xml", workspaceId: work.id });
  await open(page, server, "/dashboard?tab=issues");
  const row = issueRow(page, "Moved blog");
  await expect(row.getByText("Subscribed", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: /^Subscribe/ })).toHaveCount(0);
});

test("オフラインで Subscribe を押すと、行に失敗の文が出て、購読は増えない", async ({ page }) => {
  const { server } = relocated({ workspace: true });
  await open(page, server, "/dashboard?tab=issues");
  const row = issueRow(page, "Moved blog");
  const count = server.feeds.size;
  server.onRequest = async (path) => {
    if (path === "POST /feeds") throw new TypeError("offline");
  };
  await row.getByRole("button", { name: "Subscribe: Moved blog", exact: true }).click();
  await expect(row.getByRole("alert")).not.toBeEmpty();
  await expect(
    row.getByRole("button", { name: "Subscribe: Moved blog", exact: true }),
  ).toBeEnabled();
  expect(server.feeds.size).toBe(count);
});

test("Unsubscribe は購読の管理と同じ確かめを出し、積んだら送り終えるまで読まずに読み込み中にし、送り終えたら読み直す", async ({
  page,
}) => {
  const { server, moved } = relocated({ workspace: true });
  await open(page, server, "/dashboard?tab=issues");
  const row = issueRow(page, "Moved blog");
  await expect(row).toBeVisible();
  const before = healthRequests(server).length;
  // オフラインで押しても積む
  server.onRequest = async (path) => {
    if (path.startsWith("DELETE /feeds/")) throw new TypeError("offline");
  };
  await row.getByRole("button", { name: "Unsubscribe: Moved blog" }).click();
  const dialog = page.getByRole("dialog", { name: "Moved blog" });
  await expect(dialog).toContainText(
    "このフィードの購読をやめますか？ スターを付けた記事だけが残ります。",
  );
  await dialog.getByRole("button", { name: "Unsubscribe", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel(page).locator(".conclusion")).toHaveCount(0);
  await expect(
    panel(page).getByText("Sendo に届かないため、対処の要る問題を表示できません。"),
  ).toBeVisible();
  expect(healthRequests(server)).toHaveLength(before);
  expect(server.feeds.get(moved.id)?.deletedAt).toBeNull();

  // つながって送り終えたら読み直す
  server.onRequest = null;
  server.userHealth = [metric("subscription-fetch-failure", "ok", [])];
  await panel(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel(page)).toContainText("All clear");
  expect(server.feeds.get(moved.id)?.deletedAt).not.toBeNull();
  expect(healthRequests(server)).toHaveLength(before + 1);
});

test("Open site はサイトの URL を新しいタブで開くリンクにし、http ／ https でなければ出さない", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.now = Date.parse("2026-11-01T00:00:00.000Z");
  const site = server.subscribe({ url: "https://site.example/feed", title: "Site blog" });
  const bad = server.subscribe({ url: "https://bad.example/feed", title: "Bad blog" });
  const none = server.subscribe({ url: "https://none.example/feed", title: "No site" });
  (server.feeds.get(site.id) as { siteUrl: string | null }).siteUrl = "https://site.example/";
  (server.feeds.get(bad.id) as { siteUrl: string | null }).siteUrl = "javascript:alert(1)";
  const quiet = (id: string) => ({
    target: id,
    state: "warning",
    value: 120 * 1440,
    unit: "minutes",
    description: QUIET,
  });
  server.userHealth = [
    metric("subscription-quiet", "warning", [quiet(site.id), quiet(bad.id), quiet(none.id)]),
  ];
  await open(page, server, "/dashboard?tab=issues");
  const link = issueRow(page, "Site blog").getByRole("link", { name: "Open site: Site blog" });
  await expect(link).toHaveAttribute("href", "https://site.example/");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await expect(
    issueRow(page, "Site blog").getByRole("button", { name: /^Unsubscribe/ }),
  ).toBeVisible();
  await expect(issueRow(page, "Bad blog").getByRole("link")).toHaveCount(0);
  await expect(issueRow(page, "No site").getByRole("link")).toHaveCount(0);

  // 開いても、閲覧の記録に積まない
  await page
    .context()
    .route("https://site.example/**", (route) => route.fulfill({ status: 200, body: "site" }));
  const popup = page.waitForEvent("popup");
  await link.click();
  await (await popup).close();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => healthRequests(server).length).toBeGreaterThan(1);
  expect(server.activityRequests.flat()).toEqual([]);
});

test("Remove bell は行をすぐ消し、外す操作を送り終えたあとに始めた読み直しの答えで、はじめて答えのとおりに戻す", async ({
  page,
}) => {
  const { server, bell } = seed();
  await open(page, server, "/dashboard?tab=issues");
  const content = panel(page);
  const bells = content.locator("section.metric-section", {
    has: page.getByRole("heading", { name: "Limited bells" }),
  });
  const card = content.getByRole("button", { name: /Limited bells/ });
  await expect(bells.locator(".rows li")).toHaveCount(1);
  await expect(card.locator(".detail")).toHaveText("Old blog · Rust");
  const before = healthRequests(server).length;

  // 外す操作は届かない
  server.onRequest = async (path) => {
    if (/^(POST|PUT|PATCH|DELETE) \/bells/.test(path)) throw new TypeError("offline");
  };
  await bells.getByRole("button", { name: "Remove bell: Old blog · Rust" }).click();
  await expect(bells.locator(".rows li")).toHaveCount(0);
  await expect(bells).toContainText("外したベルの反映を待っています。");
  await expect(bells).not.toContainText("問題はありません。");
  await expect(card.locator(".detail")).toBeEmpty();
  // カードの状態と値、結論の行、タブの数は答えのまま
  await expect(card.locator(".state")).toHaveText(/Warning\s+5 notifications/);
  await expect(content.locator(".conclusion")).toHaveText("1 critical · 2 warnings");
  await expect(tab(page, /^Issues/)).toHaveText("Issues · 3");

  // 送り終える前に始めた読み直しの答えでも、外したベルは出さない
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => healthRequests(server).length).toBe(before + 1);
  await expect(bells.locator(".rows li")).toHaveCount(0);
  await expect(bells).toContainText("外したベルの反映を待っています。");
  await expect(bells).not.toContainText("このベルは、まだ手元にありません。");

  // 送り終えたあとに始めた読み直しが届かずに失敗しても、隠したまま
  server.onRequest = async (path) => {
    if (path.startsWith("GET /health")) throw new TypeError("offline");
  };
  await page.getByRole("button", { name: "Sync now" }).first().click();
  await expect.poll(() => server.bells.get(bell.id)?.deleted ?? false).toBe(true);
  await expect(
    content.getByText("Sendo に届かないため、対処の要る問題を表示できません。"),
  ).toBeVisible();
  await expect(bells.locator(".rows li")).toHaveCount(0);
  await expect(bells).toContainText("外したベルの反映を待っています。");

  // 次の読み直しの答えで、答えのとおりに戻る（sendo はまだ判定を変えていない）
  server.onRequest = null;
  await content.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(bells.locator(".rows li")).toHaveCount(1);
  await expect(bells.locator(".rows li .row-name")).toHaveText(
    "このベルは、まだ手元にありません。",
  );
  await expect(bells.locator(".rows li").getByRole("button")).toHaveCount(0);
  await expect(bells).not.toContainText("外したベルの反映を待っています。");
});
