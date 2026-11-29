import { expect, type Page, type Route, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

// 購読ごとの、自動のタグを付けない（sendo の docs/decisions/auto-tagging.md の 9）

function seed() {
  const server = new FakeSendo();
  const blog = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const news = server.subscribe({ url: "https://news.example/rss", title: "News" });
  return { server, blog, news };
}

async function openOptions(page: Page, name: string) {
  await page
    .getByRole("main")
    .getByRole("button", { name: `Feed options: ${name}`, exact: true })
    .click();
  return page.getByRole("dialog");
}

async function syncNow(page: Page) {
  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
}

test("既定は付ける。オフラインで切り替えてもすぐ反映し、読み込み直しても残り、あとで sendo に送る", async ({
  page,
  context,
}) => {
  const { server, blog, news } = seed();
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  let dialog = await openOptions(page, "Blog");
  const skip = dialog.getByRole("checkbox", { name: "Skip auto-tagging", exact: true });
  await expect(skip).not.toBeChecked();

  // setOffline はワーカーの通信を止めないので、sendo への通信も断つ
  const offline = (route: Route) => route.abort("internetdisconnected");
  await context.setOffline(true);
  await context.route("**/api/v1/**", offline);
  await skip.check();
  await expect(skip).toBeChecked();
  await expect(page.getByRole("button", { name: "Sync now" })).toHaveAttribute("title", /Offline/);
  expect(server.feeds.get(blog.id)?.autoTagging).toBe(true);

  await page.reload();
  dialog = await openOptions(page, "Blog");
  await expect(skip).toBeChecked();
  await page.keyboard.press("Escape");
  dialog = await openOptions(page, "News");
  await expect(skip).not.toBeChecked();
  await page.keyboard.press("Escape");

  await context.unroute("**/api/v1/**", offline);
  await context.setOffline(false);
  await syncNow(page);
  await expect.poll(() => server.feeds.get(blog.id)?.autoTagging).toBe(false);
  expect(server.feeds.get(news.id)?.autoTagging).toBe(true);

  // 戻すと、また付ける
  dialog = await openOptions(page, "Blog");
  await skip.uncheck();
  await expect(skip).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await syncNow(page);
  await expect.poll(() => server.feeds.get(blog.id)?.autoTagging).toBe(true);
});

test("ほかの端末で切り替えた値が、同期で届く", async ({ page, context }) => {
  const { server, news } = seed();
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  await expect(page.getByRole("main").locator(".feed-row")).toHaveCount(2);

  server.setFeedAutoTagging(news.id, false);
  await syncNow(page);
  const dialog = await openOptions(page, "News");
  await expect(
    dialog.getByRole("checkbox", { name: "Skip auto-tagging", exact: true }),
  ).toBeChecked();
});

test("autoTagging に対応する前の sendo が相手なら、切り替えを出さない", async ({
  page,
  context,
}) => {
  const { server } = seed();
  server.autoTaggingSupported = false;
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  // 値のない購読を sendo に確かめ終えてから見る
  await expect.poll(() => server.requests.includes("GET /feeds")).toBe(true);
  await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled();
  const dialog = await openOptions(page, "Blog");
  await expect(dialog.getByRole("checkbox", { name: "Notify new articles" })).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Skip auto-tagging" })).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: "Tags" })).toHaveCount(0);
});
