import { expect, test } from "@playwright/test";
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
