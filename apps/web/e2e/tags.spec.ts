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
  await choice("NVIDIA").getByRole("button", { name: "Add" }).click();
  await choice("セキュリティ").getByRole("button", { name: "Reset to auto" }).click();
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
