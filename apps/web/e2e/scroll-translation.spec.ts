import { expect, type Locator, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * 翻訳を待っている記事は、一覧を動かして通り過ぎても既読にしない（docs/decisions/ui.md の 9）。
 * 翻訳の状態は `Queued`・`Translating` で、`Untranslated`・`Translated`・翻訳の項目のない記事は
 * 今までどおり既読にする
 */

type Status = "queued" | "translating" | "untranslated" | "translated" | null;

function translation(status: Exclude<Status, null>, title: string | null = null) {
  return {
    language: "en",
    status,
    title,
    summary: null,
    translatedAt: status === "translated" ? new Date().toISOString() : null,
  };
}

function seed(statuses: Status[]) {
  const server = new FakeSendo();
  for (const device of ["desktop", "mobile"]) {
    server.putSetting(device, "reader.markReadOnScroll", true);
  }
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const articles = statuses.map((status, i) =>
    server.deliver(feed.id, {
      title: `記事 ${i} ${status ?? "none"}`,
      publishedAt: Date.now() - i * 60_000,
      translation:
        status === null
          ? null
          : translation(status, status === "translated" ? `訳した記事 ${i}` : null),
    }),
  );
  return { server, feed, articles };
}

async function scroll(page: Page, top: number) {
  await page.locator(".article-list").evaluate((node, top) => {
    if (matchMedia("(max-width: 56rem)").matches) window.scrollBy({ top });
    else node.scrollBy({ top });
  }, top);
}

/** 実際の流し読みと同じく、行を見てから通り過ぎ、一覧の終わりまで進める */
async function passAll(page: Page) {
  for (let i = 0; i < 40; i++) {
    await scroll(page, 120);
    await page.waitForTimeout(60);
  }
}

async function syncNow(page: Page) {
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await page.getByRole("button", { name: "Sync now", exact: true }).click();
    await page.keyboard.press("Escape");
  } else {
    await page.getByRole("button", { name: "Sync now", exact: true }).click();
  }
}

const rowOf = (list: Locator, article: { id: string } | undefined) =>
  list.locator(`.row[data-article="${article?.id}"]`);

for (const width of [1200, 390]) {
  test(`翻訳を待っている記事は通り過ぎても未読に残し、訳文が届いても既読にしない（幅${width}）`, async ({
    page,
    context,
  }) => {
    const statuses: Status[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push(null, "queued", "translating", "untranslated", "translated");
    }
    const { server, articles } = seed(statuses);
    const awaiting = statuses.flatMap((s, i) => (s === "queued" || s === "translating" ? [i] : []));
    await routeFakeSendo(context, server);
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/");
    await signIn(page);
    const list = page.locator(".article-list");
    const unreadRows = list.locator(".row.unread");
    await expect(list.locator(".row")).toHaveCount(statuses.length);
    await page.waitForTimeout(400);

    await passAll(page);
    // 手元の DB：翻訳を待っている記事だけが未読に残る
    await expect(unreadRows).toHaveCount(awaiting.length);
    for (const index of awaiting)
      await expect(rowOf(list, articles[index])).toHaveClass(/\bunread\b/);
    await expect(list.locator("header .title-button .count")).toHaveText(String(awaiting.length));
    // sendo に送る操作：翻訳を待っている記事は既読にしない
    await expect
      .poll(() => articles.filter((article) => article.readAt !== null).length)
      .toBe(statuses.length - awaiting.length);
    for (const index of awaiting) expect(articles[index]?.readAt).toBeNull();
    // 一覧の未読が翻訳を待っている記事だけなので、読み切ったときの表示を出す
    const status = list.locator(".end").getByRole("status");
    await expect(status).toHaveText("すべて読み終えました。");

    // 通り過ぎて上にはみ出している Queued の記事に訳文が届いても、既読にしない（行の高さが変わる）
    const first = awaiting[0] ?? 0;
    const target = articles[first];
    if (target === undefined) throw new Error("記事がありません");
    server.setTranslation(target.id, {
      ...translation("translated", `訳した記事 ${first}\n長いタイトルで行の高さが変わる`.repeat(3)),
    });
    await syncNow(page);
    const row = rowOf(list, target);
    await expect(row.locator(".translation .chip")).toHaveText(["EN", "Translated"]);
    // 翻訳を待っていない未読ができたので、読み切ったときの表示を消す
    await expect(status).toHaveCount(0);
    await page.waitForTimeout(600);
    await expect(row).toHaveClass(/\bunread\b/);
    expect(target.readAt).toBeNull();

    // 上に戻って、Translated になった行をもう一度通り過ぎると、既読にする
    await scroll(page, -100_000);
    await page.waitForTimeout(200);
    await passAll(page);
    await expect(row).not.toHaveClass(/\bunread\b/);
    await expect.poll(() => target.readAt).not.toBeNull();
    // ほかの翻訳を待っている記事は、もう一度通り過ぎても未読のまま
    await expect(unreadRows).toHaveCount(awaiting.length - 1);
    await expect(status).toHaveText("すべて読み終えました。");

    // 訳せずに Untranslated になった記事も、翻訳を待っていない未読なので、表示を消す（記事は未読のまま）
    const failed = articles[awaiting[1] ?? 0];
    if (failed === undefined) throw new Error("記事がありません");
    server.setTranslation(failed.id, translation("untranslated"));
    await syncNow(page);
    await expect(rowOf(list, failed).locator(".translation .chip")).toHaveText([
      "EN",
      "Untranslated",
    ]);
    await expect(status).toHaveCount(0);
    await expect(rowOf(list, failed)).toHaveClass(/\bunread\b/);
  });
}

test("通り過ぎたときに Queued なら、まとめて書き込む前に Translated になっても既読にしない", async ({
  page,
  context,
}) => {
  const { server, articles } = seed([null, "queued", null, null, null, null, null, null]);
  await page.clock.install();
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto("/");
  await signIn(page);
  const list = page.locator(".article-list");
  await expect(list.locator(".row")).toHaveCount(8);
  await page.waitForTimeout(400);
  const queued = rowOf(list, articles[1]);
  await expect(queued.locator(".translation .chip")).toHaveText(["EN", "Queued"]);

  // まとめて書き込むのを止めておき、その間に 2 行を通り過ぎる
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 10);
  const height = await list
    .locator(".row")
    .first()
    .evaluate((node) => node.getBoundingClientRect().height);
  for (let i = 0; i < 6; i++) {
    await scroll(page, Math.ceil(height / 2));
    await page.waitForTimeout(60);
  }
  const header = await list.locator("header").boundingBox();
  const passed = await queued.boundingBox();
  expect(passed?.y).toBeLessThan((header?.y ?? 0) + (header?.height ?? 0));

  const target = articles[1];
  if (target === undefined) throw new Error("記事がありません");
  server.setTranslation(target.id, translation("translated", "訳した記事 1"));
  await syncNow(page);
  await expect(queued.locator(".translation .chip")).toHaveText(["EN", "Translated"]);

  await page.clock.resume();
  // 同じときに通り過ぎた、翻訳のない記事は既読にする
  await expect(rowOf(list, articles[0])).not.toHaveClass(/\bunread\b/);
  await expect.poll(() => articles[0]?.readAt ?? null).not.toBeNull();
  await page.waitForTimeout(400);
  await expect(queued).toHaveClass(/\bunread\b/);
  expect(target.readAt).toBeNull();
});

test("翻訳を待っている記事も、開くか「すべて既読」で既読にする", async ({ page, context }) => {
  const { server, articles } = seed(["queued", "translating", "queued", null]);
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto("/");
  await signIn(page);
  const list = page.locator(".article-list");
  await expect(list.locator(".row.unread")).toHaveCount(4);

  await rowOf(list, articles[0]).locator(".item").click();
  await expect(page.locator(".article-view")).toBeVisible();
  await expect(rowOf(list, articles[0])).not.toHaveClass(/\bunread\b/);
  await expect.poll(() => articles[0]?.readAt ?? null).not.toBeNull();
  await page.keyboard.press("Escape");

  await list.locator(".end").getByRole("button", { name: "Mark all as read", exact: true }).click();
  await expect.poll(() => articles.filter((article) => article.readAt === null).length).toBe(0);
});

test("見出しの下に少しだけ隠れた Queued の行は、訳文が届いたあと少し動かしても既読にしない", async ({
  page,
  context,
}) => {
  const { server, articles } = seed([null, null, "queued", null, null, null, null, null, null]);
  await routeFakeSendo(context, server);
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto("/");
  await signIn(page);
  const list = page.locator(".article-list");
  await expect(list.locator(".row")).toHaveCount(9);
  await page.waitForTimeout(400);
  const queued = rowOf(list, articles[2]);
  const hidden = () =>
    queued.evaluate((row) => {
      const header = row.closest(".article-list")?.querySelector("header");
      return (header?.getBoundingClientRect().bottom ?? 0) - row.getBoundingClientRect().top;
    });

  // 行の上の端だけを、印（1px）より十分深く見出しの下に入れる（行の見えている割合は 0.9 より大きいまま）
  await scroll(page, 8 - (await hidden()));
  // 上の 2 行は既読にし、Queued の行は未読に残す
  await expect(rowOf(list, articles[1])).not.toHaveClass(/\bunread\b/);
  await page.waitForTimeout(400);
  await expect(queued).toHaveClass(/\bunread\b/);

  const target = articles[2];
  if (target === undefined) throw new Error("記事がありません");
  server.setTranslation(target.id, translation("translated", "訳した記事 2"));
  await syncNow(page);
  await expect(queued.locator(".translation .chip")).toHaveText(["EN", "Translated"]);
  // 上にはみ出したまま、見えている割合が 0.9 を下回るまで少し動かしても、通り過ぎたことにしない
  const height = await queued.evaluate((row) => row.getBoundingClientRect().height);
  await scroll(page, Math.ceil(height / 2));
  expect(await hidden()).toBeGreaterThan(height * 0.1);
  expect(await hidden()).toBeLessThan(height);
  await page.waitForTimeout(600);
  await expect(queued).toHaveClass(/\bunread\b/);
  expect(target.readAt).toBeNull();

  // 上の端がちょうど見えるところまで少しだけ戻し、もう一度通り過ぎたら、Translated なので既読にする
  await scroll(page, -(await hidden()) - 2);
  expect(await hidden()).toBeLessThanOrEqual(0);
  await page.waitForTimeout(100);
  await expect(queued).toHaveClass(/\bunread\b/);
  await scroll(page, 12);
  await expect(queued).not.toHaveClass(/\bunread\b/);
  await expect.poll(() => target.readAt).not.toBeNull();
});
