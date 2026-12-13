import { expect, type Locator, test } from "@playwright/test";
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
  const { server } = seed();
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

  // 名前は読み上げとツールチップに残り、上と下の入口はアイコンで開ける
  const saved = nav.getByRole("link", { name: "Saved" });
  await expect(saved).toHaveAttribute("title", "Saved");
  await saved.click();
  await expect(page).toHaveURL(/\/starred$/);
  await expect(saved).toHaveAttribute("aria-current", "page");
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

  // 開くと戻り、既定に戻った項目は消す
  await expandTags.click();
  await expect(aiBox).toBeVisible();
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

/** アイコンだけのサイドバーでは、Tags と Feeds をまるごと出さない（docs/decisions/tags.md の 6） */
function seedWithTag() {
  const seeded = seed();
  const article = seeded.server.deliver(seeded.blog.id, { title: "AI の記事" });
  const ai = seeded.server.addTag("AI");
  seeded.server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
  return { ...seeded, ai };
}

/** Tags と Feeds の部分（見出し、矢印、未読の切り替え、タグ、フォルダ、フィード、空のときの文と案内） */
function sections(nav: Locator) {
  return [
    nav.getByRole("button", { name: /^(Expand|Collapse) (Tags|Feeds)$/ }),
    nav.getByRole("button", { name: /^Unread (tags|feeds) only$/ }),
    nav.locator('a[href^="/tags/"], a[href^="/folders/"], a[href^="/feeds/"]'),
    nav.getByText(
      /^(未読のあるタグはありません。|未読のあるフィードはありません。|購読しているフィードはまだありません。)/,
    ),
  ];
}

async function expectNoSections(nav: Locator) {
  for (const locator of sections(nav)) await expect(locator).toHaveCount(0);
}

test("アイコンだけのサイドバーでは Tags と Feeds を出さず、ほかの入口は押せる。広げると戻る", async ({
  page,
  context,
}) => {
  const { server, ai, folder, blog, news } = seedWithTag();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  await expect(nav.locator(`a[href="/tags/${ai.id}"]`)).toBeVisible();

  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await expectNoSections(nav);
  await page.screenshot({ path: test.info().outputPath("sections-compact.png") });

  for (const name of [
    "All",
    "Recently Read",
    "Saved",
    "Search",
    "Manage feeds",
    "Manage semantic tags",
    "Dashboard",
    "Settings",
  ]) {
    const link = nav.getByRole("link", { name: new RegExp(`^${name}`) });
    await link.click();
    await expect(link).toHaveAttribute("aria-current", "page");
  }
  await nav.getByRole("link", { name: "Add feed", exact: true }).click();
  await expect(page).toHaveURL(/\/manage$/);
  await nav.getByRole("link", { name: /^All/ }).click();
  await nav.getByRole("button", { name: "Keyboard shortcuts" }).click();
  await expect(page.getByRole("dialog")).toContainText("Keyboard shortcuts");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  server.deliver(news.id, { title: "あとで届いた記事" });
  await nav.getByRole("button", { name: "Sync now" }).click();
  await expect(page.locator(".article-list").getByText("あとで届いた記事")).toBeVisible();
  await expectNoSections(nav);

  await nav.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(nav.getByRole("button", { name: "Collapse Tags" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "Collapse Feeds" })).toBeVisible();
  await expect(nav.locator(`a[href="/tags/${ai.id}"]`)).toBeVisible();
  await expect(nav.locator(`a[href="/folders/${folder.id}"]`)).toBeVisible();
  await expect(nav.locator(`a[href="/feeds/${blog.id}"]`)).toBeVisible();
  await expect(nav.locator(`a[href="/feeds/${news.id}"]`)).toBeVisible();

  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await nav.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Google でログイン" })).toBeVisible();
});

test("アイコンだけにしても、畳んだ見出しと未読の切り替えは変えず、広げたときに当てる", async ({
  page,
  context,
}) => {
  const { server, folder } = seedWithTag();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });

  await nav.getByRole("button", { name: "Collapse Tags" }).click();
  await nav.getByRole("button", { name: "Unread feeds only" }).click();
  const expected = { "reader.tagsCollapsed": true, "reader.hideReadFeeds": true };
  await expect.poll(() => server.settingsOf("desktop")).toEqual(expected);

  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await expectNoSections(nav);
  await expect
    .poll(() => server.settingsOf("desktop"))
    .toEqual({ ...expected, "reader.sidebarCollapsed": true });

  await nav.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(nav.getByRole("button", { name: "Expand Tags" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(nav.getByRole("button", { name: "Unread feeds only" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(nav.locator('a[href^="/tags/"]')).toHaveCount(0);
  await expect(nav.locator(`a[href="/folders/${folder.id}"]`)).toBeVisible();
  await expect.poll(() => server.settingsOf("desktop")).toEqual(expected);
});

test("開いているフィードは、アイコンだけのときはサイドバーに出さず、一覧はそのまま。広げると選んだ印が付く", async ({
  page,
  context,
}) => {
  const { server, blog } = seedWithTag();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const blogLink = nav.locator(`a[href="/feeds/${blog.id}"]`);
  await blogLink.click();
  await expect(blogLink).toHaveAttribute("aria-current", "page");

  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(blogLink).toHaveCount(0);
  await expectNoSections(nav);
  await expect(page).toHaveURL(new RegExp(`/feeds/${blog.id}$`));
  await expect(page.locator(".article-list h2")).toContainText("Blog");

  await nav.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(blogLink).toHaveAttribute("aria-current", "page");
});

test("購読もタグもないアカウントでアイコンだけにすると、案内も見出しも出ず、上の Add feed は開ける", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const guide = nav.getByText("購読しているフィードはまだありません。");
  await expect(guide).toBeVisible();

  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(guide).toHaveCount(0);
  await expectNoSections(nav);
  const add = nav.getByRole("link", { name: "Add feed", exact: true });
  await expect(add).toBeVisible();
  await add.click();
  await expect(page).toHaveURL(/\/manage$/);
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText(
    "Manage feeds",
  );
});

test("同じ種類の端末でアイコンだけにしたのが同期で届くと Tags と Feeds が消え、戻したのが届くと出る", async ({
  page,
  context,
}) => {
  const { server, ai, blog } = seedWithTag();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const aiBox = nav.locator(`a[href="/tags/${ai.id}"]`);
  const blogLink = nav.locator(`a[href="/feeds/${blog.id}"]`);
  await expect(aiBox).toBeVisible();
  await expect(blogLink).toBeVisible();

  server.putSetting("desktop", "reader.sidebarCollapsed", true);
  await nav.getByRole("button", { name: "Sync now" }).click();
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await expectNoSections(nav);

  server.putSetting("desktop", "reader.sidebarCollapsed", false);
  await nav.getByRole("button", { name: "Sync now" }).click();
  await expect(nav.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  await expect(aiBox).toBeVisible();
  await expect(blogLink).toBeVisible();
  await expect(nav.getByRole("button", { name: "Collapse Tags" })).toBeVisible();
});

test("アイコンだけのままでも、狭い画面のメニューには Tags と Feeds を出す", async ({
  page,
  context,
}) => {
  const { server, ai, folder, blog, news } = seedWithTag();
  server.putSetting("desktop", "reader.sidebarCollapsed", true);
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  await expect(nav.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await expectNoSections(nav);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(nav.getByRole("button", { name: "Collapse Tags" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "Collapse Feeds" })).toBeVisible();
  for (const href of [`/tags/${ai.id}`, `/folders/${folder.id}`, `/feeds/${blog.id}`]) {
    await expect(nav.locator(`a[href="${href}"]`)).toBeVisible();
  }
  await expect(nav.locator(`a[href="/feeds/${news.id}"]`)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("sections-mobile-compact.png") });

  // 広い画面に戻すと、また出さない
  await page.setViewportSize({ width: 1280, height: 720 });
  await expectNoSections(nav);
});

test("アイコンだけのままでも、Next unread feed のキーで次の未読のあるフィードへ移る", async ({
  page,
  context,
}) => {
  const { server, blog, news } = seedWithTag();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  await nav.locator(`a[href="/feeds/${blog.id}"]`).click();
  await expect(page.locator(".article-list h2")).toContainText("Blog");

  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await expectNoSections(nav);
  await page.locator(".article-list .item").first().waitFor();
  await page.keyboard.press("Shift+J");
  await expect(page).toHaveURL(new RegExp(`/feeds/${news.id}$`));
  await expect(page.locator(".article-list h2")).toContainText("News");
  await expectNoSections(nav);
});
