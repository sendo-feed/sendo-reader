import { expect, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * サイドバーの Dashboard の入口の印（docs/decisions/dashboard-issues.md の 7）。対処の要る問題（危険と注意の指標）の
 * 数を、決まった時機に裏で GET /health を読んで出す。画面は答えを待たない
 */

test.use({ timezoneId: "Asia/Tokyo" });

const NOW = new Date("2026-12-01T12:00:00+09:00").getTime();
const MINUTE = 60_000;

function healthCount(server: FakeSendo): number {
  return server.requests.filter((request) => request.startsWith("GET /health")).length;
}

function metric(name: string, state: string) {
  return {
    metric: name,
    state,
    value: null,
    unit: null,
    judgedAt: new Date(NOW).toISOString(),
    description: null,
    targets: [],
  };
}

async function open(page: Page, server: FakeSendo, path = "/") {
  await routeFakeSendo(page.context(), server);
  await page.clock.setFixedTime(NOW);
  await page.goto(path);
  await signIn(page);
}

const nav = (page: Page) => page.getByRole("navigation", { name: "Feeds", exact: true });
/** 入口のリンク（印があると、名前に数の文が付く） */
const entry = (page: Page) => nav(page).getByRole("link", { name: /^Dashboard/ });
const badge = (page: Page) => entry(page).locator(".issues-mark");

/** 裏から前に戻る */
async function front(page: Page) {
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

test("危険と注意の数を赤で出し、注意だけなら黄。unknown と知らない状態は数えない。畳んでも出す", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.userHealth = [
    metric("subscription-fetch-failure", "critical"),
    metric("subscription-quiet", "warning"),
    metric("bell-limited", "unknown"),
    metric("mystery-metric", "degraded"),
  ];
  await open(page, server);
  await expect(badge(page)).toHaveText("2");
  await expect(badge(page)).toHaveClass(/danger/);
  await expect(entry(page)).toHaveAccessibleName("Dashboard（対処の要る問題が 2 つあります）");
  await expect(entry(page)).toHaveAttribute("title", "Dashboard（対処の要る問題が 2 つあります）");
  expect(healthCount(server)).toBe(1);

  // 畳んでも、アイコンの上に数を出す
  await nav(page).getByRole("button", { name: "Collapse sidebar" }).click();
  await expect.poll(async () => (await nav(page).boundingBox())?.width ?? 1000).toBeLessThan(80);
  await expect(badge(page)).toBeVisible();
  await expect(badge(page)).toHaveText("2");
  const box = await badge(page).boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(4);
  await nav(page).getByRole("button", { name: "Expand sidebar" }).click();

  // 15 分たって前に戻ると読み直す。注意だけなら黄
  server.userHealth = [metric("subscription-quiet", "warning"), metric("bell-limited", "unknown")];
  await page.clock.setFixedTime(NOW + 15 * MINUTE);
  await front(page);
  await expect(badge(page)).toHaveClass(/warning/);
  await expect(badge(page)).toHaveText("1");

  // 危険も注意もなければ出さない
  server.userHealth = [metric("subscription-quiet", "ok"), metric("bell-limited", "unknown")];
  await page.clock.setFixedTime(NOW + 30 * MINUTE);
  await front(page);
  await expect(badge(page)).toHaveCount(0);
  await expect(entry(page)).toHaveAccessibleName("Dashboard");
  await expect(entry(page)).toHaveAttribute("title", "Dashboard");
});

test("狭い画面では、メニューの中の入口に出し、下のバーとメニューのボタンには出さない", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.userHealth = [metric("subscription-quiet", "warning")];
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, server);
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(nav(page)).toBeVisible();
  await expect(badge(page)).toBeVisible();
  await expect(badge(page)).toHaveText("1");
  await expect(page.locator(".issues-mark")).toHaveCount(1);
});

test("前に戻ったとき、前に読み始めてからちょうど 15 分なら読み、14 分 59 秒なら読まない。online では読まない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.userHealth = [metric("subscription-quiet", "warning")];
  await open(page, server);
  await expect(badge(page)).toHaveText("1");
  expect(healthCount(server)).toBe(1);

  await page.clock.setFixedTime(NOW + 15 * MINUTE - 1000);
  await front(page);
  await context.setOffline(true);
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  // 同期など、ほかの読み込みが落ち着くのを待ってから数える
  await expect(nav(page).getByRole("button", { name: "Sync now" })).toBeVisible();
  await page.waitForTimeout(300);
  expect(healthCount(server)).toBe(1);

  await page.clock.setFixedTime(NOW + 15 * MINUTE);
  await front(page);
  await expect.poll(() => healthCount(server)).toBe(2);
});

test("sendo が答えを遅らせても、サイドバーと一覧はすぐ出て、届いたら印が付く", async ({ page }) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed", title: "Blog" });
  server.deliver(feed.id, { title: "First post" });
  server.userHealth = [metric("subscription-fetch-failure", "critical")];
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.onRequest = async (path) => {
    if (path === "GET /health") await gate;
  };
  await open(page, server);
  await expect(page.locator(".article-list .item")).toHaveCount(1);
  await expect(entry(page)).toBeVisible();
  await expect.poll(() => healthCount(server)).toBe(1);
  await expect(badge(page)).toHaveCount(0);
  release();
  await expect(badge(page)).toHaveText("1");
});

test("ワークスペースの範囲で読み、替えたら読み直す。0 件選択では読まず、印を出さない", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const work = server.createWorkspace("Public");
  server.createWorkspace("Personal");
  server.userHealth = [metric("subscription-quiet", "warning")];
  await open(page, server);
  await expect(badge(page)).toHaveText("1");
  const choice = nav(page).getByRole("button", { name: /^Workspaces:/ });
  const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });

  await choice.click();
  await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect
    .poll(() =>
      server.requests
        .filter((request) => request.startsWith("GET /health"))
        .at(-1)
        ?.includes(`workspaceIds=${work.id}`),
    )
    .toBe(true);
  await expect(badge(page)).toHaveText("1");

  const before = healthCount(server);
  await choice.click();
  await dialog.getByRole("button", { name: "Clear selection", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(badge(page)).toHaveCount(0);
  await page.clock.setFixedTime(NOW + 60 * MINUTE);
  await front(page);
  await page.waitForTimeout(300);
  expect(healthCount(server)).toBe(before);
});

test("購読をワークスペースへ移す操作を送り終えたら読む。残っている間は印を出さない", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  server.createWorkspace("Public");
  const home = server.createWorkspace("Personal");
  server.subscribe({ url: "https://blog.example/feed", title: "Blog", workspaceId: home.id });
  server.userHealth = [metric("subscription-quiet", "warning")];
  await open(page, server, "/manage");
  await expect(badge(page)).toHaveText("1");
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
  await expect(badge(page)).toHaveCount(0);
  expect(healthCount(server)).toBe(1);

  server.onRequest = null;
  await nav(page).getByRole("button", { name: "Sync now" }).click();
  await expect.poll(() => healthCount(server)).toBe(2);
  await expect(badge(page)).toHaveText("1");
});

test("届かない、404、400、401 のときは印を消し、失敗の表示は出さない", async ({ page }) => {
  const server = new FakeSendo();
  server.userHealth = [metric("subscription-quiet", "warning")];
  await open(page, server);
  await expect(badge(page)).toHaveText("1");

  const cases: [string, (on: boolean) => void][] = [
    ["400", (on) => (server.userHealthStatus = on ? 400 : null)],
    ["404", (on) => (server.userHealthSupported = !on)],
    [
      "届かない",
      (on) => {
        server.onRequest = on
          ? async (path) => {
              if (path === "GET /health") throw new TypeError("offline");
            }
          : null;
      },
    ],
  ];
  let minutes = 0;
  for (const [, inject] of cases) {
    inject(true);
    minutes += 15;
    await page.clock.setFixedTime(NOW + minutes * MINUTE);
    await front(page);
    await expect(badge(page)).toHaveCount(0);
    await expect(nav(page)).not.toContainText("対処の要る問題");
    inject(false);
    minutes += 15;
    await page.clock.setFixedTime(NOW + minutes * MINUTE);
    await front(page);
    await expect(badge(page)).toHaveText("1");
  }
});

test("Dashboard を開いている間は裏で読まず、印は Issues のタブの数と同じ。範囲を替えて消えたら印も消える", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  server.createWorkspace("Public");
  server.createWorkspace("Personal");
  server.userHealth = [metric("subscription-fetch-failure", "critical"), metric("x", "warning")];
  await open(page, server);
  await expect(badge(page)).toHaveText("2");
  expect(healthCount(server)).toBe(1);

  server.userHealth = [metric("subscription-quiet", "warning")];
  await entry(page).click();
  const main = page.locator("main.dashboard");
  const issuesTab = main.getByRole("tab", { name: /^Issues/ });
  await expect(issuesTab).toContainText("1");
  await expect(badge(page)).toHaveText("1");
  await expect(badge(page)).toHaveClass(/warning/);
  expect(healthCount(server)).toBe(2);

  // Dashboard の読み込みも 15 分を数える。開いている間に前に戻っても、裏の読み込みは足さない
  await page.clock.setFixedTime(NOW + 10 * MINUTE);
  await front(page);
  await expect.poll(() => healthCount(server)).toBe(3);
  await page.waitForTimeout(300);
  expect(healthCount(server)).toBe(3);

  // 0 件選択でタブの数を消したら、印も消える
  const choice = nav(page).getByRole("button", { name: /^Workspaces:/ });
  const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
  await choice.click();
  await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
  await dialog.getByRole("button", { name: "Clear selection", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(issuesTab).toHaveText("Issues");
  await expect(badge(page)).toHaveCount(0);
  await choice.click();
  await dialog.getByRole("button", { name: "All workspaces", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(badge(page)).toHaveText("1");
  const count = healthCount(server);

  // 閉じても印は残る。Dashboard の読み込みから 15 分たつまでは、前に戻っても読まない
  await nav(page).getByRole("link", { name: /^All/ }).first().click();
  await expect(page).not.toHaveURL(/dashboard/);
  await expect(badge(page)).toHaveText("1");
  await page.clock.setFixedTime(NOW + 10 * MINUTE + 15 * MINUTE - 1000);
  await front(page);
  await page.waitForTimeout(300);
  expect(healthCount(server)).toBe(count);
});

test("答えは手元に覚えず、読み込み直すと読み直す。ログアウトで消える", async ({ page }) => {
  const server = new FakeSendo();
  server.userHealth = [metric("subscription-quiet", "warning")];
  await open(page, server);
  await expect(badge(page)).toHaveText("1");
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(stored).not.toContain("subscription-quiet");

  await page.reload();
  await expect(badge(page)).toHaveText("1");
  expect(healthCount(server)).toBe(2);

  await nav(page).getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Google でログイン" })).toBeVisible();
  await expect(page.locator(".issues-mark")).toHaveCount(0);
});
