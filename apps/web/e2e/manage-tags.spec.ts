import { expect, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * Manage semantic tags（docs/decisions/tags.md の 4・8）。sendo の候補を記事の数の多い順に出し、除外と
 * タグにするを sendo に送る。作ったタグは、同期のあとに記事の画面でも使える
 */
test("候補を除外し、タグにすると、候補から消えてタグに出て、記事の画面でも使える", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const article = server.deliver(feed.id, { title: "GPU の新製品", publishedAt: Date.now() });
  server.addTag("セキュリティ");
  server.tagCandidates = [
    { key: "rust", label: "Rust", count: 3 },
    { key: "nvidia", label: "NVIDIA", count: 12 },
    { key: "share", label: "Share", count: 40 },
  ];
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);

  await page.getByRole("link", { name: "Manage semantic tags" }).click();
  await expect(page).toHaveURL(/\/manage\/tags$/);
  const main = page.locator("main.manage-tags");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("Manage semantic tags");
  const tags = main.locator(".tag-list li");
  await expect(tags).toHaveText(["セキュリティ"]);
  const candidates = main.locator(".candidates li .label");
  await expect(candidates).toHaveText(["Share", "NVIDIA", "Rust"]);
  await expect(main.locator(".candidates li").first()).toContainText("40 articles");

  // 除外すると一覧から消え、開き直しても出ない
  await main.getByRole("button", { name: "Exclude: Share" }).click();
  await expect(candidates).toHaveText(["NVIDIA", "Rust"]);
  expect([...server.tagRejections]).toEqual(["share"]);
  await page.reload();
  await expect(candidates).toHaveText(["NVIDIA", "Rust"]);

  // タグにすると、候補から消えてタグに出る
  await main.getByRole("button", { name: "Add as tag: NVIDIA" }).click();
  await expect(candidates).toHaveText(["Rust"]);
  await expect(tags).toHaveText(["セキュリティ", "NVIDIA"]);

  // 自動のタグ付けが付けた記事のタグは、同期で届き、記事の画面に出る
  const created = [...server.tags.values()].find((tag) => tag.name === "NVIDIA");
  if (created === undefined) throw new Error("タグができていない");
  server.setArticleTag(article.id, created.id, { kind: "auto", on: true });
  await page.getByRole("link", { name: "All" }).first().click();
  await page.getByRole("button", { name: "Sync now" }).click();
  await page.locator(".article-list .row .item").first().click();
  await expect(
    page.locator(".article-view").getByRole("list", { name: "Tags" }).getByRole("listitem"),
  ).toHaveText(["NVIDIA"]);
});

test("候補を読めないとき（オフラインなど）は、その文を出し、Reload で読み直せる", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.tagCandidates = [{ key: "rust", label: "Rust", count: 3 }];
  await routeFakeSendo(context, server);
  let offline = true;
  await context.route("**/api/v1/tags/candidates", async (route) => {
    if (offline) await route.abort("failed");
    else await route.fallback();
  });
  await page.goto("/");
  await signIn(page);
  await page.getByRole("link", { name: "Manage semantic tags" }).click();
  const main = page.locator("main.manage-tags");
  await expect(main.getByRole("alert")).toContainText("候補を読めませんでした");

  offline = false;
  await main.getByRole("button", { name: "Reload" }).click();
  await expect(main.locator(".candidates li .label")).toHaveText(["Rust"]);
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("タグの上限で断られたら、その文を出し、候補に残す", async ({ page, context }) => {
  const server = new FakeSendo();
  server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.maxTags = 0;
  server.tagCandidates = [{ key: "rust", label: "Rust", count: 3 }];
  await routeFakeSendo(context, server);
  await page.goto("/");
  await signIn(page);
  await page.getByRole("link", { name: "Manage semantic tags" }).click();
  const main = page.locator("main.manage-tags");
  await main.getByRole("button", { name: "Add as tag: Rust" }).click();
  await expect(main.getByRole("alert")).toHaveText("タグは 100 個まで作れます。");
  await expect(main.locator(".candidates li .label")).toHaveText(["Rust"]);
});

test("候補を読み直している間は、除外とタグにするを押せない", async ({ page, context }) => {
  const server = new FakeSendo();
  server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.tagCandidates = [{ key: "rust", label: "Rust", count: 3 }];
  await routeFakeSendo(context, server);
  let release = () => {};
  let holding = false;
  await context.route("**/api/v1/tags/candidates", async (route) => {
    if (holding) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    await route.fallback();
  });
  await page.goto("/");
  await signIn(page);
  await page.getByRole("link", { name: "Manage semantic tags" }).click();
  const main = page.locator("main.manage-tags");
  const add = main.getByRole("button", { name: "Add as tag: Rust" });
  const exclude = main.getByRole("button", { name: "Exclude: Rust" });
  await expect(add).toBeEnabled();

  holding = true;
  await main.getByRole("button", { name: "Reload" }).click();
  await expect(add).toBeDisabled();
  await expect(exclude).toBeDisabled();
  holding = false;
  release();
  await expect(add).toBeEnabled();
  await expect(exclude).toBeEnabled();
});
