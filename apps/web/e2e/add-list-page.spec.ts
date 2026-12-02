import { expect, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * フィードのないサイトの URL を、記事の一覧のページとしてプレビューしてから購読する（sendo の
 * page-feed-discovery.md の 12）
 */

const SITE = "https://news.example/";

function seed() {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const workspace = server.createWorkspace("default");
  server.subscribe({
    url: "https://blog.example/feed.xml",
    title: "Blog",
    workspaceId: workspace.id,
  });
  return { server, workspace };
}

async function openAddFeed(page: Page) {
  const manage = page.getByRole("main");
  await expect(manage.locator(".feed-row")).toHaveCount(1);
  await manage.getByRole("button", { name: "Add feed", exact: true }).click();
  return page.getByRole("dialog", { name: "Add feed", exact: true });
}

const previewRequests = (server: FakeSendo) =>
  server.requests.filter((request) => request.startsWith("GET /feeds/preview")).length;

test("フィードのないサイトの URL で、見つかる記事を文字のまま出し、一覧のページのフィードとして購読する", async ({
  page,
  context,
}) => {
  const { server, workspace } = seed();
  server.discoverable.set(SITE, []);
  server.previewable.set(SITE, {
    url: "https://news.example/list",
    title: "Example <b>News</b>",
    articles: [
      {
        url: "https://news.example/posts/1",
        title: "<b>太字</b>の記事",
        publishedAt: "2026-11-30T00:00:00.000Z",
        otherHost: false,
      },
      {
        url: "https://media.example/interview",
        title: "外のインタビュー",
        publishedAt: null,
        otherHost: true,
      },
      { url: "javascript:alert(1)", title: "危ない URL", publishedAt: null, otherHost: false },
    ],
  });
  let release = () => {};
  server.previewGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  const input = dialog.getByLabel("Website or feed URL");
  const find = dialog.getByRole("button", { name: "Find", exact: true });
  await input.fill(SITE);
  await find.click();

  // 待っている間は、待っている表示を出し、もう一度は頼めない
  await expect(dialog.getByRole("status")).toHaveText(
    "フィードが見つからないため、記事の一覧のページとして読んでいます…",
  );
  await expect(find).toBeDisabled();
  await expect(input).toBeDisabled();
  await expect.poll(() => previewRequests(server)).toBe(1);
  release();

  const pageGroup = dialog.getByRole("group", { name: "List page", exact: true });
  await expect(pageGroup).toContainText("Example <b>News</b>");
  await expect(pageGroup).toContainText("https://news.example/list");
  await expect(pageGroup).toContainText("記事（3 件）");
  const articles = dialog.getByRole("list", { name: "Articles found", exact: true });
  const items = articles.getByRole("listitem");
  await expect(items).toHaveCount(3);
  // タイトルの HTML の文字は、要素にせず文字のまま出す
  await expect(items.nth(0).getByRole("link")).toHaveText("<b>太字</b>の記事");
  await expect(items.nth(0).getByRole("link")).toHaveAttribute(
    "href",
    "https://news.example/posts/1",
  );
  await expect(dialog.locator("b")).toHaveCount(0);
  await expect(items.nth(0).locator("time")).toHaveText("2026/11/30");
  await expect(items.nth(0)).not.toContainText("Other site");
  await expect(items.nth(1)).toContainText("Other site");
  await expect(items.nth(1)).toContainText("media.example");
  // http ／ https でない URL はリンクにしない
  await expect(items.nth(2)).toContainText("危ない URL");
  await expect(items.nth(2).getByRole("link")).toHaveCount(0);

  await pageGroup.locator("summary").click();
  await dialog.getByLabel("Workspace", { exact: true }).selectOption(workspace.id);
  await dialog.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(server.subscribeRequests.at(-1)).toMatchObject({ url: SITE });
  await expect(
    page.getByRole("main").getByText("Example <b>News</b>", { exact: true }),
  ).toBeVisible();
  expect(previewRequests(server)).toBe(1);
});

test("フィードのあるサイトでは、プレビューを頼まずにフィードの候補を出す", async ({
  page,
  context,
}) => {
  const { server } = seed();
  server.discoverable.set(SITE, [{ url: "https://news.example/feed", title: "News feed" }]);
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  await dialog.getByLabel("Website or feed URL").fill(SITE);
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  const feeds = dialog.getByRole("group", { name: "Feeds", exact: true });
  await expect(feeds.getByRole("radio", { name: /News feed/ })).toBeChecked();
  await expect(dialog.getByRole("group", { name: "List page" })).toHaveCount(0);
  expect(previewRequests(server)).toBe(0);
});

test("記事のないサイト、robots.txt で許されていないサイト、混んでいるときは、理由を文で出す", async ({
  page,
  context,
}) => {
  const { server } = seed();
  const empty = "https://empty.example/";
  const robots = "https://robots.example/";
  const busy = "https://busy.example/";
  for (const url of [empty, robots, busy]) server.discoverable.set(url, []);
  server.previewable.set(empty, { url: empty, title: "Empty", articles: [] });
  server.previewable.set(robots, { status: 422, code: "robots_disallowed" });
  server.previewable.set(busy, { status: 503, code: "preview_busy" });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  const find = async (url: string) => {
    await dialog.getByLabel("Website or feed URL").fill(url);
    await dialog.getByRole("button", { name: "Find", exact: true }).click();
  };

  await find(empty);
  await expect(dialog.getByRole("alert")).toHaveText(
    "フィードが見つからず、記事の一覧のページとして読んでも記事を見つけられませんでした。",
  );
  await find(robots);
  await expect(dialog.getByRole("alert")).toHaveText(
    "このサイトの robots.txt で、記事の一覧のページを読むことが許されていません。",
  );
  await find(busy);
  await expect(dialog.getByRole("alert")).toHaveText(
    "Sendo がほかのページを読んでいるところです。少し待ってからやり直してください。",
  );
  await expect(dialog.getByRole("button", { name: "Subscribe", exact: true })).toHaveCount(0);
});

test("プレビューの API のない sendo では、今と同じくフィードが見つからなかったと出す", async ({
  page,
  context,
}) => {
  const { server } = seed();
  server.previewSupported = false;
  server.discoverable.set(SITE, []);
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  await dialog.getByLabel("Website or feed URL").fill(SITE);
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "この URL にはフィードが見つかりませんでした。",
  );
  expect(previewRequests(server)).toBe(1);
  await expect(dialog.getByRole("button", { name: "Subscribe", exact: true })).toHaveCount(0);
});
