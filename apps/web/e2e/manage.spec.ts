import { expect, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

function seed() {
  const server = new FakeSendo();
  const folder = server.createFolder("Tech");
  server.createFolder("Empty folder");
  const blog = server.subscribe({
    url: "https://blog.example/feed.xml",
    title: "Blog",
    folderId: folder.id,
  });
  const news = server.subscribe({ url: "https://news.example/rss", title: "News" });
  return { server, folder, blog, news };
}

test("フォルダと中身を一緒に表示し、検索中は畳んだフィードも見つかる", async ({
  page,
  context,
}) => {
  const { server } = seed();
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const manage = page.getByRole("main");
  const tech = manage.getByRole("region", { name: "Tech", exact: true });
  const empty = manage.getByRole("region", { name: "Empty folder", exact: true });
  const loose = manage.getByRole("region", { name: "No folder", exact: true });
  await expect(tech.locator(".feed-row")).toContainText("Blog");
  await expect(loose.locator(".feed-row")).toContainText("News");
  await expect(empty).toContainText("このフォルダにはフィードがありません。");
  await expect(manage.getByLabel("Website or feed URL")).toHaveCount(0);

  await context.setOffline(true);
  const requests = server.requests.length;
  const toggle = tech.getByRole("button", { name: /^Tech/ });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(tech.locator(".feed-row")).not.toBeVisible();
  const search = manage.getByRole("searchbox", { name: "Find a feed", exact: true });
  await search.fill("BLOG.EXAMPLE");
  await expect(tech.locator(".feed-row")).toBeVisible();
  await expect(loose).toHaveCount(0);
  await search.fill("does-not-exist");
  await expect(manage).toContainText("一致するフィードがありません。");
  await search.fill("");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(empty).toBeVisible();
  expect(server.requests.length).toBe(requests);
});

test("購読詳細の時刻は、再取得を待つ間も通信できないときも手元から表示する", async ({
  page,
  context,
}) => {
  const { server, blog, news } = seed();
  const lastChecked = "2026-11-19T12:00:00.000Z";
  const lastSuccessful = "2026-11-18T12:00:00.000Z";
  blog.lastFetchedAt = Date.parse(lastChecked);
  blog.lastSuccessfulFetchAt = Date.parse(lastSuccessful);
  news.lastFetchedAt = Date.parse("2026-11-19T13:00:00.000Z");
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const openBlog = page.getByRole("button", { name: "Feed options: Blog", exact: true });
  await expect(openBlog).toBeVisible();
  expect(server.requests).not.toContain("GET /feeds");

  const dialog = page.getByRole("dialog");
  const times = dialog.locator("time");
  await openBlog.click();
  await expect(times.nth(0)).toHaveAttribute("datetime", lastChecked);
  await expect(times.nth(1)).toHaveAttribute("datetime", lastSuccessful);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page.getByRole("button", { name: "Feed options: News", exact: true }).click();
  await expect(times).toHaveAttribute("datetime", "2026-11-19T13:00:00.000Z");
  await expect(dialog.getByText("No record", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  const nextCheck = "2026-11-19T14:00:00.000Z";
  blog.lastFetchedAt = Date.parse(nextCheck);
  const refresh = Promise.withResolvers<void>();
  await context.route(
    "**/api/v1/feeds",
    async (route) => {
      await refresh.promise;
      await route.fallback();
    },
    { times: 1 },
  );
  try {
    await openBlog.click();
    await expect(times.nth(0)).toHaveAttribute("datetime", lastChecked);
    await expect(times.nth(1)).toHaveAttribute("datetime", lastSuccessful);
  } finally {
    refresh.resolve();
  }
  await expect(times.nth(0)).toHaveAttribute("datetime", nextCheck);
  await expect(times.nth(1)).toHaveAttribute("datetime", lastSuccessful);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await context.route("**/api/v1/feeds", (route) => route.abort("internetdisconnected"));
  await page.reload();
  await openBlog.click();
  await expect(
    dialog.getByText("取得時刻を更新できなかったため、前回の記録を表示しています。"),
  ).toBeVisible();
  await expect(times.nth(0)).toHaveAttribute("datetime", nextCheck);
  await expect(times.nth(1)).toHaveAttribute("datetime", lastSuccessful);
  // フォルダの移動は行の選択でする。窓の中には出さない（同じ画面に 2 か所に出さない）
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Unsubscribe…", exact: true })).toBeEnabled();
});

test("サイトマップの方式のフィードは、購読詳細に基準を出し、通信できないときは前回の記録を出す", async ({
  page,
  context,
}) => {
  const { server, blog, news } = seed();
  const ready = server.subscribe({ url: "https://block.example/news", title: "Block" });
  const baselineAt = "2026-11-20T09:00:00.000Z";
  ready.sitemap = { baselineAt: Date.parse(baselineAt), urlCount: 266, prefixes: ["/inside/"] };
  ready.lastFetchedAt = Date.parse("2026-11-21T09:00:00.000Z");
  const waiting = server.subscribe({ url: "https://runway.example/news", title: "Runway" });
  waiting.sitemap = { baselineAt: null, urlCount: null, prefixes: ["/news/", "/research/"] };
  blog.lastFetchedAt = Date.parse("2026-11-19T12:00:00.000Z");
  news.lastFetchedAt = Date.parse("2026-11-19T13:00:00.000Z");
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const confirmed = "/inside/ の 266 件を確認しました。新しい記事が出たら届きます。";

  await page.getByRole("button", { name: "Feed options: Block", exact: true }).click();
  await expect(dialog.getByText(confirmed, { exact: true })).toBeVisible();
  await expect(dialog.getByText("Sitemap baseline", { exact: true })).toBeVisible();
  await expect(
    dialog.locator("dt", { hasText: "Sitemap baseline" }).locator("+ dd time"),
  ).toHaveAttribute("datetime", baselineAt);
  await close.click();

  await page.getByRole("button", { name: "Feed options: Runway", exact: true }).click();
  await expect(dialog.getByText("最初の取得を待っています。", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Sitemap baseline", { exact: true })).toHaveCount(0);
  await close.click();

  // ふつうのフィード（カードの方式のフィードも、sendo は sitemap を null で返す）
  await page.getByRole("button", { name: "Feed options: Blog", exact: true }).click();
  await expect(dialog.locator("time").nth(0)).toHaveAttribute(
    "datetime",
    "2026-11-19T12:00:00.000Z",
  );
  await expect(dialog.locator(".sitemap-baseline")).toHaveCount(0);
  await expect(dialog.getByText("Sitemap baseline", { exact: true })).toHaveCount(0);
  await close.click();

  // 通信できなければ、取得時刻と同じく前回の記録を出す
  ready.sitemap = { baselineAt: Date.parse(baselineAt), urlCount: 300, prefixes: ["/inside/"] };
  await context.route("**/api/v1/feeds", (route) => route.abort("internetdisconnected"));
  await page.reload();
  await page.getByRole("button", { name: "Feed options: Block", exact: true }).click();
  await expect(
    dialog.getByText("取得時刻を更新できなかったため、前回の記録を表示しています。"),
  ).toBeVisible();
  await expect(dialog.getByText(confirmed, { exact: true })).toBeVisible();
  await close.click();

  // 一度も読めていないフィードでは、基準も出さない
  await page.getByRole("button", { name: "Feed options: News", exact: true }).click();
  await expect(dialog.getByText("取得時刻を確認できませんでした。")).toBeVisible();
  await expect(dialog.locator(".sitemap-baseline")).toHaveCount(0);
});

test("最新記事の公開日を表示し、フォルダをまたいで古い順に並べる", async ({ page, context }) => {
  const { server, blog, news } = seed();
  const old = "2023-04-03T12:00:00.000Z";
  const newer = "2026-11-18T12:00:00.000Z";
  server.deliver(news.id, { title: "最新", publishedAt: Date.parse(old) });
  server.deliver(news.id, { title: "古い記事", publishedAt: Date.parse("2022-01-01T12:00:00Z") });
  server.deliver(blog.id, { title: "新着", publishedAt: Date.parse(newer) });
  news.lastFetchedAt = Date.parse("2026-11-19T10:00:00.000Z");
  news.lastSuccessfulFetchAt = news.lastFetchedAt;
  const folder = server.createFolder("Archive");
  server.subscribe({ url: "https://empty.example/feed", title: "Empty feed", folderId: folder.id });
  await page.clock.setFixedTime(new Date("2026-11-19T12:00:00Z"));
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);

  const manage = page.getByRole("main");
  const rows = manage.locator(".feed-row");
  await expect(rows).toHaveCount(3);
  await expect(manage.getByRole("region", { name: "Tech", exact: true })).toBeVisible();
  const sort = manage.getByRole("combobox", { name: "並び順" });
  await sort.selectOption({ label: "最新記事が古い順" });
  await expect(rows.nth(0)).toContainText("News");
  await expect(rows.nth(0)).toContainText("2023/04/03（3年以上前）");
  await expect(rows.nth(1)).toContainText("Blog");
  await expect(rows.nth(2)).toContainText("同期済みの記事なし");

  await manage.getByRole("button", { name: "Feed options: News" }).click();
  const dialog = page.getByRole("dialog", { name: "News" });
  await expect(dialog.locator("time").nth(0)).toHaveAttribute("datetime", old);
  await expect(dialog.locator("time").nth(1)).toHaveAttribute(
    "datetime",
    "2026-11-19T10:00:00.000Z",
  );
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  server.deliver(news.id, { title: "新しい記事", publishedAt: Date.parse("2026-11-19T11:00:00Z") });
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect(rows.nth(0)).toContainText("Blog");
  await expect(rows.nth(1)).toContainText("News");
  await sort.selectOption({ label: "フォルダごと" });
  await expect(manage.getByRole("region", { name: "Tech", exact: true })).toBeVisible();
});

test("移動・フォルダの作成と名前変更・削除・購読解除はオフラインでも反映され、あとで同期する", async ({
  page,
  context,
}) => {
  const { server, folder, blog, news } = seed();
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const manage = page.getByRole("main");
  await expect(manage.locator(".feed-row")).toHaveCount(2);
  await context.setOffline(true);
  await manage
    .getByRole("region", { name: "Tech", exact: true })
    .getByRole("button", { name: /^Tech/ })
    .click();
  await manage
    .getByRole("combobox", { name: "Move News to folder", exact: true })
    .selectOption(folder.id);
  const tech = manage.getByRole("region", { name: "Tech", exact: true });
  await expect(tech.locator(".feed-row")).toHaveCount(2);
  await expect(tech.getByText("News", { exact: true })).toBeVisible();
  expect(server.feeds.get(news.id)?.folderId).toBeNull();

  await manage.getByRole("button", { name: "New folder", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Folder name", { exact: true }).fill("Design");
  await dialog.getByRole("button", { name: "Create folder", exact: true }).click();
  await expect(manage.getByRole("region", { name: "Design", exact: true })).toBeVisible();
  await manage.getByRole("button", { name: "Folder options: Design", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("Folder name", { exact: true }).fill("Reading");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(manage.getByRole("region", { name: "Reading", exact: true })).toBeVisible();

  await manage.getByRole("button", { name: "Folder options: Tech", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete folder…", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText("購読は続きます");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(tech.locator(".feed-row")).toHaveCount(2);
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete folder…", exact: true })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete folder", exact: true })
    .click();
  const loose = manage.getByRole("region", { name: "No folder", exact: true });
  await expect(loose.locator(".feed-row")).toHaveCount(2);
  await expect(tech).toHaveCount(0);

  await manage.getByRole("button", { name: "Feed options: Blog", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unsubscribe…", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(manage.locator(".feed-row")).toHaveCount(2);
  await page.getByRole("dialog").getByRole("button", { name: "Unsubscribe…", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unsubscribe", exact: true }).click();
  await expect(loose.locator(".feed-row")).toHaveCount(1);
  await page.reload();
  await expect(manage.locator(".feed-row")).toHaveCount(1);
  await expect(manage.getByRole("region", { name: "Reading", exact: true })).toBeVisible();

  await context.setOffline(false);
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect.poll(() => server.feeds.get(blog.id)?.deletedAt).not.toBeNull();
  await expect.poll(() => server.folders.get(folder.id)?.deletedAt).not.toBeNull();
  await expect
    .poll(() => [...server.folders.values()].some((f) => f.name === "Reading"))
    .toBe(true);
  await expect.poll(() => server.feeds.get(news.id)?.folderId).toBeNull();
});

test.describe("タッチ操作での表示名編集", () => {
  const size = { width: 320, height: 740 };
  test.use({ hasTouch: true, isMobile: true, screen: size, viewport: size });

  test("文字サイズが最小でも、入力欄は 16px 以上で画面幅に収まる", async ({ page, context }) => {
    const { server } = seed();
    server.putSetting("mobile", "reader.textSize", "xsmall");
    await routeFakeSendo(context, server);
    await page.goto("/manage");
    await signIn(page);
    await expect(page.locator("html")).toHaveAttribute("data-text-size", "xsmall");

    await page.getByRole("button", { name: "Edit display name: Blog", exact: true }).tap();
    const input = page.getByRole("textbox", { name: "Feed display name", exact: true });
    await expect(input).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
    // iOS のフォーカス拡大は Chromium で起きないので、入力欄の実際の文字サイズで確かめる。
    expect(
      await input.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
    ).toBeGreaterThanOrEqual(16);
  });
});

test("表示名をその場で編集し、オフラインの再起動にも残り、元の名前に戻せる", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const title = "Google Alert: Sendo -無関係";
  const feed = server.subscribe({ url: "https://example.org/alert", title });
  server.deliver(feed.id, { title: "Latest" });
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/manage");
  await signIn(page);

  const manage = page.getByRole("main");
  const row = manage.locator(".feed-row");
  const edit = (name: string) =>
    row.getByRole("button", { name: `Edit display name: ${name}`, exact: true });
  const reset = row.getByRole("button", { name: /^Reset display name:/ });
  const input = row.getByRole("textbox", { name: "Feed display name", exact: true });
  await expect(edit(title)).toBeVisible();
  await expect(reset).toHaveCount(0);

  await context.setOffline(true);
  await edit(title).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(title);
  await input.fill("取消");
  await input.press("Escape");
  await expect(edit(title)).toBeFocused();
  await edit(title).click();
  await input.fill("Sendo のニュース");
  await input.press("Enter");
  await expect(row.getByText("Sendo のニュース", { exact: true })).toBeVisible();
  await expect(edit("Sendo のニュース")).toBeFocused();
  await expect(row.getByText(title, { exact: true })).toHaveCount(0);
  await expect(reset).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(feed.displayName).toBeNull();

  await page.reload();
  await expect(reset).toBeVisible();
  await manage.getByRole("searchbox", { name: "Find a feed" }).fill("Sendo のニュース");
  await expect(row).toHaveCount(1);
  await context.setOffline(false);
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const sync = page.getByRole("button", { name: "Sync now", exact: true });
  await menu.click();
  await sync.click();
  await expect.poll(() => feed.displayName).toBe("Sendo のニュース");

  const feedLink = page
    .getByRole("navigation", { name: "Feeds", exact: true })
    .getByRole("link", { name: /^Sendo のニュース/ });
  await feedLink.click();
  await expect(
    page.getByRole("heading", { name: "Sendo のニュース", exact: true }).first(),
  ).toBeVisible();
  await page.goto("/manage");
  await reset.click();
  await expect(edit(title)).toBeFocused();
  await expect(reset).toHaveCount(0);
  await menu.click();
  await sync.click();
  await expect.poll(() => feed.displayName).toBeNull();
  expect(feed.title).toBe(title);
});

test("追加の候補は URL を変えたら消し、購読したフィードを管理画面に表示する。OPML は必要なときに開く", async ({
  page,
  context,
}) => {
  const { server } = seed();
  const workspace = server.createWorkspace("default");
  server.discoverable.set("https://new.example/", [
    { url: "https://new.example/feed", title: "New feed" },
  ]);
  server.fetchable.set("https://new.example/feed", "New feed");
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const manage = page.getByRole("main");
  await expect(manage.locator(".feed-row")).toHaveCount(2);
  await manage
    .getByRole("region", { name: "Tech", exact: true })
    .getByRole("button", { name: /^Tech/ })
    .click();
  await manage.getByRole("searchbox").fill("no match");
  await manage.getByRole("button", { name: "Add feed", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add feed", exact: true });
  await dialog.getByLabel("Website or feed URL").fill("https://new.example/");
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Subscribe", exact: true })).toBeVisible();
  await dialog.getByLabel("Website or feed URL").fill("https://other.example/");
  await expect(dialog.getByRole("button", { name: "Subscribe", exact: true })).toHaveCount(0);
  await dialog.getByLabel("Website or feed URL").fill("https://new.example/");
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  await dialog.getByLabel("Folder", { exact: true }).selectOption({ label: "Tech" });
  await dialog.getByRole("group", { name: "Feeds" }).locator("summary").click();
  await dialog.getByLabel("Workspace", { exact: true }).selectOption(workspace.id);
  await dialog.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page).toHaveURL(/\/manage$/);
  await expect(
    manage
      .getByRole("region", { name: "Tech", exact: true })
      .getByText("New feed", { exact: true }),
  ).toBeVisible();

  await manage.getByRole("button", { name: "Import OPML", exact: true }).click();
  const importing = page.getByRole("dialog", { name: "Import OPML", exact: true });
  await importing.getByLabel("OPML file").setInputFiles({
    name: "feeds.opml",
    mimeType: "text/x-opml",
    buffer: Buffer.from('<opml><body><outline xmlUrl="https://opml.example/feed"/></body></opml>'),
  });
  await expect(importing).toContainText("1 件の登録を受け付けました。");
  expect(server.opmlImports).toHaveLength(1);
});

test("購読の数の上限で断られたら、日本語の文を出して購読は増やさず、購読を解除すればやり直せる。ほかの理由は今までどおりの文", async ({
  page,
  context,
}) => {
  const { server } = seed();
  // 有効な購読は seed の 2 本で、上限ちょうど（sendo の subscriptions.md の 3）
  server.subscriptionLimit = 2;
  server.discoverable.set("https://new.example/", [
    { url: "https://new.example/feed", title: "New feed" },
  ]);
  server.fetchable.set("https://new.example/feed", "New feed");
  // 候補はあるが、フィードとして取れない（feed_not_found）
  server.discoverable.set("https://gone.example/", [
    { url: "https://gone.example/feed", title: "Gone feed" },
  ]);
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const manage = page.getByRole("main");
  await expect(manage.locator(".feed-row")).toHaveCount(2);
  await manage.getByRole("button", { name: "Add feed", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add feed", exact: true });
  const subscribe = dialog.getByRole("button", { name: "Subscribe", exact: true });

  await dialog.getByLabel("Website or feed URL").fill("https://new.example/");
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  await subscribe.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "購読の数の上限に達しているため、購読できません。ほかのフィードの購読を解除してからやり直してください。",
  );
  await expect(dialog).not.toContainText("subscription limit");
  expect(server.subscribeRequests.at(-1)).toMatchObject({ url: "https://new.example/feed" });
  await expect(subscribe).toBeEnabled();
  await expect(manage.locator(".feed-row")).toHaveCount(2);

  // ほかの理由で断られたときの文は変えない
  await dialog.getByLabel("Website or feed URL").fill("https://gone.example/");
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  await subscribe.click();
  await expect(dialog.getByRole("alert")).toHaveText("フィードが見つかりませんでした。");

  // 案内どおりにほかのフィードの購読を解除すれば（操作キューに積んだ解除を先に送る）、やり直して購読できる
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await manage.getByRole("button", { name: "Feed options: News", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unsubscribe…", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unsubscribe", exact: true }).click();
  await expect(manage.locator(".feed-row")).toHaveCount(1);
  await manage.getByRole("button", { name: "Add feed", exact: true }).click();
  await dialog.getByLabel("Website or feed URL").fill("https://new.example/");
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  await subscribe.click();
  await expect(dialog).not.toBeVisible();
  await expect(manage.getByText("New feed", { exact: true })).toBeVisible();
});

test("狭い画面で長い名前・URL も収まり、メニューをキーボードで閉じられる", async ({
  page,
  context,
}) => {
  const { server, folder } = seed();
  const title = "LongFeedTitle".repeat(20);
  server.createFolder("LongFolder".repeat(10));
  server.subscribe({
    url: "https://untrusted.example/feed",
    title: "<img src=x onerror=alert(1)>",
  });
  server.subscribe({
    url: `https://long.example/${"long".repeat(80)}`,
    title,
    folderId: folder.id,
  });
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/manage");
  await signIn(page);
  const manage = page.getByRole("main");
  await expect(manage.locator(".feed-row")).toHaveCount(4);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(manage.locator("img")).toHaveCount(0);
  await manage.getByRole("button", { name: `Feed options: ${title}`, exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
});
