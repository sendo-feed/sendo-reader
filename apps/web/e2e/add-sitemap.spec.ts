import { expect, type Locator, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * 同じホストの記事のカードがないサイトを、プレビューのサイトマップの区切りの候補から 1〜5 個選んで購読する
 * （sendo の page-feed-sitemaps.md の 1、3、13）
 */

const SITE = "https://block.example/news";

type Groups = { prefix: string; count: number; examples: string[] }[];

const GROUPS: Groups = [
  { prefix: "/documents/", count: 3, examples: ["https://block.example/documents/a.pdf"] },
  {
    prefix: "/inside/",
    count: 42,
    examples: [
      "https://block.example/inside/<b>one</b>",
      "https://block.example/inside/two",
      "https://block.example/inside/three",
    ],
  },
  { prefix: "/careers/", count: 7, examples: [] },
];

function seed() {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const workspace = server.createWorkspace("default");
  server.subscribe({
    url: "https://blog.example/feed.xml",
    title: "Blog",
    workspaceId: workspace.id,
  });
  server.discoverable.set(SITE, []);
  return { server, workspace };
}

async function openAddFeed(page: Page) {
  const manage = page.getByRole("main");
  await expect(manage.locator(".feed-row")).toHaveCount(1);
  await manage.getByRole("button", { name: "Add feed", exact: true }).click();
  return page.getByRole("dialog", { name: "Add feed", exact: true });
}

async function find(dialog: Locator, url: string) {
  await dialog.getByLabel("Website or feed URL").fill(url);
  await dialog.getByRole("button", { name: "Find", exact: true }).click();
}

async function chooseWorkspace(dialog: Locator, workspaceId: string) {
  await dialog.getByRole("group", { name: "List page", exact: true }).locator("summary").click();
  await dialog.getByLabel("Workspace", { exact: true }).selectOption(workspaceId);
}

test("区切りの候補を件数の多い順に、例の URL を文字のまま出し、選んだ区切りで購読する", async ({
  page,
  context,
}) => {
  const { server, workspace } = seed();
  server.previewable.set(SITE, {
    url: SITE,
    title: "Block",
    articles: [],
    sitemap: { partial: true, groups: GROUPS },
  });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  await find(dialog, SITE);

  const sections = dialog.getByRole("list", { name: "Sitemap sections", exact: true });
  const items = sections.locator(":scope > li");
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText("/inside/");
  await expect(items.nth(0)).toContainText("42 件");
  await expect(items.nth(1)).toContainText("/careers/");
  await expect(items.nth(2)).toContainText("/documents/");
  // 例の URL は、リンクにも要素にもせず、文字のまま出す
  const examples = dialog.getByRole("list", { name: "Examples of /inside/", exact: true });
  await expect(examples.getByRole("listitem")).toHaveText([
    "https://block.example/inside/<b>one</b>",
    "https://block.example/inside/two",
    "https://block.example/inside/three",
  ]);
  await expect(sections.getByRole("link")).toHaveCount(0);
  await expect(dialog.locator("b")).toHaveCount(0);
  // 途中まで読んだことを出す
  await expect(dialog).toContainText("サイトマップを途中まで読んで止めた");
  // カードがないので、方式は選ばせない
  await expect(dialog.getByRole("group", { name: "Subscribe with" })).toHaveCount(0);

  await chooseWorkspace(dialog, workspace.id);
  const subscribe = dialog.getByRole("button", { name: "Subscribe", exact: true });
  await expect(subscribe).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /\/inside\// }).check();
  await expect(subscribe).toBeEnabled();
  await subscribe.click();
  await expect(dialog).not.toBeVisible();
  expect(server.subscribeRequests.at(-1)).toEqual({
    url: SITE,
    folderId: null,
    workspaceId: workspace.id,
    sitemapPrefixes: ["/inside/"],
  });
  await expect(page.getByRole("main").getByText("Block (/inside/)", { exact: true })).toBeVisible();
});

test("区切りは 5 個まで選べ、6 個目は選べない。0 個では購読を押せず、5 個ちょうどで購読できる", async ({
  page,
  context,
}) => {
  const { server, workspace } = seed();
  const groups: Groups = Array.from({ length: 7 }, (_, index) => ({
    prefix: `/s${index + 1}/`,
    count: 70 - index,
    examples: [],
  }));
  server.previewable.set(SITE, {
    url: SITE,
    title: "Block",
    articles: [],
    sitemap: { partial: false, groups },
  });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  await find(dialog, SITE);
  await chooseWorkspace(dialog, workspace.id);
  await expect(dialog).not.toContainText("途中まで");
  const subscribe = dialog.getByRole("button", { name: "Subscribe", exact: true });
  const box = (prefix: string) => dialog.getByRole("checkbox", { name: new RegExp(prefix) });

  await expect(subscribe).toBeDisabled();
  for (const index of [1, 2, 3, 4, 5]) await box(`/s${index}/`).check();
  await expect(box("/s6/")).toBeDisabled();
  await expect(box("/s7/")).toBeDisabled();
  await expect(box("/s5/")).toBeEnabled();
  await expect(dialog).toContainText("5 / 5 個を選んでいます。");

  // 1 つ外すと、また選べる
  await box("/s1/").uncheck();
  await expect(box("/s6/")).toBeEnabled();
  await box("/s6/").check();
  await expect(box("/s1/")).toBeDisabled();

  // 全部外すと、購読を押せない
  for (const index of [2, 3, 4, 5, 6]) await box(`/s${index}/`).uncheck();
  await expect(subscribe).toBeDisabled();
  await expect(dialog).toContainText("0 / 5 個を選んでいます。");

  // 5 個ちょうどを選ぶと購読でき、5 個とも送る
  for (const index of [7, 5, 3, 2, 1]) await box(`/s${index}/`).check();
  await expect(box("/s4/")).toBeDisabled();
  await subscribe.click();
  await expect(dialog).not.toBeVisible();
  // 選んだ区切りは、候補の並び（件数の多い順）で送る
  expect(server.subscribeRequests.at(-1)).toMatchObject({
    sitemapPrefixes: ["/s1/", "/s2/", "/s3/", "/s5/", "/s7/"],
  });
});

test("区切りを選んだあとにもう一度 Find すると、前の選択は消える", async ({ page, context }) => {
  const { server, workspace } = seed();
  server.previewable.set(SITE, {
    url: SITE,
    title: "Block",
    articles: [],
    sitemap: { partial: false, groups: GROUPS },
  });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  await find(dialog, SITE);
  await chooseWorkspace(dialog, workspace.id);
  const inside = dialog.getByRole("checkbox", { name: /\/inside\// });
  const subscribe = dialog.getByRole("button", { name: "Subscribe", exact: true });
  await inside.check();
  await dialog.getByRole("checkbox", { name: /\/careers\// }).check();
  await expect(subscribe).toBeEnabled();

  await dialog.getByRole("button", { name: "Find", exact: true }).click();
  await expect
    .poll(() => server.requests.filter((r) => r.startsWith("GET /feeds/preview")).length)
    .toBe(2);
  await expect(inside).not.toBeChecked();
  await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(dialog).toContainText("0 / 5 個を選んでいます。");
  await expect(subscribe).toBeDisabled();
});

test("途中まで読んで区切りの候補がないときは、カードがあればカードの方式にし、なければ次にすることを出す", async ({
  page,
  context,
}) => {
  const { server, workspace } = seed();
  const empty = "https://empty-sitemap.example/";
  server.discoverable.set(empty, []);
  server.previewable.set(SITE, {
    url: SITE,
    title: "Block",
    articles: [
      {
        url: "https://media.example/interview",
        title: "外のインタビュー",
        publishedAt: null,
        otherHost: true,
      },
    ],
    sitemap: { partial: true, groups: [] },
  });
  server.previewable.set(empty, {
    url: empty,
    title: "Empty",
    articles: [],
    sitemap: { partial: true, groups: [] },
  });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  const subscribe = dialog.getByRole("button", { name: "Subscribe", exact: true });

  // カードがあれば、カードの方式を選んだ状態で出し、そのまま購読できる
  await find(dialog, SITE);
  const method = dialog.getByRole("group", { name: "Subscribe with", exact: true });
  await expect(method.getByRole("radio", { name: "Article cards", exact: true })).toBeChecked();
  await expect(dialog.getByRole("list", { name: "Articles found", exact: true })).toBeVisible();
  await chooseWorkspace(dialog, workspace.id);
  await expect(subscribe).toBeEnabled();
  // 区切りの方式に替えると、候補がないことと次にすることを出し、購読は押せない
  await method.getByRole("radio", { name: "Sitemap sections", exact: true }).check();
  await expect(dialog).toContainText(
    "区切りの候補が見つかりませんでした。Article cards で購読するか、時間をおいて Find からやり直してください。",
  );
  await expect(subscribe).toBeDisabled();

  // カードもなければ、時間をおいてやり直すよう出し、購読は押せない
  await find(dialog, empty);
  await expect(dialog.getByRole("group", { name: "Subscribe with" })).toHaveCount(0);
  await expect(dialog).toContainText(
    "区切りの候補が見つかりませんでした。時間をおいて Find からやり直してください。",
  );
  await expect(dialog).toContainText("サイトマップを途中まで読んで止めた");
  await expect(subscribe).toBeDisabled();
});

test("別のホストのカードもあるときは、カードの方式と区切りの方式を選べ、カードの方式では区切りを付けない", async ({
  page,
  context,
}) => {
  const { server, workspace } = seed();
  server.previewable.set(SITE, {
    url: SITE,
    title: "Block",
    articles: [
      {
        url: "https://media.example/interview",
        title: "外のインタビュー",
        publishedAt: null,
        otherHost: true,
      },
    ],
    sitemap: { partial: false, groups: GROUPS },
  });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);
  await find(dialog, SITE);

  const method = dialog.getByRole("group", { name: "Subscribe with", exact: true });
  const bySitemap = method.getByRole("radio", { name: "Sitemap sections", exact: true });
  const byCards = method.getByRole("radio", { name: "Article cards", exact: true });
  // 区切りの方式を勧める
  await expect(bySitemap).toBeChecked();
  await expect(dialog.getByRole("list", { name: "Sitemap sections" })).toBeVisible();
  await expect(dialog.getByRole("list", { name: "Articles found" })).toHaveCount(0);
  await dialog.getByRole("checkbox", { name: /\/inside\// }).check();

  await byCards.check();
  await expect(dialog.getByRole("list", { name: "Sitemap sections" })).toHaveCount(0);
  const articles = dialog.getByRole("list", { name: "Articles found", exact: true });
  await expect(articles.getByRole("listitem")).toHaveCount(1);
  await expect(articles).toContainText("外のインタビュー");
  await expect(dialog).toContainText("ほかのサイトの記事（1 件）から購読します。");

  await chooseWorkspace(dialog, workspace.id);
  await dialog.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const request = server.subscribeRequests.at(-1);
  expect(request).toMatchObject({ url: SITE, workspaceId: workspace.id });
  expect(request).not.toHaveProperty("sitemapPrefixes");
  await expect(page.getByRole("main").getByText("Block", { exact: true })).toBeVisible();
});

test("サイトマップが大きすぎる・読めないサイトは、理由を文で出す", async ({ page, context }) => {
  const { server, workspace } = seed();
  const large = "https://large.example/";
  const unreadable = "https://unreadable.example/";
  for (const url of [large, unreadable]) server.discoverable.set(url, []);
  server.previewable.set(large, { status: 422, code: "sitemap_too_large" });
  server.previewable.set(unreadable, { status: 422, code: "sitemap_unreadable" });
  server.previewable.set(SITE, {
    url: SITE,
    title: "Block",
    articles: [],
    sitemap: { partial: false, groups: GROUPS },
  });
  await routeFakeSendo(context, server);
  await page.goto("/manage");
  await signIn(page);
  const dialog = await openAddFeed(page);

  await find(dialog, large);
  await expect(dialog.getByRole("alert")).toHaveText(
    "このサイトのサイトマップは大きすぎるため、サイトマップから購読できません。",
  );
  await expect(dialog.getByRole("button", { name: "Subscribe", exact: true })).toHaveCount(0);
  await find(dialog, unreadable);
  await expect(dialog.getByRole("alert")).toContainText(
    "このサイトのサイトマップを読めませんでした",
  );

  // プレビューのあとで大きくなったサイトは、購読のときに同じ文を出し、選んだものは残す
  await find(dialog, SITE);
  await chooseWorkspace(dialog, workspace.id);
  await dialog.getByRole("checkbox", { name: /\/inside\// }).check();
  server.previewable.set(SITE, { status: 422, code: "sitemap_too_large" });
  await dialog.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "このサイトのサイトマップは大きすぎるため、サイトマップから購読できません。",
  );
  await expect(dialog.getByRole("checkbox", { name: /\/inside\// })).toBeChecked();
  await expect(page.getByRole("main").locator(".feed-row")).toHaveCount(1);
});

test.describe("360px の幅", () => {
  test.use({ viewport: { width: 360, height: 780 } });

  test("長い区切りと例の URL でも、区切りの候補は横にはみ出さない", async ({ page, context }) => {
    const { server } = seed();
    const long = `/${"very-long-section-name-".repeat(6)}/`;
    server.previewable.set(SITE, {
      url: SITE,
      title: "Block",
      articles: [
        {
          url: `https://media.example/${"x".repeat(120)}`,
          title: null,
          publishedAt: null,
          otherHost: true,
        },
      ],
      sitemap: {
        partial: true,
        groups: [
          {
            prefix: long,
            count: 12345,
            examples: [`https://block.example${long}${"article-".repeat(20)}`],
          },
          ...GROUPS,
        ],
      },
    });
    await routeFakeSendo(context, server);
    await page.goto("/manage");
    await signIn(page);
    const manage = page.getByRole("main");
    await manage.getByRole("button", { name: "Add feed", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add feed", exact: true });
    await find(dialog, SITE);
    const sections = dialog.getByRole("list", { name: "Sitemap sections", exact: true });
    await expect(sections).toContainText("12,345 件");

    const overflow = (locator: Locator) =>
      locator.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(await overflow(sections)).toBeLessThanOrEqual(0);
    expect(
      await overflow(dialog.getByRole("group", { name: "Subscribe with" })),
    ).toBeLessThanOrEqual(0);
    // 候補と方式の選び方は、囲みの List page の幅に収まる（入力の行は、既存の作りで 360px の窓から
    // はみ出すことがあるので、窓ではなく囲みと比べる）
    const outer = await dialog.getByRole("group", { name: "List page", exact: true }).boundingBox();
    const inner = await sections.boundingBox();
    const method = await dialog.getByRole("group", { name: "Subscribe with" }).boundingBox();
    if (outer === null || inner === null || method === null) throw new Error("候補が見えない");
    for (const box of [inner, method]) {
      expect(box.x).toBeGreaterThanOrEqual(outer.x);
      expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width);
    }
  });
});
