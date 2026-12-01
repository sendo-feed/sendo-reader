import { expect, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

test("記事を読んだ時間をオフラインでも記録し、閉じたあとに同じイベント ID で送る", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://example.com/feed", title: "Example" });
  const article = server.deliver(feed.id, {
    title: "閲覧の記録を確認する記事",
    summary: "画面に収まる短い要約",
  });
  server.deliver(feed.id, { title: "一覧にだけ表示する記事" });
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  const articleRow = page.locator(".article-list").getByText(article.title ?? "");
  await expect(articleRow).toBeVisible();
  expect(server.activityRequests).toHaveLength(0);

  await context.setOffline(true);
  await articleRow.click();
  await expect(page.getByRole("heading", { name: article.title ?? "" })).toBeVisible();
  // 開いただけでは積まない。操作を続けて 4 秒ほど読む
  for (let i = 0; i < 4; i += 1) {
    await page.mouse.move(200 + i * 10, 300);
    await page.waitForTimeout(1000);
  }
  // 閉じると閲覧が終わり、積む（オフラインなので、まだ届かない）
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: article.title ?? "" })).toBeHidden();
  expect(server.activityRequests).toHaveLength(0);

  await context.setOffline(false);
  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
  await expect.poll(() => server.views.size).toBe(1);
  const [view] = [...server.views.values()];
  expect(view).toMatchObject({ articleId: article.id });
  expect(view?.activeSeconds).toBeGreaterThanOrEqual(3);
  // 画面に収まる記事は、スクロールしなくても最後まで読んだことになる
  expect(view?.depth).toBe(100);
});

test("ワークスペースで絞って開いた記事も、照合のあとに画面に入っている分でどこまで読んだかを測る", async ({
  page,
}) => {
  const server = new FakeSendo();
  server.workspacesSupported = true;
  const work = server.createWorkspace("Work");
  const feed = server.subscribe({
    url: "https://work.example/feed",
    title: "Work feed",
    workspaceId: work.id,
  });
  const article = server.deliver(feed.id, {
    title: "ワークスペースの記事",
    content: "\n<h2>見出し</h2>\n<p>一段落目</p>\n<p>二段落目</p>\n",
  });
  await routeFakeSendo(page.context(), server);
  await page.goto("/");
  await signIn(page);

  const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
  const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
  await nav.getByRole("button", { name: /^Workspaces:/ }).click();
  await dialog.getByRole("button", { name: "Only Work", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page
    .locator(".article-list")
    .getByText(article.title ?? "")
    .click();
  await expect(page.getByRole("heading", { name: article.title ?? "" })).toBeVisible();
  for (let i = 0; i < 4; i += 1) {
    await page.mouse.move(200 + i * 10, 300);
    await page.waitForTimeout(1000);
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: article.title ?? "" })).toBeHidden();
  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
  await expect.poll(() => server.views.size).toBe(1);
  expect([...server.views.values()][0]).toMatchObject({ articleId: article.id, depth: 100 });
});

test("本文のリンクと元の記事を開いたことを送り、閲覧の中の同じリンクは 1 件、一覧の v は押すたびに 1 件", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://example.com/feed", title: "Example" });
  const article = server.deliver(feed.id, {
    title: "リンクのある記事",
    url: "https://example.com/original",
    content: '<p><a href="https://example.com/linked">本文のリンク</a></p>',
  });
  await routeFakeSendo(context, server);
  // 開いたタブは外へ出さない
  await context.route(/^https:\/\/example\.com\//, (route) => route.fulfill({ body: "ok" }));
  await page.goto("/");
  await signIn(page);
  const row = page.locator(".article-list").getByText(article.title ?? "");
  await expect(row).toBeVisible();

  // 一覧で記事を選び（開かない）、v を 2 回押す（閲覧がないので 2 件）
  await page.keyboard.press("n");
  for (let i = 0; i < 2; i += 1) {
    const popup = page.waitForEvent("popup");
    await page.keyboard.press("v");
    await (await popup).close();
  }

  await row.click();
  const body = page.locator(".article-view .body");
  const link = body.getByRole("link", { name: "本文のリンク" });
  await expect(link).toBeVisible();
  // 主ボタン、中ボタン、修飾キー付きで開いても、同じ閲覧の同じリンクは 1 件
  for (const options of [{}, { button: "middle" as const }, { modifiers: ["Shift" as const] }]) {
    const popup = page.waitForEvent("popup", { timeout: 2000 }).catch(() => null);
    await link.click(options);
    await (await popup)?.close();
  }
  await page.keyboard.press("Escape");

  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
  await expect.poll(() => server.links.size).toBe(3);
  const links = [...server.links.values()];
  expect(links.filter((item) => item.kind === "original")).toHaveLength(2);
  expect(links.filter((item) => item.kind === "body")).toEqual([
    expect.objectContaining({ articleId: article.id, url: "https://example.com/linked" }),
  ]);
});

test("記事の画面の見出しのリンクと v は元の記事として同じ閲覧で 1 件、右クリックは積まない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://example.com/feed", title: "Example" });
  const article = server.deliver(feed.id, {
    title: "見出しから開く記事",
    url: "https://example.com/headline",
    content: '<p><a href="https://example.com/inner">本文のリンク</a></p>',
  });
  await routeFakeSendo(context, server);
  await context.route(/^https:\/\/example\.com\//, (route) => route.fulfill({ body: "ok" }));
  await page.goto("/");
  await signIn(page);
  await page
    .locator(".article-list")
    .getByText(article.title ?? "")
    .click();
  const view = page.locator(".article-view");
  const heading = view.locator("a.original-title");
  await expect(heading).toBeVisible();

  let popup = page.waitForEvent("popup");
  await heading.click();
  await (await popup).close();
  popup = page.waitForEvent("popup");
  await page.keyboard.press("v");
  await (await popup).close();
  // 右クリックのメニューから開いたかは分からないので積まない
  await view
    .locator(".body")
    .getByRole("link", { name: "本文のリンク" })
    .click({ button: "right" });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(heading).toBeHidden();

  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
  await expect.poll(() => server.links.size).toBe(1);
  expect([...server.links.values()]).toEqual([
    expect.objectContaining({
      articleId: article.id,
      kind: "original",
      url: "https://example.com/headline",
    }),
  ]);
});

/** 段落を並べた長い本文（ページから抜いた全文のように、div で包む） */
function wrappedParagraphs(count: number): string {
  const paragraphs = Array.from(
    { length: count },
    (_, i) => `<p>段落 ${i} ${"本文の文字。".repeat(20)}</p>`,
  ).join("\n");
  return `<div class="body">\n${paragraphs}\n</div>`;
}

/** 操作を続けて、読んでいた時間を数える */
async function keepReading(page: Page, seconds: number) {
  for (let i = 0; i < seconds; i += 1) {
    await page.mouse.move(200 + i * 10, 300);
    await page.waitForTimeout(1000);
  }
}

async function syncViews(page: Page, server: FakeSendo) {
  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
  await expect.poll(() => server.views.size).toBe(1);
  return [...server.views.values()][0];
}

test("本文が div で包まれた長い記事は、先頭だけ見て離れても 100 にならず、div の中の文字までのかたまりで測る", async ({
  page,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://example.com/feed", title: "Example" });
  const paragraphs = (from: number, to: number) =>
    Array.from(
      { length: to - from },
      (_, i) => `<p>段落 ${from + i} ${"本文の文字。".repeat(20)}</p>`,
    ).join("");
  // 入れ子の div。段落 10 個のあとに、div の中に直接ある長い文字（本文の半分ほど）、そのあとに段落 50 個、
  // 最後にも div の中に直接ある短い文字を置く
  const middle = "間の文字。".repeat(1500);
  const article = server.deliver(feed.id, {
    title: "包まれた本文の記事",
    // 全文の取得を起こさない（フィード本文だけを測る）
    url: null,
    content: `<div><div>${paragraphs(0, 10)}</div>${middle}<div>${paragraphs(10, 60)}最後の文字</div></div>`,
  });
  await routeFakeSendo(page.context(), server);
  await page.goto("/");
  await signIn(page);

  const view = page.locator(".article-view");
  const open = () =>
    page
      .locator(".article-list")
      .getByText(article.title ?? "")
      .click();
  const close = async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: article.title ?? "" })).toBeHidden();
  };
  await open();
  await expect(view.getByText("段落 0 ", { exact: false })).toBeVisible();
  await keepReading(page, 4);
  await close();
  const top = await syncViews(page, server);
  expect(top?.depth).toBeGreaterThan(0);
  expect(top?.depth).toBeLessThan(20);

  // 10 分以内に開き直して（同じ閲覧の続き）、間の文字の頭まで読む。間の文字も 1 つのかたまりとして数える
  // ので、段落 10 個と間の文字までで半分を超える
  await open();
  const tenth = view.getByText("段落 9 ", { exact: false });
  await tenth.scrollIntoViewIfNeeded();
  await expect(view.getByText(middle, { exact: true })).toBeInViewport();
  await keepReading(page, 1);
  await close();
  await expect.poll(async () => (await syncViews(page, server))?.depth).toBeGreaterThanOrEqual(50);
  expect([...server.views.values()][0]?.depth).toBeLessThan(80);

  // 最後の文字（入れ子の div の中に直接ある文字）まで読むと 100
  await open();
  const last = view.getByText("最後の文字", { exact: true });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await keepReading(page, 1);
  await close();
  await expect.poll(async () => (await syncViews(page, server))?.depth).toBe(100);
  expect(server.views.size).toBe(1);
});

test("フィード本文が 1 文の記事は、届いた全文（div で包まれた）のうち読んだところまでで測り、開き直しても続きの値のまま", async ({
  page,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://example.com/feed", title: "Example" });
  const article = server.deliver(feed.id, {
    title: "続きを読む記事",
    url: "https://example.com/news/1",
    content: "<p>1 文だけの本文。続きを読む...</p>",
  });
  server.pageContents.set(article.id, wrappedParagraphs(80));
  await routeFakeSendo(page.context(), server);
  await page.goto("/");
  await signIn(page);

  const view = page.locator(".article-view");
  const open = () =>
    page
      .locator(".article-list")
      .getByText(article.title ?? "")
      .click();
  await open();
  // 全文が届いてから、全文の 3 割ほどまで読む
  const target = view.getByText("段落 22 ", { exact: false });
  await expect(target).toBeAttached();
  await target.scrollIntoViewIfNeeded();
  await keepReading(page, 4);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: article.title ?? "" })).toBeHidden();
  const first = await syncViews(page, server);
  expect(first?.depth).toBeGreaterThanOrEqual(20);
  expect(first?.depth).toBeLessThanOrEqual(45);

  // 10 分以内に開き直して先頭だけ見ても、手元の覚え（続きの基準）から 100 にならない
  await open();
  await expect(view.getByText("段落 0 ", { exact: false })).toBeVisible();
  await keepReading(page, 2);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: article.title ?? "" })).toBeHidden();
  const again = await syncViews(page, server);
  expect(again?.id).toBe(first?.id);
  expect(again?.depth).toBe(first?.depth);
  expect(again?.activeSeconds).toBeGreaterThan(first?.activeSeconds ?? 0);
});
