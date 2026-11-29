import { type CDPSession, devices, expect, type Page, test } from "@playwright/test";
import { SYSTEM_BACK_EDGE } from "../src/lib/home-screen-app";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
test.use(phone);

const TITLE = "端から動かす記事";

function seed() {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.deliver(feed.id, {
    id: "edge-article",
    title: TITLE,
    content: "<p>本文</p>".repeat(20),
  });
  return server;
}

async function openArticle(page: Page) {
  await page.locator(".article-list").getByText(TITLE, { exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLE);
  await expect(page.locator(".article-view")).toHaveCSS("transform", "none");
}

/** x から右へ 150px、すばやく動かして離す */
async function swipeRight(cdp: CDPSession, x: number) {
  const y = 400;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (const step of [1 / 3, 2 / 3, 1]) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x + 150 * step, y }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test.describe("iPhone と iPad のホーム画面のアプリを真似る", () => {
  test.beforeEach(async ({ context }) => {
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "standalone", { get: () => true });
      Object.defineProperty(Navigator.prototype, "maxTouchPoints", { get: () => 5 });
    });
  });

  test("左端の帯から始めた右スワイプは、記事のスワイプにせず OS の戻るに任せる", async ({
    page,
    context,
  }) => {
    await routeFakeSendo(context, seed());
    await page.goto("/");
    await signIn(page);
    await openArticle(page);
    const articleUrl = page.url();
    const cdp = await context.newCDPSession(page);
    const view = page.locator(".article-view");

    await swipeRight(cdp, 4);
    // 帯の中なので、記事は動かず、開いたまま（実機では、OS の戻るが一覧に戻す）
    await page.waitForTimeout(400);
    await expect(view).not.toHaveClass(/moved/);
    await expect(page).toHaveURL(articleUrl);

    // 帯の幅ちょうどから始めたら、記事のスワイプとして一覧に戻る
    await swipeRight(cdp, SYSTEM_BACK_EDGE);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(0);

    // 画面の真ん中からも、今までどおり一覧に戻る
    await openArticle(page);
    await swipeRight(cdp, 150);
    await expect(page).toHaveURL(/\/$/);
  });
});

test("ホーム画面のアプリでなければ、左端から始めた右スワイプも記事のスワイプとして受ける", async ({
  page,
  context,
}) => {
  await routeFakeSendo(context, seed());
  await page.goto("/");
  await signIn(page);
  await openArticle(page);
  const cdp = await context.newCDPSession(page);
  await swipeRight(cdp, 4);
  await expect(page).toHaveURL(/\/$/);
});

test("一覧から開いていない記事を閉じると、項目を置き換え、戻るで閉じた記事に戻らない", async ({
  page,
  context,
}) => {
  await routeFakeSendo(context, seed());
  await page.goto("/");
  await signIn(page);
  await expect(page.locator(".article-list").getByText(TITLE, { exact: true })).toBeVisible();
  // 記事の URL を開いたときと同じく、一覧から開いた印のない項目で記事を出す（開いている画面で通知を
  // 受けたときの router.navigate の道は、test/router.test.ts で確かめる）
  await page.goto("/?article=edge-article");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLE);
  const length = await page.evaluate(() => history.length);

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  expect(await page.evaluate(() => history.length)).toBe(length);

  // 開く前の一覧に戻る（開いた記事は既読になり、未読だけの一覧には出ない）
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "All", level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(0);
});
