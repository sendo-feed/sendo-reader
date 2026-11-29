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
