import { expect, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * Manage semantic tags（docs/decisions/tags.md の 4・8）。sendo の候補を記事の数の多い順に出し、除外と
 * タグにするは、押したらすぐ一覧から消して裏で sendo に送る。作ったタグは、同期のあとに記事の画面でも
 * 使える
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
  await expect.poll(() => [...server.tagRejections]).toEqual(["share"]);
  await expect(main.locator(".notice")).toHaveText("");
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

test("タグの上限で断られたら、候補を一覧に戻してその横に文を出す", async ({ page, context }) => {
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
  const row = main.locator(".candidates li").filter({ hasText: "Rust" });
  await expect(row.getByRole("alert")).toHaveText("タグは 100 個まで作れます。");
  await expect(main.locator(".candidates li .label")).toHaveText(["Rust"]);
  // 読み直すと、理由は消え、候補は sendo の一覧のまま出る
  await main.getByRole("button", { name: "Reload" }).click();
  await expect(main.getByRole("alert")).toHaveCount(0);
  await expect(main.locator(".candidates li .label")).toHaveText(["Rust"]);
});

test("押した候補は答えを待たずに消え、送っている間もほかの候補を押せ、読み直しても出ない", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.tagCandidates = [
    { key: "share", label: "Share", count: 40 },
    { key: "nvidia", label: "NVIDIA", count: 12 },
    { key: "click", label: "Click", count: 5 },
    { key: "rust", label: "Rust", count: 3 },
  ];
  await routeFakeSendo(context, server);
  // 除外の答えを止めておく
  let release = () => {};
  let holding = true;
  await context.route("**/api/v1/tags/rejections", async (route) => {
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
  const candidates = main.locator(".candidates li .label");
  await expect(candidates).toHaveText(["Share", "NVIDIA", "Click", "Rust"]);

  await main.getByRole("button", { name: "Exclude: Share" }).click();
  await expect(candidates).toHaveText(["NVIDIA", "Click", "Rust"]);
  // 答えを待っている間も、ほかの候補を押せる
  await expect(main.getByRole("button", { name: "Add as tag: NVIDIA" })).toBeEnabled();
  await main.getByRole("button", { name: "Add as tag: NVIDIA" }).click();
  await main.getByRole("button", { name: "Exclude: Click" }).click();
  await expect(candidates).toHaveText(["Rust"]);
  await expect(main.locator(".notice")).toHaveText("送っています（残り 3）");

  // 送っている間に読み直しても、並んでいる候補は出ない
  await main.getByRole("button", { name: "Reload" }).click();
  await expect(main.getByRole("button", { name: "Reload" })).toBeEnabled();
  await expect(candidates).toHaveText(["Rust"]);

  holding = false;
  release();
  await expect(main.locator(".notice")).toHaveText("");
  expect([...server.tagRejections]).toEqual(["share", "click"]);
  expect([...server.tags.values()].map((tag) => tag.name)).toEqual(["NVIDIA"]);
  await expect(candidates).toHaveText(["Rust"]);
  // 作ったタグは、同期で今あるタグに出る
  await expect(main.locator(".tag-list li")).toHaveText(["NVIDIA"]);
});

test("送っている間に Manage semantic tags を離れても、送り終えるまで送る", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.tagCandidates = [{ key: "share", label: "Share", count: 40 }];
  await routeFakeSendo(context, server);
  let release = () => {};
  let holding = true;
  await context.route("**/api/v1/tags/rejections", async (route) => {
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
  await main.getByRole("button", { name: "Exclude: Share" }).click();
  await expect(main.locator(".candidates li")).toHaveCount(0);

  await page.getByRole("link", { name: "All" }).first().click();
  await expect(page).not.toHaveURL(/\/manage\/tags$/);
  holding = false;
  release();
  await expect.poll(() => [...server.tagRejections]).toEqual(["share"]);
});

test("届かなかった候補だけを一覧に戻し、ほかの候補は送る", async ({ page, context }) => {
  const server = new FakeSendo();
  server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.tagCandidates = [
    { key: "nvidia", label: "NVIDIA", count: 12 },
    { key: "share", label: "Share", count: 40 },
  ];
  await routeFakeSendo(context, server);
  // タグを作るのだけが届かない
  await context.route("**/api/v1/tags", async (route) => {
    if (route.request().method() === "POST") await route.abort("failed");
    else await route.fallback();
  });
  await page.goto("/");
  await signIn(page);
  await page.getByRole("link", { name: "Manage semantic tags" }).click();
  const main = page.locator("main.manage-tags");
  await main.getByRole("button", { name: "Add as tag: NVIDIA" }).click();
  await main.getByRole("button", { name: "Exclude: Share" }).click();
  const row = main.locator(".candidates li").filter({ hasText: "NVIDIA" });
  await expect(row.getByRole("alert")).toHaveText("sendo に届きません。通信を確かめてください。");
  await expect(main.locator(".candidates li .label")).toHaveText(["NVIDIA"]);
  await expect.poll(() => [...server.tagRejections]).toEqual(["share"]);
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

/**
 * 名前と説明を打ってタグを作る（docs/decisions/tags.md の 4・8）。答えを待ち、作れたら入力を消す。
 * 作ったタグは同期で Tags の一覧とサイドバーに入る
 */
test.describe("名前と説明を打ってタグを作る", () => {
  test("作っている間の表示を出して名前と説明を送り、同期のあと一覧（名前の下に説明）とサイドバーに出る", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    // 未読のないタグもサイドバーに出す
    server.putSetting("desktop", "reader.hideReadTags", false);
    server.tagCandidates = [
      { key: "kubernetes", label: "Kubernetes", count: 5 },
      { key: "rust", label: "Rust", count: 3 },
    ];
    await routeFakeSendo(context, server);
    // タグを作る答えを止めておく
    let release = () => {};
    let holding = true;
    await context.route("**/api/v1/tags", async (route) => {
      if (route.request().method() === "POST" && holding) {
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
    const name = main.getByLabel("Name");
    const description = main.getByLabel("Description");
    const create = main.getByRole("button", { name: "Create tag" });
    await expect(main.locator(".candidates li .label")).toHaveText(["Kubernetes", "Rust"]);

    // 名前が空か前後の空白だけの間は押せない
    await expect(create).toBeDisabled();
    await name.fill("   ");
    await expect(create).toBeDisabled();

    await name.fill("Go");
    await description.fill("プログラミング言語の Go");
    await create.click();
    await expect(main.locator(".create-status")).toHaveText("作っています…");
    await expect(create).toBeDisabled();
    // 作っている間は欄も打てない（成功したら消すので、その間に打った文字を失わない）
    await expect(name).not.toBeEditable();
    await expect(description).not.toBeEditable();
    holding = false;
    release();

    await expect(name).toHaveValue("");
    await expect(description).toHaveValue("");
    await expect(main.locator(".create-status")).toHaveText("");
    expect(server.tagCreateBodies).toEqual([
      { name: "Go", description: "プログラミング言語の Go" },
    ]);
    const row = main.locator(".tag-list li");
    await expect(row.locator(".tag-name")).toHaveText(["Go"]);
    await expect(row.locator(".tag-description")).toHaveText(["プログラミング言語の Go"]);
    const go = [...server.tags.values()].find((tag) => tag.name === "Go");
    if (go === undefined) throw new Error("タグができていない");
    const sidebar = page.getByRole("navigation", { name: "Feeds" });
    await expect(sidebar.locator(`a[href="/tags/${go.id}"]`)).toBeVisible();

    // 説明を空にして作ると、説明なしで作られる。候補にある語なら、作ったあと候補の一覧から外れる
    await name.fill("Kubernetes");
    await create.click();
    await expect(name).toHaveValue("");
    await expect(row.locator(".tag-name")).toHaveText(["Go", "Kubernetes"]);
    await expect(row.locator(".tag-description")).toHaveText(["プログラミング言語の Go"]);
    await expect(main.locator(".candidates li .label")).toHaveText(["Rust"]);
    expect(server.tagCreateBodies.at(-1)).toEqual({ name: "Kubernetes" });
  });

  test("すでに同じ名前のタグがあれば、タグは増えず、既存のタグをそのまま使うと出す", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    server.addTag("go");
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await page.getByRole("link", { name: "Manage semantic tags" }).click();
    const main = page.locator("main.manage-tags");
    await expect(main.locator(".tag-list li .tag-name")).toHaveText(["go"]);

    await main.getByLabel("Name").fill("GO");
    await main.getByLabel("Description").fill("プログラミング言語の Go");
    await main.getByRole("button", { name: "Create tag" }).click();
    await expect(main.locator(".create .info")).toHaveText(
      "既存のタグ「go」をそのまま使います。説明は変えていません。",
    );
    await expect(main.getByLabel("Name")).toHaveValue("");
    await expect(main.getByLabel("Description")).toHaveValue("");
    expect([...server.tags.values()].map((tag) => [tag.name, tag.description])).toEqual([
      ["go", ""],
    ]);
    await expect(main.locator(".tag-list li .tag-name")).toHaveText(["go"]);
    await expect(main.locator(".tag-list li .tag-description")).toHaveCount(0);
    // 欄を打ち直すと、知らせは消える
    await main.getByLabel("Name").fill("R");
    await expect(main.locator(".create .info")).toHaveCount(0);
  });

  test("決まりに外れる入力は送らずに理由を出し、上限ちょうどは作れる", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await page.getByRole("link", { name: "Manage semantic tags" }).click();
    const main = page.locator("main.manage-tags");
    const name = main.getByLabel("Name");
    const description = main.getByLabel("Description");
    const create = main.getByRole("button", { name: "Create tag" });
    const reason = main.locator(".create").getByRole("alert");

    await name.fill(`${"a".repeat(65)}`);
    await create.click();
    await expect(reason).toHaveText("名前は 64 文字までです。");
    await name.fill("Go");
    await description.fill("説".repeat(141));
    await create.click();
    await expect(reason).toHaveText("説明は 140 文字までです。");
    // 制御文字は、入力欄では打てないので、値を直接入れる
    await description.fill("");
    await name.evaluate((input: HTMLInputElement) => {
      input.value = "G\u0007o";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await create.click();
    await expect(reason).toHaveText("名前に使えない文字（改行や制御文字など）が入っています。");
    expect(server.tagCreateBodies).toEqual([]);

    // 前後の空白を除いて 64 と 140 コードポイントちょうどは作れる
    await name.fill(` ${"a".repeat(64)} `);
    await description.fill(` ${"説".repeat(140)} `);
    await create.click();
    await expect(name).toHaveValue("");
    await expect(reason).toHaveCount(0);
    expect(server.tagCreateBodies).toEqual([
      { name: "a".repeat(64), description: "説".repeat(140) },
    ]);
  });

  test("上限で断られたら理由を出して入力を残す", async ({ page, context }) => {
    const server = new FakeSendo();
    server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    for (let i = 0; i < 100; i += 1) server.addTag(`tag ${i}`);
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await page.getByRole("link", { name: "Manage semantic tags" }).click();
    const main = page.locator("main.manage-tags");
    await main.getByLabel("Name").fill("Go");
    await main.getByLabel("Description").fill("プログラミング言語の Go");
    await main.getByRole("button", { name: "Create tag" }).click();
    await expect(main.locator(".create").getByRole("alert")).toHaveText(
      "作れませんでした。タグは 100 個まで作れます。",
    );
    await expect(main.getByLabel("Name")).toHaveValue("Go");
    await expect(main.getByLabel("Description")).toHaveValue("プログラミング言語の Go");
    expect(server.tags.size).toBe(100);
  });

  test("sendo に届かなければ理由を出して入力を残し、つながっても勝手には作らない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    await routeFakeSendo(context, server);
    let offline = true;
    await context.route("**/api/v1/tags", async (route) => {
      if (route.request().method() === "POST" && offline) await route.abort("failed");
      else await route.fallback();
    });
    await page.goto("/");
    await signIn(page);
    await page.getByRole("link", { name: "Manage semantic tags" }).click();
    const main = page.locator("main.manage-tags");
    await main.getByLabel("Name").fill("Go");
    await main.getByRole("button", { name: "Create tag" }).click();
    await expect(main.locator(".create").getByRole("alert")).toHaveText(
      "作れませんでした。sendo に届きません。通信を確かめてください。",
    );
    await expect(main.getByLabel("Name")).toHaveValue("Go");

    offline = false;
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled();
    expect(server.tags.size).toBe(0);
    await expect(main.locator(".tag-list li")).toHaveCount(0);
  });
});
