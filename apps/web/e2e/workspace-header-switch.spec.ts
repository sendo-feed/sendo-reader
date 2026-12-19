import { expect, type Page, type Route, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";

/**
 * 狭い画面（幅 56rem 以下）では、記事の一覧の見出しを押すとワークスペースの切替の窓を開き、絞っている間は
 * 見出しの下に選んでいる名前を出す（docs/decisions/workspaces.md の 1、ui.md の 6）
 */

/** Work と Personal に、それぞれ購読と記事を count 件ずつ置く */
function twoWorkspaces(count: number) {
  const server = new FakeSendo();
  const spaces: Record<string, ReturnType<FakeSendo["createWorkspace"]>> = {};
  const feeds: Record<string, ReturnType<FakeSendo["subscribe"]>> = {};
  for (const name of ["Work", "Personal"]) {
    const workspace = server.createWorkspace(name);
    spaces[name] = workspace;
    const feed = server.subscribe({
      url: `https://${name.toLowerCase()}.example/feed`,
      title: `${name} feed`,
      workspaceId: workspace.id,
    });
    feeds[name] = feed;
    for (let i = 0; i < count; i++) {
      server.deliver(feed.id, {
        title: `${name} article ${i + 1}`,
        url: null,
        publishedAt: Date.now() - (i * 2 + (name === "Work" ? 0 : 1)) * 60_000,
      });
    }
  }
  return { server, spaces, feeds };
}

function ui(page: Page) {
  const list = page.locator(".article-list");
  const header = list.locator("header");
  return {
    list,
    header,
    /** 見出し（一覧の名前と未読数）のボタン */
    heading: header.locator("h2 button"),
    /** 見出しの下の、選んでいるワークスペースの名前 */
    scope: header.locator(".scope"),
    dialog: page.getByRole("dialog", { name: "Workspaces", exact: true }),
    sidebar: page.locator("nav.sidebar"),
    menu: page.getByRole("button", { name: "Menu", exact: true }),
  };
}

test("狭い画面では、見出しを押すとサイドバーを開かずに切替の窓を開き、絞った名前を見出しの下に出す", async ({
  context,
  page,
}) => {
  const { server } = twoWorkspaces(20);
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await signIn(page);
  const { list, header, heading, scope, dialog, sidebar, menu } = ui(page);
  await expect(list.getByText("Work article 1", { exact: true })).toBeVisible();
  await expect(heading).toHaveAttribute("aria-haspopup", "dialog");
  await expect(heading).toContainText("All");
  await expect(scope).toHaveCount(0);

  // サイドバーの切替から開いた窓と、同じ中身
  await menu.click();
  await sidebar.getByRole("button", { name: /^Workspaces:/ }).click();
  await expect(dialog).toBeVisible();
  const fromSidebar = await dialog.innerText();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");

  await heading.click();
  await expect(dialog).toBeVisible();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(sidebar).toHaveCSS("visibility", "hidden");
  expect(await dialog.innerText()).toBe(fromSidebar);

  // Only Work で、一覧と未読数が Work の範囲になり、見出しの下に Work と出る
  await dialog.getByRole("button", { name: "Only Work", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(scope).toHaveText("Work");
  await expect(list.getByText("Personal article 1", { exact: true })).toHaveCount(0);
  await expect(list.getByText("Work article 1", { exact: true })).toBeVisible();
  await expect(header.locator(".gauge-count")).toHaveText("20");

  // 両方にチェックする
  await heading.click();
  await dialog.getByRole("checkbox", { name: "Personal", exact: true }).check();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  // 並びは、サイドバーの切替と同じ（名前の順）
  await expect(scope).toHaveText("Personal, Work");
  await expect(list.getByText("Personal article 1", { exact: true })).toBeVisible();

  // 0 件選択
  await heading.click();
  await dialog.getByRole("button", { name: "Clear selection", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(scope).toHaveText("No workspace selected");
  await expect(list.locator(".row")).toHaveCount(0);

  // All workspaces で、名前が消える
  await heading.click();
  await dialog.getByRole("button", { name: "All workspaces", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(scope).toHaveCount(0);
  await expect(list.getByText("Personal article 1", { exact: true })).toBeVisible();

  // 途中までスクロールしてから押しても、先頭には戻らず窓が開く
  await page.evaluate(() => window.scrollTo(0, 1200));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(1200);
  await heading.click();
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.scrollY)).toBe(1200);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  // サイドバーの切替からも、今と同じく切り替えられる
  await menu.click();
  await sidebar.getByRole("button", { name: /^Workspaces:/ }).click();
  await dialog.getByRole("button", { name: "Only Personal", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(scope).toHaveText("Personal");
});

test("境界：幅 896px では見出しで窓を開き、897px では先頭に戻って名前を出さない", async ({
  context,
  page,
}) => {
  const { server } = twoWorkspaces(20);
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 896, height: 700 });
  await page.goto("/");
  await signIn(page);
  const { list, heading, scope, dialog } = ui(page);
  await expect(list.getByText("Work article 1", { exact: true })).toBeVisible();
  await heading.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Only Work", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(scope).toHaveText("Work");

  await page.setViewportSize({ width: 897, height: 700 });
  await expect(scope).toHaveCount(0);
  await expect(heading).not.toHaveAttribute("aria-haspopup");
  await expect(heading).toHaveAttribute("title", "Back to top");
  // 広い画面は、一覧の欄が動く
  await list.evaluate((node) => {
    node.scrollTop = 600;
  });
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBe(600);
  await heading.click();
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBe(0);
  await expect(dialog).toBeHidden();
});

test("フィードの一覧と Saved でも見出しから開き、検索中はサイドバーの切替から切り替える", async ({
  context,
  page,
}) => {
  const { server, feeds } = twoWorkspaces(2);
  const starred = server.deliver(feeds.Work?.id ?? "", { title: "Starred work", url: null });
  server.setArticleState(starred.id, { starred: true });
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/feeds/${feeds.Work?.id}`);
  await signIn(page);
  const { list, heading, scope, dialog, sidebar, menu } = ui(page);
  await expect(heading).toContainText("Work feed");
  await heading.click();
  await dialog.getByRole("button", { name: "Only Work", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(scope).toHaveText("Work");

  await page.goto("/starred");
  await expect(heading).toContainText("Saved");
  await expect(list.getByText("Starred work", { exact: true })).toBeVisible();
  await expect(scope).toHaveText("Work");
  await heading.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("checkbox", { name: "Personal", exact: true }).check();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(scope).toHaveText("Personal, Work");

  // 検索中は見出しが検索欄になり、見出しからは開かない
  await page.goto("/search?q=article");
  await expect(list.locator("header h2")).toHaveCount(0);
  await expect(scope).toHaveCount(0);
  await menu.click();
  await sidebar.getByRole("button", { name: /^Workspaces:/ }).click();
  await dialog.getByRole("button", { name: "Only Personal", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(list.getByText("Personal article 1", { exact: true })).toBeVisible();
  await expect(list.getByText("Work article 1", { exact: true })).toHaveCount(0);
});

test("ほかのタブの改名で、見出しの高さが変わらず下の行も既読にならず、開いた窓の名前も変わる。戻るで窓を閉じる", async ({
  context,
  page,
}) => {
  const { server } = twoWorkspaces(30);
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/starred");
  await signIn(page);
  const { list, header, heading, scope, dialog, sidebar, menu } = ui(page);
  await expect(heading).toContainText("Saved");
  // 戻るを確かめるため、画面の中の移動で All へ進む
  await menu.click();
  await sidebar.getByRole("link", { name: /^All/ }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(list.getByText("Work article 1", { exact: true })).toBeVisible();
  await heading.click();
  await dialog.getByRole("button", { name: "Only Work", exact: true }).click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(scope).toHaveText("Work");

  // 途中までスクロールし、通り過ぎた行を既読にし終える
  await page.evaluate(() => window.scrollTo(0, 1000));
  await page.waitForTimeout(800);
  const height = (await header.boundingBox())?.height ?? 0;
  /** 見出しのすぐ下に上の端が見えている行の、記事のタイトル */
  const below = await list.evaluate((node) => {
    const bottom = node.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
    const row = [...node.querySelectorAll<HTMLElement>(".row")].find(
      (item) => item.getBoundingClientRect().top >= bottom - 1,
    );
    return row?.querySelector(".title")?.textContent?.trim() ?? "";
  });
  expect(below).not.toBe("");
  const row = list
    .locator(".row")
    .filter({ has: page.locator(".title").getByText(below, { exact: true }) });
  await expect(row).toHaveClass(/\bunread\b/);

  const longName = "Job with a very long workspace name that never fits on one line";
  const other = await context.newPage();
  const rename = async (from: string, to: string) => {
    await other.goto("/manage");
    await other.getByRole("main").getByRole("button", { name: "Workspaces", exact: true }).click();
    const manage = other.getByRole("dialog", { name: "Workspaces", exact: true });
    await manage.getByRole("button", { name: `Edit ${from}` }).click();
    await manage.getByRole("textbox", { name: "Workspace name" }).fill(to);
    await manage.getByRole("button", { name: "Save", exact: true }).click();
    await expect(manage.getByRole("button", { name: `Edit ${to}` })).toBeVisible();
  };
  await rename("Work", longName);
  await expect(scope).toHaveText(longName);
  // 1 行に収め、末尾を省く
  expect(
    await scope.evaluate((node) => ({
      clipped: node.scrollWidth > node.clientWidth,
      oneLine: node.getBoundingClientRect().height < 20,
    })),
  ).toEqual({ clipped: true, oneLine: true });
  expect((await header.boundingBox())?.height).toBe(height);
  await page.waitForTimeout(800);
  await expect(row).toHaveClass(/\bunread\b/);

  // 窓を開いている間に Job に変わる
  await heading.click();
  await expect(dialog.getByRole("checkbox", { name: longName, exact: true })).toBeVisible();
  await rename(longName, "Job");
  await expect(dialog.getByRole("checkbox", { name: "Job", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Only Job", exact: true })).toBeVisible();
  await expect(scope).toHaveText("Job");

  // 窓を開いたまま戻ると、窓が閉じ、範囲は変わらない
  await page.goBack();
  await expect(page).toHaveURL(/\/starred$/);
  await expect(dialog).toBeHidden();
  await expect(heading).toContainText("Saved");
  await expect(scope).toHaveText("Job");
});

/**
 * 写しから引き継いだ範囲を、手元のワークスペースの一覧と照らす前（docs/decisions/workspaces.md の 2）。
 * 最初の同期の 1 ページ目にワークスペースまでを載せ、2 ページ目からを止めておく
 */
async function openInherited(
  page: Page,
  ids: (spaces: Record<string, { id: string }>) => string[],
) {
  const context = page.context();
  const { server, spaces } = twoWorkspaces(1);
  for (const name of ["a", "b", "c"]) server.addTag(name);
  // フィード 2、記事 2、ワークスペース 2 までを 1 ページ目に載せ、タグを残す
  server.pageSize = 6;
  await routeFakeSendo(context, server);
  let syncs = 0;
  const held: Route[] = [];
  const isSync = (url: URL) => url.pathname === "/api/v1/sync";
  await context.route(isSync, async (route) => {
    syncs += 1;
    if (syncs === 1) await route.fallback();
    else held.push(route);
  });
  await context.addInitScript(
    ([key, value]) => {
      if (sessionStorage.getItem("e2e.inherited") !== null) return;
      sessionStorage.setItem("e2e.inherited", "1");
      localStorage.setItem(key, value);
    },
    [`sendo.workspace-selection-last.${USER.id}`, JSON.stringify(ids(spaces))] as const,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await signIn(page);
  await expect.poll(() => syncs).toBeGreaterThan(1);
  return {
    release: async () => {
      await context.unroute(isSync);
      for (const route of held.splice(0)) await route.fallback();
    },
  };
}

test("照らす前は、手元の一覧にある名前だけを見出しの下に出す", async ({ page }) => {
  const { release } = await openInherited(page, (spaces) => [
    spaces.Work?.id ?? "",
    "00000000-0000-4000-8000-000000000000",
  ]);
  const { scope } = ui(page);
  await expect(scope).toHaveText("Work");
  await expect(scope).toBeVisible();
  await release();
  await expect(page.locator(".article-list").getByText("Work article 1")).toBeVisible();
  await expect(scope).toHaveText("Work");
});

test("選んだワークスペースがすべて手元の一覧になければ、No workspace selected と出す", async ({
  page,
}) => {
  const { release } = await openInherited(page, () => ["00000000-0000-4000-8000-000000000000"]);
  const { scope } = ui(page);
  await expect(scope).toHaveText("No workspace selected");
  await expect(scope).toBeVisible();
  // 照らして手元に 1 つもなければ All にする
  await release();
  await expect(scope).toHaveCount(0);
});
