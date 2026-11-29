import { expect, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * 記事の画面のタグ（docs/decisions/tags.md の 1、5）。同期で受け取ったタグと記事のタグから、付いて
 * いるタグの名前を見出しの下に並べ、次の同期で変わったものに替える
 */
test("記事の画面に付いているタグを出し、次の同期で付く・外れる・名前が変わるのに合わせる", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const article = server.deliver(feed.id, { title: "GPU の新製品", publishedAt: Date.now() });
  const ai = server.addTag("AI");
  server.advance(1);
  const security = server.addTag("セキュリティ");
  server.advance(1);
  const gpu = server.addTag("<b>NVIDIA</b>");
  server.setArticleTag(article.id, gpu.id, { kind: "auto", on: true });
  server.setArticleTag(article.id, ai.id, { kind: "manual", on: true });
  // 手で外したタグは出さない
  server.setArticleTag(article.id, security.id, { kind: "manual", on: false });
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);

  await page.locator(".article-list .row .item").first().click();
  const view = page.locator(".article-view");
  await expect(view.getByRole("heading", { level: 1 })).toHaveText("GPU の新製品");
  const tags = view.getByRole("list", { name: "Tags" }).getByRole("listitem");
  // 名前は文字のまま出す（HTML として扱わない）
  await expect(tags).toHaveText(["AI", "<b>NVIDIA</b>"]);

  // ほかの端末で外した、自動の判定で付いた、名前を変えた
  server.setArticleTag(article.id, ai.id, { kind: "manual", on: false });
  server.setArticleTag(article.id, security.id, { kind: "auto", on: true });
  server.renameTag(gpu.id, "GPU");
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(tags).toHaveText(["セキュリティ", "GPU"]);

  // タグを消すと出なくなり、付いているタグがなければ並びごと出さない
  server.deleteTag(gpu.id);
  server.removeArticleTag(article.id, security.id);
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(view.getByRole("list", { name: "Tags" })).toHaveCount(0);
});

/**
 * 記事の画面でのタグの付け外しと、手直しの取り消し（docs/decisions/tags.md の 3・5）。押したらすぐ
 * 画面に出し、同期で sendo に送る
 */
test("記事の画面で、タグを外す・付ける・自動に戻すと、すぐに出て、同期のあとも変わらない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const article = server.deliver(feed.id, { title: "GPU の新製品", publishedAt: Date.now() });
  const ai = server.addTag("AI");
  server.advance(1);
  const security = server.addTag("セキュリティ");
  server.advance(1);
  const gpu = server.addTag("NVIDIA");
  server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
  server.setArticleTag(article.id, security.id, { kind: "manual", on: true });
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);

  await page.locator(".article-list .row .item").first().click();
  const view = page.locator(".article-view");
  const tags = view.getByRole("list", { name: "Tags" }).getByRole("listitem");
  await expect(tags).toHaveText(["AI", "セキュリティ"]);

  // 外す（見出しの下のタグのボタン）
  await view.getByRole("button", { name: "Remove AI" }).click();
  await expect(tags).toHaveText(["セキュリティ"]);

  // 付ける・自動に戻す（タグの窓）。付いているタグには付けるを出さず、手直しのないタグには
  // 自動に戻すを出さない
  await view.getByRole("button", { name: "Edit tags" }).click();
  const dialog = page.getByRole("dialog", { name: "Tags" });
  const choice = (name: string) => dialog.getByRole("listitem").filter({ hasText: name });
  await expect(choice("AI").getByRole("button")).toHaveText(["Add", "Reset to auto"]);
  await expect(choice("セキュリティ").getByRole("button")).toHaveText(["Reset to auto"]);
  await expect(choice("NVIDIA").getByRole("button")).toHaveText(["Add"]);
  await dialog.getByRole("button", { name: "Add NVIDIA" }).click();
  await dialog.getByRole("button", { name: "Reset セキュリティ to auto" }).click();
  await expect(choice("NVIDIA").getByRole("button")).toHaveText(["Reset to auto"]);
  await expect(choice("セキュリティ").getByRole("button")).toHaveText(["Add"]);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(tags).toHaveText(["NVIDIA"]);

  // 同期で sendo に送り、そのあとも同じに見える
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect
    .poll(() => server.articleTagRequests)
    .toEqual([
      `PUT ${article.id} ${ai.id} off`,
      `PUT ${article.id} ${gpu.id} on`,
      `DELETE ${article.id} ${security.id}`,
    ]);
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(tags).toHaveText(["NVIDIA"]);

  // 自動のタグ付けが判定し直して、取り消したタグが付き直る
  server.setArticleTag(article.id, security.id, { kind: "auto", on: true });
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(tags).toHaveText(["セキュリティ", "NVIDIA"]);
});

test("タグが 1 つもなければ、タグのボタンも出さない", async ({ page, context }) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.deliver(feed.id, { title: "記事", publishedAt: Date.now() });
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  await page.locator(".article-list .row .item").first().click();
  const view = page.locator(".article-view");
  await expect(view.getByRole("heading", { level: 1 })).toHaveText("記事");
  await expect(view.getByRole("button", { name: "Edit tags" })).toHaveCount(0);
});

/**
 * サイドバーのタグの箱と、タグで絞った一覧（docs/decisions/tags.md の 6・7）
 */
test.describe("サイドバーのタグの箱", () => {
  test("Feeds の上にタグの箱が並び、押すとそのタグの記事の一覧が出て、読むと数が減る", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    const now = Date.now();
    const gpu = server.deliver(feed.id, { title: "GPU の新製品", publishedAt: now - 1000 });
    const llm = server.deliver(feed.id, { title: "LLM の論文", publishedAt: now - 2000 });
    const other = server.deliver(feed.id, { title: "天気", publishedAt: now - 3000 });
    const ai = server.addTag("AI");
    server.advance(1);
    const security = server.addTag("セキュリティ");
    server.setArticleTag(gpu.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(llm.id, ai.id, { kind: "manual", on: true });
    server.setArticleTag(other.id, security.id, { kind: "manual", on: false });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);

    const sidebar = page.getByRole("navigation", { name: "Feeds" });
    const aiBox = sidebar.locator(`a[href="/tags/${ai.id}"]`);
    await expect(aiBox).toContainText("2");
    // 未読のないタグは、既定の Unread tags only で隠す
    const securityBox = sidebar.locator(`a[href="/tags/${security.id}"]`);
    const unreadTagsOnly = sidebar.getByRole("button", { name: "Unread tags only" });
    await expect(unreadTagsOnly).toHaveAttribute("aria-pressed", "true");
    await expect(securityBox).toHaveCount(0);
    // 切ると、付いている記事のないタグも、範囲を選んでいなければ箱を出す（未読なし）
    await unreadTagsOnly.click();
    await expect(securityBox).toBeVisible();
    await expect(securityBox.locator(".count")).toHaveCount(0);

    await aiBox.click();
    await expect(page).toHaveURL(new RegExp(`/tags/${ai.id}$`));
    const list = page.locator(".article-list");
    await expect(list.locator("h2")).toContainText("AI");
    await expect(list.locator(".row")).toHaveCount(2);
    await expect(list.locator(".row").first()).toContainText("GPU の新製品");
    // まとめて既読はまだ置かない
    await expect(list.getByRole("button", { name: "Mark all as read" })).toHaveCount(0);

    // 開くと既読になり、数が減る
    await list.locator(".row .item").first().click();
    await expect(aiBox).toContainText("1");

    // 読み込み直しても、戻る・進むでも、同じ一覧に戻る
    await page.reload();
    await expect(page).toHaveURL(new RegExp(`/tags/${ai.id}`));
    await expect(list.locator("h2")).toContainText("AI");
    await page.goBack();
    await page.goForward();
    await expect(list.locator("h2")).toContainText("AI");

    // Feeds の Unread feeds only は、タグの箱に効かない
    await sidebar.getByRole("button", { name: "Unread feeds only" }).click();
    await expect(sidebar.getByRole("button", { name: "Unread feeds only" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(securityBox).toBeVisible();
    // 既定と違う値だけを預ける
    await expect
      .poll(() => server.settingsOf("desktop"))
      .toEqual({ "reader.hideReadFeeds": true, "reader.hideReadTags": false });
    // Unread tags only を入れ直すと隠れ、既定に戻った項目は消す
    await unreadTagsOnly.click();
    await expect(securityBox).toHaveCount(0);
    await expect(aiBox).toBeVisible();
    await expect.poll(() => server.settingsOf("desktop")).toEqual({ "reader.hideReadFeeds": true });

    // 同期で記事のタグが変わると、数と一覧が変わる
    server.setArticleTag(other.id, ai.id, { kind: "auto", on: true });
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(aiBox).toContainText("2");
    await expect(list.locator(".row").filter({ hasText: "天気" })).toHaveCount(1);
  });

  test("読み進めてどのタグも未読がなくなっても開いているタグは出し、ほかへ移ると見出しと Unread tags only だけになる", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    const tagged = server.deliver(feed.id, { title: "AI の記事" });
    server.deliver(feed.id, { title: "タグのない記事" });
    const ai = server.addTag("AI");
    server.setArticleTag(tagged.id, ai.id, { kind: "auto", on: true });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);

    const sidebar = page.getByRole("navigation", { name: "Feeds" });
    const aiBox = sidebar.locator(`a[href="/tags/${ai.id}"]`);
    const unreadTagsOnly = sidebar.getByRole("button", { name: "Unread tags only" });
    const empty = sidebar.getByText("未読のあるタグはありません。");
    await expect(aiBox).toContainText("1");
    await expect(empty).toHaveCount(0);

    // タグの箱を押して読むと未読がなくなるが、開いているタグは出したまま（空のときの文は出さない）
    await aiBox.click();
    const list = page.locator(".article-list");
    await expect(list.locator("h2")).toContainText("AI");
    await list.locator(".row .item").first().click();
    await expect(page.locator(".article-view").getByRole("heading", { level: 1 })).toHaveText(
      "AI の記事",
    );
    await expect(aiBox.locator(".count")).toHaveCount(0);
    await expect(aiBox).toBeVisible();
    await expect(aiBox).toHaveAttribute("aria-current", "page");
    await expect(empty).toHaveCount(0);

    // ほかの一覧へ移ると隠れ、見出しと切り替えは残る
    await sidebar.getByRole("link", { name: /^All/ }).click();
    await expect(aiBox).toHaveCount(0);
    await expect(unreadTagsOnly).toBeVisible();
    await expect(empty).toBeVisible();

    // 同じ種類の端末で切った値が届くと、未読のないタグも出す
    server.putSetting("desktop", "reader.hideReadTags", false);
    await sidebar.getByRole("button", { name: "Sync now" }).click();
    await expect(unreadTagsOnly).toHaveAttribute("aria-pressed", "false");
    await expect(aiBox).toBeVisible();
    await expect(empty).toHaveCount(0);
  });

  test("タグが 1 つもなければ、Tags の見出しも Unread tags only も出さない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    server.deliver(feed.id, { title: "記事" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    const sidebar = page.getByRole("navigation", { name: "Feeds" });
    await expect(sidebar.getByRole("link", { name: /Blog/ })).toBeVisible();
    await expect(sidebar.locator(".heading", { hasText: "Tags" })).toHaveCount(0);
    await expect(sidebar.getByRole("button", { name: "Unread tags only" })).toHaveCount(0);
    await expect(sidebar.getByText("未読のあるタグはありません。")).toHaveCount(0);
  });

  test("箱の数と一覧は今のワークスペースの記事だけ。範囲の内に記事のないタグの箱は出さない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    server.workspacesSupported = true;
    const work = server.createWorkspace("Work");
    const home = server.createWorkspace("Home");
    const misc = server.createWorkspace("Misc");
    const miscFeed = server.subscribe({ url: "https://misc.example/feed", workspaceId: misc.id });
    server.deliver(miscFeed.id, { title: "タグのない記事" });
    const workFeed = server.subscribe({ url: "https://work.example/feed", workspaceId: work.id });
    const homeFeed = server.subscribe({ url: "https://home.example/feed", workspaceId: home.id });
    const workArticle = server.deliver(workFeed.id, { title: "仕事の記事" });
    const homeArticle = server.deliver(homeFeed.id, { title: "家の記事" });
    const ai = server.addTag("AI");
    server.advance(1);
    const anime = server.addTag("アニメ");
    server.setArticleTag(workArticle.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(homeArticle.id, ai.id, { kind: "auto", on: true });
    server.setArticleTag(homeArticle.id, anime.id, { kind: "auto", on: true });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);

    const sidebar = page.getByRole("navigation", { name: "Feeds" });
    const aiBox = sidebar.locator(`a[href="/tags/${ai.id}"]`);
    const animeBox = sidebar.locator(`a[href="/tags/${anime.id}"]`);
    const switcher = page.getByRole("button", { name: /^Workspaces:/ });
    const scope = page.getByRole("dialog", { name: "Workspaces", exact: true });
    const select = async (name: string) => {
      await switcher.click();
      await scope.getByRole("button", { name, exact: true }).click();
      await scope.getByRole("button", { name: "Close", exact: true }).click();
    };
    await expect(aiBox).toContainText("2");
    await expect(animeBox).toContainText("1");
    // 未読で隠すのとは別に、範囲で絞ることを確かめるため、Unread tags only を切る
    const unreadTagsOnly = sidebar.getByRole("button", { name: "Unread tags only" });
    await unreadTagsOnly.click();
    await expect(unreadTagsOnly).toHaveAttribute("aria-pressed", "false");

    await select("Only Work");
    await expect(aiBox).toContainText("1");
    await expect(animeBox).toHaveCount(0);
    await aiBox.click();
    const list = page.locator(".article-list");
    await expect(list.locator(".row")).toHaveCount(1);
    await expect(list.locator(".row")).toContainText("仕事の記事");

    await select("Only Home");
    await expect(animeBox).toContainText("1");
    await expect(list.locator(".row")).toHaveCount(1);
    await expect(list.locator(".row")).toContainText("家の記事");

    // 範囲の外の記事にしか付いていないタグの一覧では、名前を出さない（その場で範囲を替えたときも）
    await animeBox.click();
    await expect(list.locator("h2")).toContainText("アニメ");
    await select("Only Work");
    await expect(aiBox).toContainText("1");
    await expect(animeBox).toHaveCount(0);
    await expect(list.locator("h2")).toContainText("Tags");
    await expect(list.locator("h2")).not.toContainText("アニメ");
    await expect(page).not.toHaveTitle(/アニメ/);
    // 読み込み直しても同じ
    await page.reload();
    await expect(aiBox).toContainText("1");
    await expect(list.locator("h2")).toContainText("Tags");
    await expect(list.locator("h2")).not.toContainText("アニメ");
    await expect(page).not.toHaveTitle(/アニメ/);
    await expect(list.locator(".row")).toHaveCount(0);

    // 範囲の内の記事に付いたタグがなければ、見出しごと出さない（空のときの文も出さない）
    await select("Only Misc");
    await expect(sidebar.getByRole("link", { name: /^All/ })).toContainText("1");
    await expect(aiBox).toHaveCount(0);
    await expect(sidebar.locator(".heading", { hasText: "Tags" })).toHaveCount(0);
    await expect(unreadTagsOnly).toHaveCount(0);
    await expect(sidebar.getByText("未読のあるタグはありません。")).toHaveCount(0);
  });

  test("同期の最後のほうのページでタグが届いても、タグの一覧を開いたまま待って出す", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    const article = server.deliver(feed.id, { title: "GPU の新製品" });
    server.deliver(feed.id, { title: "天気" });
    const ai = server.addTag("AI");
    server.setArticleTag(article.id, ai.id, { kind: "auto", on: true });
    // 1 ページに 1 行ずつ送る。タグと記事のタグは、最後のほうのページで届く
    server.pageSize = 1;
    await routeFakeSendo(context, server);
    await page.goto(`/tags/${ai.id}`);
    await signIn(page);
    const list = page.locator(".article-list");
    await expect(list.locator("h2")).toContainText("AI");
    await expect(list.locator(".row")).toHaveCount(1);
    // 同期を取り終えたあとも、開いたまま
    await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled();
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled();
    await expect(page).toHaveURL(new RegExp(`/tags/${ai.id}$`));
    await expect(list.locator(".row")).toHaveCount(1);
  });

  test("手元にないタグの一覧を開くと、同期を取り終えたあとに All に戻す", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    server.deliver(feed.id, { title: "記事 1" });
    server.deliver(feed.id, { title: "記事 2" });
    // 1 ページに 1 行ずつ送り、最後のページには購読もフォルダもワークスペースも載らない
    server.pageSize = 1;
    await routeFakeSendo(context, server);
    await page.goto("/tags/tag-gone");
    await signIn(page);
    await expect(page).toHaveURL(/\/$/);
  });
});
