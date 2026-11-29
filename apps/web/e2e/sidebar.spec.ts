import { expect, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

function seed() {
  const server = new FakeSendo();
  const folder = server.createFolder("Tech");
  const blog = server.subscribe({
    url: "https://blog.example/feed.xml",
    title: "Blog",
    folderId: folder.id,
  });
  const news = server.subscribe({ url: "https://news.example/feed.xml", title: "News" });
  server.deliver(blog.id, { title: "Blog の記事" });
  server.deliver(news.id, { title: "News の記事" });
  return { server, folder, blog, news };
}

test("PC のサイドバーをアイコンに畳み、オフラインでも操作・保存して元に戻せる", async ({
  page,
  context,
}) => {
  const { server, blog, folder } = seed();
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  await expect(page.locator(".article-list .item")).toHaveCount(2);
  const fullWidth = (await nav.boundingBox())?.width ?? 0;
  await page.screenshot({ path: test.info().outputPath("sidebar-expanded.png") });
  await context.setOffline(true);
  const toggle = nav.getByRole("button", { name: "Collapse sidebar" });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toBeFocused();
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect.poll(async () => (await nav.boundingBox())?.width ?? fullWidth).toBeLessThan(80);
  expect(fullWidth).toBeGreaterThan(200);
  await page.screenshot({ path: test.info().outputPath("sidebar-compact.png") });

  // 名前は読み上げとツールチップに残り、フォルダ・フィードもアイコンで開ける
  await nav.getByRole("link", { name: /Tech/ }).click();
  await expect(page).toHaveURL(new RegExp(`/folders/${folder.id}`));
  const feed = nav.getByRole("link", { name: /Blog/ });
  await expect(feed).toHaveAttribute("title", /Blog/);
  await feed.click();
  await expect(page).toHaveURL(new RegExp(`/feeds/${blog.id}`));
  await expect(feed).toHaveAttribute("aria-current", "page");
  await nav.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await expect.poll(async () => (await nav.boundingBox())?.width ?? fullWidth).toBeLessThan(80);

  await page.reload();
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await context.setOffline(false);
  await nav.getByRole("button", { name: "Sync now" }).click();
  await expect
    .poll(() => server.settingsOf("desktop"))
    .toEqual({ "reader.sidebarCollapsed": true });
  await nav.getByRole("button", { name: "Expand sidebar" }).click();
  await expect.poll(async () => (await nav.boundingBox())?.width).toBe(fullWidth);
  await expect.poll(() => server.settingsOf("desktop")).toEqual({});
});

test("PC の設定と購読管理はサイドバーの横幅とウィンドウの変化に追従する", async ({
  page,
  context,
}) => {
  const { server } = seed();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/settings");
  await signIn(page);

  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const main = page.getByRole("main");
  for (const name of ["Settings", "Manage feeds"]) {
    await nav.getByRole("link", { name, exact: true }).click();
    await expect(main.getByRole("heading", { name, level: 1 })).toBeVisible();

    for (const toggle of ["Collapse sidebar", "Expand sidebar"]) {
      for (const width of [1280, 1600]) {
        await page.setViewportSize({ width, height: 720 });
        const navRight = await nav.evaluate((element) => element.getBoundingClientRect().right);
        const { left, right } = await main.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        });
        expect.soft(left).toBeCloseTo(navRight);
        expect.soft(right, `${name} (${width}px, ${toggle})`).toBeCloseTo(width);
      }
      await nav.getByRole("button", { name: toggle, exact: true }).click();
    }
  }
});

test("同期した折りたたみ状態は PC に当たり、狭い画面では通常のメニューを使う", async ({
  page,
  context,
}) => {
  const { server } = seed();
  server.putSetting("desktop", "reader.sidebarCollapsed", true);
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await expect.poll(async () => (await nav.boundingBox())?.width ?? 1000).toBeLessThan(80);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(nav).toBeVisible();
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toBeHidden();
  await expect(nav.locator(".logo")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("sidebar-mobile.png") });
  await expect(nav.locator(".name", { hasText: "Blog" })).toHaveCSS("position", "static");
  await expect.poll(async () => (await nav.boundingBox())?.width ?? 0).toBeGreaterThan(200);
  await nav.getByRole("link", { name: /Blog/ }).click();
  await expect(page.locator(".reader")).not.toHaveClass(/menu-open/);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await expect.poll(async () => (await nav.boundingBox())?.width ?? 1000).toBeLessThan(80);

  server.removeSetting("desktop", "reader.sidebarCollapsed");
  await nav.getByRole("button", { name: "Sync now" }).click();
  await expect(nav.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
});

/** Tags と Feeds の見出しを畳む（docs/decisions/tags.md の 6） */
test("Tags と Feeds の見出しを畳むと、開いているものも隠し、切り替えは残す。預けて、読み込み直しても畳んだまま", async ({
  page,
  context,
}) => {
  const { server, blog, folder } = seed();
  const article = server.deliver(blog.id, { title: "AI の記事" });
  const ai = server.addTag("AI");
  server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);

  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const aiBox = nav.locator(`a[href="/tags/${ai.id}"]`);
  const folderLink = nav.locator(`a[href="/folders/${folder.id}"]`);
  const blogLink = nav.locator(`a[href="/feeds/${blog.id}"]`);
  const newsLink = nav.getByRole("link", { name: /News/ });
  const unreadTagsOnly = nav.getByRole("button", { name: "Unread tags only" });
  const unreadFeedsOnly = nav.getByRole("button", { name: "Unread feeds only" });

  // 開いているタグとフィードがあっても、畳めば隠す
  await aiBox.click();
  await expect(aiBox).toHaveAttribute("aria-current", "page");
  const collapseTags = nav.getByRole("button", { name: "Collapse Tags" });
  await expect(collapseTags).toHaveAttribute("aria-expanded", "true");
  await collapseTags.click();
  const expandTags = nav.getByRole("button", { name: "Expand Tags" });
  await expect(expandTags).toHaveAttribute("aria-expanded", "false");
  await expect(aiBox).toHaveCount(0);
  await expect(unreadTagsOnly).toBeVisible();
  // Feeds は畳んでいない
  await expect(blogLink).toBeVisible();

  await blogLink.click();
  await expect(blogLink).toHaveAttribute("aria-current", "page");
  await nav.getByRole("button", { name: "Collapse Feeds" }).click();
  const expandFeeds = nav.getByRole("button", { name: "Expand Feeds" });
  await expect(expandFeeds).toHaveAttribute("aria-expanded", "false");
  await expect(folderLink).toHaveCount(0);
  await expect(blogLink).toHaveCount(0);
  await expect(newsLink).toHaveCount(0);
  await expect(unreadFeedsOnly).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("sections-collapsed.png") });
  // 開いている一覧はそのまま
  await expect(page.locator(".article-list h2")).toContainText("Blog");

  await expect
    .poll(() => server.settingsOf("desktop"))
    .toEqual({ "reader.tagsCollapsed": true, "reader.feedsCollapsed": true });
  await page.reload();
  await expect(expandTags).toBeVisible();
  await expect(expandFeeds).toBeVisible();
  await expect(aiBox).toHaveCount(0);
  await expect(blogLink).toHaveCount(0);

  // アイコンだけのサイドバーでも、名前を出さずに矢印で開ける
  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect.poll(async () => (await nav.boundingBox())?.width ?? 1000).toBeLessThan(80);
  await expect(expandTags.locator(".label")).toBeHidden();
  await expect(unreadTagsOnly).toBeVisible();
  await expect(blogLink).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("sections-compact.png") });
  await expandTags.click();
  await expect(aiBox).toBeVisible();
  await nav.getByRole("button", { name: "Expand sidebar" }).click();

  // 開くと戻り、既定に戻った項目は消す
  await expandFeeds.click();
  await expect(folderLink).toBeVisible();
  await expect(blogLink).toBeVisible();
  await expect(newsLink).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("sections-expanded.png") });
  await expect.poll(() => server.settingsOf("desktop")).toEqual({});
});

test("同じ種類の端末で畳んだ見出しは、同期で届くと畳む。空のときの文と案内も隠れ、狭い画面のメニューでも畳める", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  // 記事の付いていないタグだけがある（どのタグも未読がない）
  server.addTag("AI");
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const guide = nav.getByText("購読しているフィードはまだありません。");
  await expect(guide).toBeVisible();

  server.putSetting("desktop", "reader.feedsCollapsed", true);
  await nav.getByRole("button", { name: "Sync now" }).click();
  await expect(nav.getByRole("button", { name: "Expand Feeds" })).toBeVisible();
  await expect(guide).toHaveCount(0);
  // 上の Add feed のボタンは残る
  await expect(nav.getByRole("link", { name: "Add feed" })).toBeVisible();

  server.removeSetting("desktop", "reader.feedsCollapsed");
  await nav.getByRole("button", { name: "Sync now" }).click();
  await expect(nav.getByRole("button", { name: "Collapse Feeds" })).toBeVisible();
  await expect(guide).toBeVisible();

  // Tags を畳むと、空のときの文も隠れ、見出しと切り替えは残る
  const noUnreadTags = nav.getByText("未読のあるタグはありません。");
  await expect(noUnreadTags).toBeVisible();
  await nav.getByRole("button", { name: "Collapse Tags" }).click();
  await expect(noUnreadTags).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "Unread tags only" })).toBeVisible();

  // 狭い画面のメニューでは、見出しの名前を出して畳める
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const expandTags = nav.getByRole("button", { name: "Expand Tags" });
  await expect(expandTags.locator(".label")).toBeVisible();
  await expandTags.click();
  await expect(noUnreadTags).toBeVisible();
  await nav.getByRole("button", { name: "Collapse Feeds" }).click();
  await expect(guide).toHaveCount(0);
  await expect.poll(() => server.settingsOf("desktop")).toEqual({ "reader.feedsCollapsed": true });
});
