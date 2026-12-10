import { expect, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * 速さの予算（docs/decisions/performance.md）。CI の機械は手元のスマホより速いので、CPU を 4 倍
 * 遅くして測る。操作の反応は、測る前に、測るのと同じ操作を 1 回、測らずに流す（起こしたばかりの機械では、
 * 1 回目の操作だけがアプリと関係なく遅くなる）。切り替える操作は、もう一度押して測る前の状態に戻すか、同じ状態の別の記事で流す
 */
const CPU_SLOWDOWN = 4;
const ARTICLES = 1000;

/**
 * 手元に書いた変更（記事を開いた既読、スター、ベル、翻訳を頼んだこと）は、sendo に送ってから同期する。その
 * 同期と測る操作が重ならないように、測る前に、裏の同期が終わるまで待つ。
 * 1. 書いたあと（server.requests が from 件のとき）に始まった同期（GET /sync）。それより前に書いた変更を送る
 * 2. 偽の sendo への要求が 1 秒ふえなくなる（同期のあとの先読みなども終わる）
 * 3. 同期中の表示（サイドバーのある画面だけに出る）が消える
 */
async function settled(page: Page, server: FakeSendo, from: number): Promise<void> {
  await expect
    .poll(() => server.requests.slice(from).some((path) => path.startsWith("GET /sync")), {
      timeout: 15_000,
    })
    .toBe(true);
  let last = -1;
  await expect
    .poll(
      () => {
        const quiet = server.requests.length === last;
        last = server.requests.length;
        return quiet;
      },
      { intervals: [1_000], timeout: 15_000 },
    )
    .toBe(true);
  await expect(page.getByText("Syncing…")).toHaveCount(0, { timeout: 15_000 });
}

test.describe("速さの予算", () => {
  let server: FakeSendo;
  test.beforeEach(async ({ page, context }) => {
    server = new FakeSendo();
    const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    for (let i = 0; i < ARTICLES; i++) {
      const article = server.deliver(feed.id, {
        title: `記事 ${i}`,
        publishedAt: server.now - i * 60_000,
        // 2 番目の記事は自動の翻訳を待っている（Translate を測る）。3 番目も同じ（測る前の 1 回に使う。
        // Translate は押すと戻せないので、同じ状態の別の記事で流す）
        ...((i === 1 || i === 2) && {
          translation: {
            language: "en",
            status: "queued",
            title: null,
            summary: null,
            translatedAt: null,
          },
        }),
        // 先頭の記事は訳し済み（訳文と原文の切り替えを測る）
        ...(i === 0 && {
          translation: {
            language: "en",
            status: "translated",
            title: `訳した記事 ${i}`,
            summary: null,
            translatedAt: new Date(server.now).toISOString(),
          },
        }),
      });
      // 訳し済みの記事は、訳した本文もある（訳した本文と原文の本文の切り替えを測る）
      if (i === 0) server.translatedContents.set(article.id, "<p>訳した本文</p>");
    }
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    // すべての記事が手元に届き、Service Worker がページを受け持つまで待つ
    await expect(page.locator("nav.sidebar a", { hasText: "All" })).toContainText(
      String(ARTICLES),
      {
        timeout: 30_000,
      },
    );
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
      .toBe(true);
    await expect(page.locator(".article-list .item").first()).toBeVisible();
  });

  test("キャッシュ済みの起動から記事の一覧が出るまで、1 秒以内（オフライン）", async ({
    page,
    context,
  }) => {
    await context.setOffline(true);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });

    await page.reload({ waitUntil: "commit" });
    const shownAt = await page
      .waitForFunction(
        () => (document.querySelector(".article-list .item") === null ? null : performance.now()),
        null,
        { polling: "raf", timeout: 10_000 },
      )
      .then((handle) => handle.jsonValue());
    console.log(`記事の一覧が出るまで：${Math.round(shownAt as number)}ms`);
    expect(shownAt).toBeLessThan(1000);
  });

  test("操作への反応は 100ms 以内（スターと既読）", async ({ page, context }) => {
    const view = page.locator(".article-view");
    const cdp = await context.newCDPSession(page);

    // スターは記事のバーのボタンで、既読はキーボード（m）で切り替え、開いている記事の行に出るまで
    const react = (press: "Save" | "m", expected: string) =>
      page.evaluate(
        ({ press, expected }) =>
          new Promise<number>((resolve) => {
            const start = performance.now();
            if (press === "m") {
              window.dispatchEvent(new KeyboardEvent("keydown", { key: "m" }));
            } else {
              document
                .querySelector<HTMLButtonElement>(`.article-view button[aria-label="${press}"]`)
                ?.click();
            }
            const check = () => {
              if (document.querySelector(expected) !== null) resolve(performance.now() - start);
              else requestAnimationFrame(check);
            };
            check();
          }),
        { press, expected },
      );
    const SAVED = '.article-view button[aria-label="Unsave"]';
    const UNREAD = '.article-list .item.unread[aria-current="true"]';
    // 測る前の 1 回は、同じ状態（スターなし、開いて既読）の 4 番目の記事で流す。測る記事で付けて外すと、
    // 外した操作が消えて付いたままに戻ることがある（#583）ので、測る記事では戻す操作をしない
    for (const [index, measure] of [
      [3, false],
      [0, true],
    ] as const) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      let from = server.requests.length;
      await page.locator(".article-list .item").nth(index).click();
      await expect(view.getByRole("button", { name: "Save" })).toBeVisible();
      await expect(page.locator('.article-list .item[aria-current="true"]')).not.toHaveClass(
        /\bunread\b/,
      );
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });
      for (const [press, expected] of [
        ["Save", SAVED],
        ["m", UNREAD],
      ] as const) {
        // 前の書き込み（開いた既読、測る前の 1 回、前に測った操作）の同期が、測る操作と重ならない。
        // 同期は最初の書き込みから少しで走るので、書く前に数えておく
        await settled(page, server, from);
        from = server.requests.length;
        const elapsed = await react(press, expected);
        if (!measure) continue;
        console.log(`「${press}」の反応：${Math.round(elapsed)}ms`);
        expect(elapsed).toBeLessThan(100);
      }
    }
  });

  test("訳文と原文の切り替え（t）は 100ms 以内", async ({ page, context }) => {
    const opened = server.requests.length;
    await page.locator(".article-list .item").first().click();
    const heading = page.locator(".article-view").getByRole("heading", { level: 1 });
    await expect(heading).toHaveText("訳した記事 0");
    await expect(page.locator(".article-view .body")).toHaveText("訳した本文");
    // 開いた既読の同期が、測る操作と重ならない
    await settled(page, server, opened);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });

    const react = (expected: string) =>
      page.evaluate(
        (expected) =>
          new Promise<number>((resolve) => {
            const start = performance.now();
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "t" }));
            const check = () => {
              if (document.querySelector(".article-view h1")?.textContent?.trim() === expected) {
                resolve(performance.now() - start);
              } else requestAnimationFrame(check);
            };
            check();
          }),
        expected,
      );
    // 測る前の 1 回：原文にして、訳文に戻す
    await react("記事 0");
    await react("訳した記事 0");
    for (const expected of ["記事 0", "訳した記事 0"]) {
      const elapsed = await react(expected);
      console.log(`「t」の反応（${expected}）：${Math.round(elapsed)}ms`);
      expect(elapsed).toBeLessThan(100);
    }
  });

  test("Translate を押した反応は 100ms 以内", async ({ page, context }) => {
    const button = page.locator(".article-view").getByRole("button", { name: "Translate" });
    const cdp = await context.newCDPSession(page);

    // 押したら、返事を待たずに押せなくする（二重に頼まない）
    const react = () =>
      page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const start = performance.now();
            document.querySelector<HTMLButtonElement>(".article-view button.translate")?.click();
            const check = () => {
              const button = document.querySelector<HTMLButtonElement>(
                ".article-view button.translate",
              );
              if (button === null || button.disabled) resolve(performance.now() - start);
              else requestAnimationFrame(check);
            };
            check();
          }),
      );
    // 測る前の 1 回：同じ状態の 3 番目の記事で押す（押すと戻せない）
    for (const [index, measure] of [
      [2, false],
      [1, true],
    ] as const) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      const opened = server.requests.length;
      await page.locator(".article-list .item").nth(index).click();
      await expect(page.locator(".article-view").getByRole("heading", { level: 1 })).toHaveText(
        `記事 ${index}`,
      );
      await expect(button).toBeEnabled();
      // 開いた既読と、測る前の 1 回で頼んだ翻訳の同期が、測る操作と重ならない
      await settled(page, server, opened);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });
      const elapsed = await react();
      if (!measure) continue;
      console.log(`「Translate」の反応：${Math.round(elapsed)}ms`);
      expect(elapsed).toBeLessThan(100);
    }
  });

  test("購読のベルを押した反応は 100ms 以内", async ({ page, context }) => {
    await page.goto("/manage");
    const bell = page.getByRole("main").getByRole("button", { name: "Bell: Blog", exact: true });
    await expect(bell).toHaveAttribute("aria-pressed", "false");
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });

    // 押してから、付いた表示（pressed）になるまで 100ms 以内
    const react = (pressed: "true" | "false") =>
      page.evaluate(
        (pressed) =>
          new Promise<number>((resolve) => {
            const selector = 'main button[aria-label="Bell: Blog"]';
            const start = performance.now();
            document.querySelector<HTMLButtonElement>(selector)?.click();
            const check = () => {
              if (document.querySelector(selector)?.getAttribute("aria-pressed") === pressed) {
                resolve(performance.now() - start);
              } else requestAnimationFrame(check);
            };
            check();
          }),
        pressed,
      );
    // 測る前の 1 回：付けて外す（同期は最初の書き込みから少しで走るので、書く前に数える）
    const from = server.requests.length;
    await react("true");
    await react("false");
    await settled(page, server, from);
    const elapsed = await react("true");
    console.log(`ベルの反応：${Math.round(elapsed)}ms`);
    expect(elapsed).toBeLessThan(100);
  });

  test("Search のベルを押した反応は 100ms 以内", async ({ page, context }) => {
    await page.goto("/search?q=%E8%A8%98%E4%BA%8B");
    const bell = page.getByRole("button", { name: "Bell: 記事", exact: true });
    await expect(bell).toHaveAttribute("aria-pressed", "false");
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });

    // 押してから、付いた表示（pressed）になるまで 100ms 以内
    const react = (pressed: "true" | "false") =>
      page.evaluate(
        (pressed) =>
          new Promise<number>((resolve) => {
            const selector = 'button[aria-label="Bell: 記事"]';
            const start = performance.now();
            document.querySelector<HTMLButtonElement>(selector)?.click();
            const check = () => {
              if (document.querySelector(selector)?.getAttribute("aria-pressed") === pressed) {
                resolve(performance.now() - start);
              } else requestAnimationFrame(check);
            };
            check();
          }),
        pressed,
      );
    // 測る前の 1 回：付けて外す（同期は最初の書き込みから少しで走るので、書く前に数える）
    const from = server.requests.length;
    await react("true");
    await react("false");
    await settled(page, server, from);
    const elapsed = await react("true");
    console.log(`Search のベルの反応：${Math.round(elapsed)}ms`);
    expect(elapsed).toBeLessThan(100);
  });
});

// 一時的なテスト（#578）：1 回目だけ落ちる。速さの予算の仕事が、やり直しで通ったテストで落ちることを確かめたら消す
test("わざと 1 回目だけ落ちる（#578 の確かめ。あとで消す）", () => {
  expect(test.info().retry).toBeGreaterThan(0);
});
