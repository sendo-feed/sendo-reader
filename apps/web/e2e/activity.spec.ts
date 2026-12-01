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
