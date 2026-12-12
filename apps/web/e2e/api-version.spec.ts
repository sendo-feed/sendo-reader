import { expect, type Page, test } from "@playwright/test";
import { SENDO_API_VERSION } from "../../../packages/core/src/api/api-version.gen";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";
import { leading, openOtherVersion } from "./other-version";

/**
 * sendo に版が合わないと断られたときの知らせ（docs/decisions/local-first.md の 7、ui.md の 5）。sendo は偽の
 * sendo（e2e/fake-sendo.ts）で、apiVersion と oldestClientVersion を変えて版の合わない sendo にする。
 * サーバーの版（/version.json）は、ページごとに page.route で答えを替える（画面が古いことにする）。Service
 * Worker が /version.json を取り次ぐと page.route を通らないので、このファイルでは Service Worker を使わない
 * （受け持つ Service Worker がないときの切り替えになる。docs/decisions/ui.md の 5）
 */
test.use({ serviceWorkers: "block" });

const REMAINS = "この端末の操作は残り、新しくすると送られます。";
const SENDO_OLD = "sendo の版が古いため、同期できません。sendo を新しくしてください。";
const READER_OLD =
  "sendo-reader の版が古いため、同期できません。sendo-reader を新しくしてください。";
const READER_BUG =
  "sendo-reader の不具合のため、同期できません。sendo-reader を新しくしてください。この端末の操作は残ります。";
const TAB_OLD =
  "古い版の sendo-reader のタブが開いているため、同期できません。ほかのタブを読み込み直すか閉じてください。";
const OTHER_TAB = "古い版の画面が、ほかのタブで開いています";
/** 画面が名乗る版（写した OpenAPI の info.version） */
const VERSION = Number(SENDO_API_VERSION);

function seed() {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed", title: "Blog" });
  server.deliver(feed.id, { title: "最初の記事" });
  server.deliver(feed.id, { title: "二つめの記事" });
  return server;
}

/** 既読の記事の数（sendo の側） */
function readCount(server: FakeSendo): number {
  return [...server.inbox.values()].filter((row) => row.readAt !== null).length;
}

async function signInFirst(page: Page): Promise<void> {
  await page.goto("/");
  await signIn(page);
  await expect(page.locator(".article-list .item", { hasText: "最初の記事" })).toBeVisible();
}

/** このページには、サーバーの版（/version.json）が画面と違う版を返す（画面が古いことにする） */
async function serveNewerVersion(page: Page): Promise<void> {
  const built = (await (await page.request.get("/version.json")).json()) as {
    commit: string;
    builtAt: string;
  };
  const newer = { ...built, builtAt: new Date(Date.parse(built.builtAt) + 1000).toISOString() };
  await page.route("**/version.json", (route) => route.fulfill({ json: newer }));
}

/** 画面の上の知らせの文（Dismiss のボタンを除く） */
function message(page: Page) {
  return page.getByRole("alert").locator("p");
}

function syncNow(page: Page): Promise<void> {
  return page.getByRole("button", { name: "Sync now" }).click();
}

function changeVisibility(page: Page, visibility: "visible" | "hidden"): Promise<void> {
  return page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visibility);
}

/** 読み込み直したかを見分ける印を置く */
async function markPage(page: Page): Promise<() => Promise<boolean>> {
  await page.evaluate(() => Object.assign(window, { notReloaded: true }));
  // 読み込み直している途中は、まだ分からない（ページが替わる間は evaluate が失敗する）
  return () => page.evaluate(() => !("notReloaded" in window)).catch(() => false);
}

test("版が合うときは、何も出ない", async ({ page, context }) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  await syncNow(page);
  await page.waitForTimeout(500);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "新しい版があります" })).toHaveCount(0);
});

test("sendo が古いと断られたら知らせ、その間の既読は sendo を新しくしたあとの同期で送られ、知らせが消える", async ({
  page,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  server.apiVersion = VERSION - 1;
  await syncNow(page);
  const alert = page.getByRole("alert");
  await expect(message(page)).toHaveText(SENDO_OLD + REMAINS);
  await expect(alert.getByRole("button", { name: "Reload" })).toHaveCount(0);

  const second = page.locator(".article-list .row", { hasText: "二つめの記事" });
  await second.click();
  await expect(second).not.toHaveClass(/\bunread\b/);
  await page.waitForTimeout(500);
  expect(readCount(server)).toBe(0);

  server.apiVersion = VERSION;
  await syncNow(page);
  await expect.poll(() => readCount(server)).toBe(1);
  await expect(alert).toHaveCount(0);
});

test("Dismiss で閉じ、同じ種類で断られ直しても出し直さない", async ({ page, context }) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  server.apiVersion = VERSION - 1;
  await syncNow(page);
  const alert = page.getByRole("alert");
  await alert.getByRole("button", { name: "Dismiss" }).click();
  await expect(alert).toHaveCount(0);
  await syncNow(page);
  await page.waitForTimeout(500);
  await expect(alert).toHaveCount(0);
});

test("画面が古いと断られたら、新しい版の知らせだけを出し、裏に回して前に出すと読み込み直して残った操作を送る", async ({
  page,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  await serveNewerVersion(page);
  server.oldestClientVersion = VERSION + 1;
  await syncNow(page);
  await expect(page.getByRole("status").filter({ hasText: "新しい版があります" })).toBeVisible();
  // 送れないことを言う知らせは出さない（新しい版の知らせに任せる）
  await page.waitForTimeout(500);
  await expect(page.getByRole("alert")).toHaveCount(0);

  const second = page.locator(".article-list .row", { hasText: "二つめの記事" });
  await second.click();
  await expect(second).not.toHaveClass(/\bunread\b/);
  const reloaded = await markPage(page);
  await page.waitForTimeout(500);
  expect(await reloaded()).toBe(false);
  expect(readCount(server)).toBe(0);

  // 新しい版の画面に替わったことにする（sendo はその版を受け入れる）
  server.oldestClientVersion = VERSION;
  await changeVisibility(page, "hidden");
  await expect.poll(reloaded).toBe(true);
  await page.unroute("**/version.json");
  await expect.poll(() => readCount(server)).toBe(1);
});

test("画面が古いと断られても、読み込み直すと消えるもの（発行したばかりのアクセストークン）を出している間は読み込み直さない", async ({
  page,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  await serveNewerVersion(page);
  server.oldestClientVersion = VERSION + 1;
  await syncNow(page);
  await expect(page.getByRole("status").filter({ hasText: "新しい版があります" })).toBeVisible();
  server.oldestClientVersion = VERSION;

  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  await page.getByRole("button", { name: "+ New token", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Claude Code");
  await page.getByRole("button", { name: "Create token", exact: true }).click();
  const secret = page.locator(".secret");
  await expect(secret).toHaveText(/^sendo_/);

  const reloaded = await markPage(page);
  await changeVisibility(page, "hidden");
  await changeVisibility(page, "visible");
  await page.waitForTimeout(1000);
  expect(await reloaded()).toBe(false);
  await expect(secret).toHaveText(/^sendo_/);
});

test("reader のコンテナが古いと断られたら（/version.json が画面と同じ）、sendo-reader を新しくするよう知らせる", async ({
  page,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  server.oldestClientVersion = VERSION + 1;
  await syncNow(page);
  // ほかのタブの答えを待ってから出す
  await expect(message(page)).toHaveText(READER_OLD + REMAINS, { timeout: 15_000 });
  await expect(page.getByRole("status").filter({ hasText: "新しい版があります" })).toHaveCount(0);
});

test("名乗った版の形が誤っていると断られたら（/version.json が画面と同じ）、sendo-reader の不具合と知らせる", async ({
  page,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  // 同期（GET /sync）にだけ断らせる。failNext は次のリクエストに当たるので、先に画像などが来ると同期は通る
  await context.route("**/api/v1/sync?**", (route) =>
    route.fulfill({
      status: 412,
      json: { error: { code: "invalid_api_version", message: "invalid api version" } },
    }),
  );
  await syncNow(page);
  await expect(message(page)).toHaveText(READER_BUG, { timeout: 15_000 });
});

test("代表のタブだけが古く、見ているタブが新しいなら、ほかのタブを読み込み直すか閉じるよう知らせる", async ({
  page: leader,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(leader);
  // 先に開いたタブが代表になる。そのタブだけ、画面が古いことにする
  await serveNewerVersion(leader);
  const viewing = await context.newPage();
  await viewing.goto("/");
  await expect(viewing.locator(".article-list .item", { hasText: "最初の記事" })).toBeVisible();

  server.oldestClientVersion = VERSION + 1;
  await syncNow(viewing);
  await expect(message(viewing)).toHaveText(TAB_OLD);
  // 古い代表のタブには、新しい版の知らせが出る
  await expect(leader.getByRole("status").filter({ hasText: "新しい版があります" })).toBeVisible();
  await expect(leader.getByRole("alert")).toHaveCount(0);
});

test("版の違うタブの知らせが出ている間は、画面の上にはそれだけを出す", async ({
  page: first,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  // 代表のタブ（版が合う）、代表のロックを待つ版の違うタブ、そのあとに開いたタブの順にする
  await signInFirst(first);
  const other = await openOtherVersion(context, null);
  const tab = await context.newPage();
  await tab.goto("/");
  await tab.locator(".article-list .item", { hasText: "最初の記事" }).click();

  server.apiVersion = VERSION - 1;
  await syncNow(tab);
  await expect(message(tab)).toHaveText(SENDO_OLD + REMAINS);

  await first.close();
  await leading(other);
  await tab.keyboard.press("s");
  await expect(tab.locator(".version-mismatch")).toContainText(OTHER_TAB);
  await expect(tab.locator(".api-version")).toHaveCount(0);

  // 版の違うタブを閉じたら、このタブが代表になって同期し、また断られる
  await other.close();
  await expect(message(tab)).toHaveText(SENDO_OLD + REMAINS);
});

test("手元にユーザーがない起動で sendo に断られたら、ログインの画面の上に、残す操作の文を除いて知らせる", async ({
  page,
  context,
}) => {
  const server = seed();
  server.apiVersion = VERSION - 1;
  await routeFakeSendo(context, server);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Google でログイン" })).toBeVisible();
  await expect(message(page)).toHaveText(SENDO_OLD);

  // sendo を新しくしたあと、前に出たときに聞き直し、通ったら（ログインしていなくても）知らせを消す
  server.apiVersion = VERSION;
  await changeVisibility(page, "visible");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Google でログイン" })).toBeVisible();
});

test("画面のスレッドの窓口（設定の画面）が断られても知らせ、通ったら消す", async ({
  page,
  context,
}) => {
  const server = seed();
  await routeFakeSendo(context, server);
  await signInFirst(page);
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  await expect(page.getByText("発行したトークンはまだありません。")).toBeVisible();

  server.oldestClientVersion = VERSION + 1;
  await page.getByRole("button", { name: "+ New token", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Claude Code");
  await page.getByRole("button", { name: "Create token", exact: true }).click();
  // このタブが自分の版で送ったので、ほかのタブには聞かずに見分ける
  await expect(message(page)).toHaveText(READER_OLD + REMAINS);
  expect(server.tokens.size).toBe(0);

  server.oldestClientVersion = VERSION;
  await page.getByRole("button", { name: "Create token", exact: true }).click();
  await expect(page.locator(".secret")).toHaveText(/^sendo_/);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
