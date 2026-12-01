import { expect, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";

/**
 * Dashboard の画面（docs/decisions/dashboard.md）。サイドバーの Manage semantic tags の下から開き、sendo の読書の
 * 記録の集計を、タブで選んでいるワークスペースの範囲と、端末のタイムゾーンの暦の日の期間で読んで出す
 */

// 端末のタイムゾーン。曜日 × 時は、このタイムゾーンで分かれる
test.use({ timezoneId: "Asia/Tokyo" });

/** 端末の今（2026-12-01 の昼。日本時間） */
const NOW = new Date("2026-12-01T12:00:00+09:00");
const at = (local: string) => Date.parse(`${local}+09:00`);

function summaryRequests(server: FakeSendo): URLSearchParams[] {
  return server.requests
    .filter((request) => request.startsWith("GET /activity/summary?"))
    .map((request) => new URLSearchParams(request.slice(request.indexOf("?") + 1)));
}

/** 2026-12-01 と、その 3 日前の記録を置く */
function seed() {
  const server = new FakeSendo();
  const news = server.subscribe({ url: "https://news.example/feed", title: "News" });
  const blog = server.subscribe({ url: "https://blog.example/feed", title: "Blog" });
  const long = server.deliver(news.id, { title: "Long read", url: "https://news.example/long" });
  const short = server.deliver(blog.id, { title: "Short read", url: "https://blog.example/s" });
  const linked = server.deliver(blog.id, { title: "Linked only", url: "https://blog.example/l" });
  const older = server.deliver(news.id, { title: "Older read", url: "https://news.example/o" });
  // 手元にない記事（受信箱から消えた）。元の記事を新しいタブで開く
  const gone = server.deliver(news.id, { title: "Gone article", url: "https://news.example/g" });
  server.setArticleState(long.id, { starred: true });
  server.recordView({
    articleId: long.id,
    startedAt: at("2026-12-01T09:30:00"),
    activeSeconds: 600,
    depth: 80,
  });
  server.recordView({
    articleId: short.id,
    startedAt: at("2026-12-01T22:10:00"),
    activeSeconds: 30,
    depth: 100,
  });
  server.recordLinkOpen({ articleId: linked.id, openedAt: at("2026-12-01T10:00:00") });
  server.recordView({
    articleId: gone.id,
    startedAt: at("2026-12-01T08:00:00"),
    activeSeconds: 5,
    depth: 10,
  });
  server.removeFromInbox(gone.id);
  server.recordView({
    articleId: older.id,
    startedAt: at("2026-11-28T20:00:00"),
    activeSeconds: 1200,
    depth: 50,
  });
  return { server, news, blog, long, short, linked, older, gone };
}

async function open(page: Page, server: FakeSendo, path = "/") {
  await routeFakeSendo(page.context(), server);
  await page.clock.setFixedTime(NOW);
  await page.goto(path);
  await signIn(page);
}

const main = (page: Page) => page.locator("main.dashboard");
const period = (page: Page, name: string) =>
  main(page).getByRole("group", { name: "Period" }).getByRole("button", { name, exact: true });

test("サイドバーの Manage semantic tags の下から Today で開き、合計・Articles・Feeds・When を出す", async ({
  page,
}) => {
  const { server } = seed();
  await open(page, server);

  const links = page.locator("nav footer .links a");
  await expect(links).toHaveText(["Manage feeds", "Manage semantic tags", "Dashboard", "Settings"]);
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page).toHaveTitle(/Dashboard - Sendo/);
  await expect(page.getByRole("link", { name: "Dashboard" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(main(page).getByRole("heading", { level: 1 })).toHaveText("Dashboard");
  await expect(period(page, "Today")).toHaveAttribute("aria-pressed", "true");

  // 合計（今日の分だけ。3 日前の記録は入らない）
  const totals = main(page).getByRole("definition");
  await expect(totals).toHaveText(["4", "10m", "3", "1"]);
  await expect(main(page).locator(".scope")).toHaveText(/Workspaces:\s*All/);

  // Articles：読んでいた時間の長い順。時間、どこまで読んだか、リンクの数、スター
  const articles = main(page).locator(".articles li");
  await expect(articles.locator(".title")).toHaveText([
    "Long read",
    "Short read",
    "Gone article",
    "Linked only",
  ]);
  await expect(articles.nth(0)).toContainText("News");
  await expect(articles.nth(0).locator(".meta")).toContainText(/10m\s+80%\s+0\s+links\s+Saved/);
  await expect(articles.nth(1).locator(".meta")).toContainText(/<1m\s*100%/);
  await expect(articles.nth(1)).not.toContainText("Saved");
  await expect(articles.nth(3).locator(".meta")).toContainText(/0m\s+—\s+1\s+link/);
  // 手元にない記事は、元の記事を新しいタブで開くリンク
  const external = articles.nth(2).getByRole("link");
  await expect(external).toHaveAttribute("href", "https://news.example/g");
  await expect(external).toHaveAttribute("target", "_blank");
  await expect(external).toHaveAttribute("rel", "noopener noreferrer");
  await expect(main(page).getByText("上位 20 件を出しています")).toHaveCount(0);

  // Feeds：1 位との比の横棒
  const feeds = main(page).locator(".feeds li");
  await expect(feeds.locator(".feed-name")).toHaveText(["News", "Blog"]);
  await expect(feeds.nth(1)).toContainText(/2\s+articles/);
  const width = (index: number) =>
    feeds
      .nth(index)
      .locator(".bar span")
      .evaluate((el) => (el as HTMLElement).style.width);
  expect(await width(0)).toBe("100%");
  // Blog は 30 秒、News は 605 秒
  expect(Number.parseFloat(await width(1))).toBeCloseTo(5, 1);

  // When：日本時間の火曜 9 時（UTC では 0 時）がいちばん濃い
  const cell = (weekday: number, hour: number) =>
    main(page).locator(`.when button[data-weekday="${weekday}"][data-hour="${hour}"]`);
  await expect(main(page).locator(".when button")).toHaveCount(168);
  await expect(cell(2, 9)).toHaveAttribute("data-level", "4");
  await expect(cell(2, 22)).toHaveAttribute("data-level", "1");
  await expect(cell(2, 0)).toHaveAttribute("data-level", "0");
  await expect(cell(2, 9)).toHaveAccessibleName("Tue 9:00–9:59：10m、閲覧 1 回");
  await cell(2, 9).hover();
  await expect(main(page).locator(".cell-detail")).toHaveText("Tue 9:00–9:59：10m、閲覧 1 回");
  await cell(2, 22).focus();
  await expect(main(page).locator(".cell-detail")).toHaveText("Tue 22:00–22:59：<1m、閲覧 1 回");
  await page.keyboard.press("ArrowRight");
  await expect(cell(2, 23)).toBeFocused();
  await expect(main(page).locator(".cell-detail")).toHaveText("Tue 23:00–23:59：記録なし");

  // 端末のタイムゾーンで期間を求め、曜日 × 時もそのタイムゾーンで分けてもらう
  const sent = summaryRequests(server);
  expect(sent.map((params) => params.get("groupBy"))).toEqual(["article", "feed", "weekday_hour"]);
  expect(sent[0]?.get("since")).toBe("2026-12-01T00:00:00+09:00");
  expect(sent[0]?.get("until")).toBe("2026-12-02T00:00:00+09:00");
  expect(sent[2]?.get("timeZone")).toBe("Asia/Tokyo");
});

test("期間は URL に持ち、読み込み直しても 7d のまま。記事を開いて閉じると 7d の Dashboard に戻る", async ({
  page,
}) => {
  const { server, long } = seed();
  await open(page, server);
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(main(page).locator(".articles li").first()).toContainText("Long read");

  await period(page, "7d").click();
  await expect(page).toHaveURL(/\/dashboard\?period=7d$/);
  await expect(main(page).locator(".articles li").first()).toContainText("Older read");
  await page.reload();
  await expect(period(page, "7d")).toHaveAttribute("aria-pressed", "true");
  await expect(main(page).locator(".articles li").first()).toContainText("Older read");
  const sent = summaryRequests(server);
  expect(sent.at(-1)?.get("since")).toBe("2026-11-25T00:00:00+09:00");

  // 手元にある記事は、一覧を持たない記事の画面で開く（前後の記事への移動はない）
  await main(page).getByRole("link", { name: "Long read" }).click();
  await expect(page).toHaveURL(new RegExp(`/dashboard\\?period=7d&article=${long.id}$`));
  await expect(page.getByRole("heading", { name: "Long read", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Previous", exact: true })).toHaveCount(0);
  await expect(page.locator(".article-list")).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(page).toHaveURL(new RegExp(`article=${long.id}$`));
  // Esc は履歴を 1 つ戻し、同じ期間の Dashboard に戻る
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/dashboard\?period=7d$/);
  await expect(period(page, "7d")).toHaveAttribute("aria-pressed", "true");
  await expect(main(page).locator(".articles li").first()).toContainText("Older read");

  // 閉じる操作も同じ
  await main(page).getByRole("link", { name: "Long read" }).click();
  await expect(page.getByRole("heading", { name: "Long read", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\?period=7d$/);
  await expect(main(page)).toBeVisible();

  // 戻る・進むでも URL の期間で出す
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/dashboard\?period=7d$/);
  await expect(period(page, "7d")).toHaveAttribute("aria-pressed", "true");
  await expect(main(page).locator(".articles li").first()).toContainText("Older read");

  // Today に戻すと、期間をクエリに付けない
  await period(page, "Today").click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(main(page).locator(".articles li").first()).toContainText("Long read");
});

test("ワークスペースを 1 つ選んだタブでは範囲を渡して読み、範囲の外のフィードの名前を出さない。0 件選択では読まない", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const work = server.createWorkspace("Public");
  const home = server.createWorkspace("Personal");
  const publicFeed = server.subscribe({
    url: "https://public.example/feed",
    title: "Public feed",
    workspaceId: work.id,
  });
  const hiddenFeed = server.subscribe({
    url: "https://private.example/feed",
    title: "Hidden feed",
    workspaceId: home.id,
  });
  for (const [feed, title] of [
    [publicFeed, "Public article"],
    [hiddenFeed, "Hidden article"],
  ] as const) {
    const article = server.deliver(feed.id, { title });
    server.recordView({
      articleId: article.id,
      startedAt: at("2026-12-01T09:00:00"),
      activeSeconds: 120,
      depth: 50,
    });
  }
  await open(page, server);

  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const choice = nav.getByRole("button", { name: /^Workspaces:/ });
  const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
  await choice.click();
  await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(main(page).locator(".articles li")).toHaveText([/Public article/]);
  await expect(main(page).locator(".scope")).toHaveText(/Workspaces:\s*Public/);
  await expect(main(page)).not.toContainText(/Hidden/);
  expect(summaryRequests(server).map((params) => params.get("workspaceIds"))).toEqual([
    work.id,
    work.id,
    work.id,
  ]);

  // 範囲を変えたら、前の表示を消して読み直す（All では指定しない）
  await choice.click();
  await dialog.getByRole("button", { name: "All workspaces", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(main(page).locator(".articles li")).toHaveCount(2);
  expect(summaryRequests(server).at(-1)?.has("workspaceIds")).toBe(false);

  // 0 件選択では読まずに文を出す
  await choice.click();
  await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(main(page).locator(".articles li")).toHaveText([/Public article/]);
  const before = summaryRequests(server).length;
  await choice.click();
  await dialog.getByRole("button", { name: "Clear selection", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(main(page).getByText("ワークスペースを選んでいません。")).toBeVisible();
  await expect(main(page).locator(".articles")).toHaveCount(0);
  expect(summaryRequests(server)).toHaveLength(before);
});

test("ワークスペースへ移す操作を送り終えるまで読まず、届かなければ Retry で同期してから読む", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const work = server.createWorkspace("Public");
  const home = server.createWorkspace("Personal");
  const feed = server.subscribe({
    url: "https://blog.example/feed",
    title: "Blog",
    workspaceId: home.id,
  });
  const article = server.deliver(feed.id, { title: "Blog article" });
  server.recordView({
    articleId: article.id,
    startedAt: at("2026-12-01T09:00:00"),
    activeSeconds: 120,
    depth: 50,
  });
  await open(page, server, "/manage");

  // 送れない間に、購読をワークスペースへ移す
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
  await expect(
    main(page).getByText("Sendo に届かないため、読書の記録を表示できません。"),
  ).toBeVisible();
  expect(summaryRequests(server)).toHaveLength(0);

  server.onRequest = null;
  await main(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect(main(page).locator(".articles li")).toHaveText([/Blog article/]);
  expect(server.feeds.get(feed.id)?.workspaceId).toBe(work.id);
  expect(summaryRequests(server).length).toBe(3);
});

test("集計の API のない sendo ではその文を出し、届かなければ文と Retry を出す", async ({
  page,
}) => {
  const { server } = seed();
  server.activitySummarySupported = false;
  await open(page, server, "/dashboard");
  await expect(
    main(page).getByText("この Sendo は読書の記録の集計に対応していません。"),
  ).toBeVisible();

  server.activitySummarySupported = true;
  server.onRequest = async (path) => {
    if (path === "GET /activity/summary") throw new TypeError("offline");
  };
  await period(page, "7d").click();
  await expect(
    main(page).getByText("Sendo に届かないため、読書の記録を表示できません。"),
  ).toBeVisible();
  server.onRequest = null;
  await main(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect(main(page).locator(".articles li").first()).toContainText("Older read");

  // 前の表示を残したまま、読み直せなかったことを添える
  server.onRequest = async (path) => {
    if (path === "GET /activity/summary") throw new TypeError("offline");
  };
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(
    main(page).getByText("Sendo に届かないため、読書の記録を表示できません。"),
  ).toBeVisible();
  await expect(main(page).locator(".articles li").first()).toContainText("Older read");
});

test("別のタブで別のユーザーにログインし直したあとに開くと、前の人の画面に別の人の記録を出さない", async ({
  page,
  context,
}) => {
  const { server, news } = seed();
  const other = { id: "user-b", email: "b@example.com" };
  const theirs = server.deliver(news.id, { title: "Their article" });
  server.recordView({
    articleId: theirs.id,
    startedAt: at("2026-12-01T11:00:00"),
    activeSeconds: 300,
    depth: 90,
    user: other,
  });
  await open(page, server);
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await expect(main(page).locator(".articles li").first()).toContainText("Long read");
  await expect(page.getByText(USER.email)).toBeVisible();

  // 別のタブなどで、別のアカウントでログインし直した（ブラウザのクッキーが替わった）
  const session = server.createSession(other);
  await context.addCookies([
    {
      name: "__Host-sendo_session",
      value: session,
      url: "https://localhost/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();

  // 手元をそのユーザーに替えてから、そのユーザーの記録を出す
  await expect(main(page).locator(".articles li")).toHaveText([/Their article/]);
  await expect(page.getByText(other.email)).toBeVisible();
  await expect(page.getByText(USER.email)).toHaveCount(0);
});
