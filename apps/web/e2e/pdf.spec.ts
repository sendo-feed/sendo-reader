import { type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";
import { type PdfFixturePage, pdfFixture } from "./pdf-fixture";

/**
 * PDF の記事（docs/decisions/pdf.md）。偽の sendo が、全文の応答に PDF の印を付け、PDF を返す。本番と同じ
 * CSP と Trusted Types（vite preview）のまま、PDF.js で記事の画面に描く
 */

/** CSP の違反を集める（画面と、PDF.js のワーカーのコンソール） */
async function collectCspViolations(page: Page): Promise<() => Promise<string[]>> {
  const found: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Trusted Type/i.test(message.text())) found.push(message.text());
  });
  page.on("worker", (worker) => {
    worker.on("console", (message) => {
      if (/Content Security Policy|Trusted Type/i.test(message.text())) found.push(message.text());
    });
  });
  await page.addInitScript(() => {
    const violations: string[] = [];
    Object.assign(window, { cspViolations: violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  return async () => [
    ...found,
    ...(await page.evaluate(
      () => (window as unknown as { cspViolations: string[] }).cspViolations,
    )),
  ];
}

interface Seeded {
  server: FakeSendo;
  pdfArticle: { id: string; title: string | null };
  nextArticle: { id: string; title: string | null };
}

function seed(
  pages: PdfFixturePage[],
  options: { text?: string; translated?: boolean; summary?: string } = {},
): Seeded {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://example.com/feed", title: "Papers" });
  const t = server.now;
  const nextArticle = server.deliver(feed.id, {
    title: "次の記事",
    summary: "次の記事の要約",
    publishedAt: t - 2000,
  });
  const pdfArticle = server.deliver(feed.id, {
    title: "PDF の記事",
    url: "https://example.com/paper.pdf",
    summary: options.summary ?? "PDF の記事の要約",
    publishedAt: t - 1000,
    ...(options.translated
      ? {
          translation: {
            language: "en",
            status: "translated" as const,
            title: "訳した PDF の記事",
            summary: "訳した要約",
            translatedAt: new Date(t).toISOString(),
          },
        }
      : {}),
  });
  server.pdfs.set(pdfArticle.id, pdfFixture(pages));
  if (options.text !== undefined) server.pageContents.set(pdfArticle.id, options.text);
  if (options.translated) server.translatedContents.set(pdfArticle.id, "<p>訳した本文</p>");
  return { server, pdfArticle, nextArticle };
}

async function open(page: Page, context: BrowserContext, seeded: Seeded, title = "PDF の記事") {
  await routeFakeSendo(context, seeded.server);
  await page.goto("/");
  await signIn(page);
  await page.locator(".article-list .item", { hasText: title }).click();
  return page.locator(".article-view");
}

/** 描いたページの数（canvas を描き終えたもの） */
function drawn(view: Locator): Locator {
  return view.locator(".pdf-page canvas.drawn");
}

function actions(page: Page) {
  return page.getByRole("dialog").filter({
    has: page.getByRole("heading", { name: "Article actions", exact: true }),
  });
}

async function chooseAction(page: Page, name: string) {
  await page.locator(".article-view").getByRole("button", { name: "More actions" }).click();
  await actions(page).getByRole("button", { name, exact: true }).click();
  await expect(actions(page)).not.toBeVisible();
}

const PDFJS_FILES = (url: URL) =>
  /\/assets\/(PdfView-|pdf\.worker)/.test(url.pathname) || url.pathname.startsWith("/pdfjs/");

test("PDF の記事を開くと、PDF のすべてのページを記事の画面に描く。CSP の違反は出ない", async ({
  page,
  context,
}) => {
  const violations = await collectCspViolations(page);
  const seeded = seed([{ text: "Page one" }, { text: "Page two" }, { text: "Page three" }], {
    text: "<p>抜いた文字</p>",
  });
  const loaded: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (PDFJS_FILES(url)) loaded.push(url.pathname);
  });
  await routeFakeSendo(context, seeded.server);
  await page.goto("/");
  await signIn(page);
  await expect(page.locator(".article-list .item", { hasText: "PDF の記事" })).toBeVisible();
  // 開くまでは、PDF.js も PDF も読まない（先読みの全文は取る）
  await expect.poll(() => seeded.server.pageContentRequests).toContain(seeded.pdfArticle.id);
  expect(loaded).toEqual([]);
  expect(seeded.server.pdfRequests).toEqual([]);

  await page.locator(".article-list .item", { hasText: "PDF の記事" }).click();
  const view = page.locator(".article-view");
  await expect(view.locator(".pdf-page")).toHaveCount(3);
  await expect(view).not.toContainText("全文を取得できませんでした");
  await expect(view.locator(".body")).toHaveCount(0);
  for (const index of [0, 1, 2]) {
    const frame = view.locator(".pdf-page").nth(index);
    await frame.scrollIntoViewIfNeeded();
    await expect(frame.locator("canvas.drawn")).toHaveCount(1);
    expect(await blackPixels(frame.locator("canvas"))).toBeGreaterThan(0);
  }
  expect(seeded.server.pdfRequests).toEqual([seeded.pdfArticle.id]);
  expect(loaded.some((path) => path.includes("/assets/PdfView-"))).toBe(true);
  expect(loaded.some((path) => path.includes("/assets/pdf.worker"))).toBe(true);
  expect(await violations()).toEqual([]);
});

/** canvas の中の黒い画素の数（ページの下の黒い四角を描いたか） */
async function blackPixels(canvas: Locator): Promise<number> {
  return canvas.evaluate((element: HTMLCanvasElement) => {
    const context = element.getContext("2d");
    if (context === null || element.width === 0) return 0;
    const { data } = context.getImageData(0, 0, element.width, element.height);
    let count = 0;
    for (let index = 0; index < data.length; index += 4) {
      if (data[index] === 0 && data[index + 1] === 0 && data[index + 2] === 0) count += 1;
    }
    return count;
  });
}

/** canvas の上半分にある、暗い画素の数（ページの上のほうの文字を描いたか） */
async function darkPixelsInTopHalf(canvas: Locator): Promise<number> {
  return canvas.evaluate((element: HTMLCanvasElement) => {
    const context = element.getContext("2d");
    if (context === null || element.width === 0) return 0;
    const { data } = context.getImageData(0, 0, element.width, Math.floor(element.height / 2));
    let count = 0;
    for (let index = 0; index < data.length; index += 4) {
      if ((data[index] ?? 255) < 128 && (data[index + 1] ?? 255) < 128) count += 1;
    }
    return count;
  });
}

/** 記事を出している欄（広い画面）を、そのページの枠の上まで動かす */
async function scrollToPage(view: Locator, index: number) {
  await view
    .locator(".pdf-page")
    .nth(index)
    .evaluate((frame) => frame.scrollIntoView({ block: "start" }));
}

test("フォントを埋め込んでいない日本語の PDF も、CMap を同じオリジンから要るときだけ取って文字を描く", async ({
  page,
  context,
}) => {
  const violations = await collectCspViolations(page);
  const seeded = seed([{ japanese: "日本語の文書" }]);
  const data: { path: string; status: number }[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/pdfjs/"))
      data.push({ path: url.pathname, status: response.status() });
  });
  const view = await open(page, context, seeded);
  const canvas = view.locator(".pdf-page canvas.drawn");
  await expect(canvas).toHaveCount(1);
  expect(await darkPixelsInTopHalf(canvas)).toBeGreaterThan(0);
  // 開いた PDF に要る CMap だけを、同じオリジンから取る（付属のデータを全部は取らない）
  expect(data.map((item) => item.path)).toContainEqual(
    expect.stringMatching(/\/cmaps\/UniJIS-UCS2-H\.bcmap$/),
  );
  expect(data.every((item) => item.status === 200)).toBe(true);
  expect(data.length).toBeLessThan(10);
  // PDF.js も付属のデータも、Service Worker のキャッシュに入れない
  const cached = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) urls.push(new URL(request.url).pathname);
    }
    return urls;
  });
  expect(cached.filter((path) => /\/pdfjs\/|PdfView-|pdf\.worker|\/pdf$/.test(path))).toEqual([]);
  expect(await violations()).toEqual([]);
});

test("付属のデータが読めない（古い版のタブで index.html が返る）ときも、PDF のまま描く", async ({
  page,
  context,
}) => {
  const seeded = seed([{ text: "Page one", japanese: "日本語" }], { text: "<p>抜いた文字</p>" });
  await context.route("**/pdfjs/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Sendo</title>",
    }),
  );
  // 付属のデータを、版付きのパスのほかから取りにいかない
  const stray: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    // PDF.js が付属のデータとして取る名前（場所がないと null<名前> になる）。DB のワーカーの wasm は除く
    const data = /(\.(bcmap|pfb|ttf|icc)|openjpeg\.wasm|jbig2\.wasm|qcms_bg\.wasm)$/;
    if ((data.test(pathname) || pathname.includes("/null")) && !pathname.startsWith("/pdfjs/")) {
      stray.push(pathname);
    }
  });
  const view = await open(page, context, seeded);
  await expect(drawn(view)).toHaveCount(1);
  expect(await blackPixels(view.locator(".pdf-page canvas"))).toBeGreaterThan(0);
  await expect(view.locator(".body")).toHaveCount(0);
  expect(stray).toEqual([]);
});

test("多くのページの PDF では、見えているページと前後 1 ページだけを描き、離れたページの描画は捨てる", async ({
  page,
  context,
}) => {
  const pages = Array.from({ length: 12 }, (_, index) => ({ text: `Page ${index + 1}` }));
  const view = await open(page, context, seed(pages));
  await expect(view.locator(".pdf-page")).toHaveCount(12);
  await expect(drawn(view).first()).toBeVisible();
  // 枠は先に全部作る。描くのは見えているページの近くだけ
  await expect.poll(() => view.locator(".pdf-page canvas").count()).toBeLessThanOrEqual(3);
  await expect(view.locator(".pdf-page").nth(0).locator("canvas")).toHaveCount(1);

  await scrollToPage(view, 8);
  await expect(view.locator(".pdf-page").nth(8).locator("canvas.drawn")).toHaveCount(1);
  await expect(view.locator(".pdf-page").nth(0).locator("canvas")).toHaveCount(0);
  await expect.poll(() => view.locator(".pdf-page canvas").count()).toBeLessThanOrEqual(4);
  const shown = await view
    .locator(".pdf-page")
    .evaluateAll((frames) =>
      frames.flatMap((frame, index) => (frame.querySelector("canvas") ? [index] : [])),
    );
  expect(Math.min(...shown)).toBeGreaterThanOrEqual(6);
  expect(Math.max(...shown)).toBeLessThanOrEqual(10);
});

test("PDF が取れないときは抜いた文字の全文を出し、つながったら PDF を出す", async ({
  page,
  context,
}) => {
  const seeded = seed([{ text: "Page one" }], { text: "<p>抜いた文字</p>" });
  let offline = true;
  await routeFakeSendo(context, seeded.server);
  await context.route(
    (url) => url.pathname.endsWith("/pdf"),
    (route) => (offline ? route.abort("internetdisconnected") : route.fallback()),
  );
  await page.goto("/");
  await signIn(page);
  await page.locator(".article-list .item", { hasText: "PDF の記事" }).click();
  const view = page.locator(".article-view");
  await expect(view.locator(".body")).toHaveText("抜いた文字");
  await expect(view.locator(".pdf-page")).toHaveCount(0);

  offline = false;
  await context.setOffline(true);
  await context.setOffline(false);
  await expect(drawn(view)).toHaveCount(1);
  await expect(view.locator(".body")).toHaveCount(0);
});

test("抜いた文字も空の PDF の記事で PDF が取れないときは、要約と元の記事へのリンクを出す", async ({
  page,
  context,
}) => {
  const seeded = seed([{ text: "Scan" }], { summary: "スキャンした PDF の要約" });
  await routeFakeSendo(context, seeded.server);
  await context.route(
    (url) => url.pathname.endsWith("/pdf"),
    (route) =>
      route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "x" } } }),
  );
  await page.goto("/");
  await signIn(page);
  await page.locator(".article-list .item", { hasText: "PDF の記事" }).click();
  const view = page.locator(".article-view");
  await expect(view.locator("p.summary")).toHaveText("スキャンした PDF の要約");
  await expect(view.getByRole("link", { name: "元の記事", exact: true })).toHaveAttribute(
    "href",
    "https://example.com/paper.pdf",
  );
});

test("PDF.js を読み込めないとき（古い版のタブなど）は、抜いた文字の全文に落とす", async ({
  page,
  context,
}) => {
  const seeded = seed([{ text: "Page one" }], { text: "<p>抜いた文字</p>" });
  await context.route("**/assets/PdfView-*.js", (route) =>
    route.fulfill({ status: 404, body: "" }),
  );
  const view = await open(page, context, seeded);
  await expect(view.locator(".body")).toHaveText("抜いた文字");
  await expect(view.locator(".pdf-page")).toHaveCount(0);
});

test("PDF.js のワーカーを読み込めないとき（古い版のタブで index.html が返る）は、抜いた文字の全文に落とす", async ({
  page,
  context,
}) => {
  const seeded = seed([{ text: "Page one" }], { text: "<p>抜いた文字</p>" });
  await context.route("**/assets/pdf.worker.min-*.mjs", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Sendo</title>",
    }),
  );
  const view = await open(page, context, seeded);
  await expect(view.locator(".body")).toHaveText("抜いた文字");
  await expect(view.getByText("PDF を読み込んでいます…")).toHaveCount(0);
});

for (const [name, bytes] of [
  ["壊れた PDF", new TextEncoder().encode("%PDF-1.4\nbroken")],
  ["ページのない PDF", pdfFixture([])],
] as const) {
  test(`${name}は描けないので、抜いた文字の全文に落とす`, async ({ page, context }) => {
    const seeded = seed([{ text: "Page one" }], { text: "<p>抜いた文字</p>" });
    seeded.server.pdfs.set(seeded.pdfArticle.id, bytes);
    const view = await open(page, context, seeded);
    await expect(view.locator(".body")).toHaveText("抜いた文字");
    await expect(view.locator(".pdf-page")).toHaveCount(0);
  });
}

test("PDF を取っている途中に次の記事へ移ったら、届いた PDF を使わない。戻ったら取り直して描く", async ({
  page,
  context,
}) => {
  const seeded = seed([{ text: "Page one" }], { text: "<p>抜いた文字</p>" });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  await routeFakeSendo(context, seeded.server);
  await context.route(
    (url) => url.pathname.endsWith("/pdf"),
    async (route) => {
      if (first) {
        first = false;
        await blocked;
      }
      await route.fallback();
    },
  );
  await page.goto("/");
  await signIn(page);
  await page.locator(".article-list .item", { hasText: "PDF の記事" }).click();
  const view = page.locator(".article-view");
  await expect(view.getByText("PDF を読み込んでいます…")).toBeVisible();
  await page.keyboard.press("j");
  await expect(view.getByRole("heading", { name: "次の記事" })).toBeVisible();
  release();
  await expect.poll(() => seeded.server.pdfRequests.length).toBe(1);
  await page.waitForTimeout(300);
  await expect(view.locator(".pdf-page")).toHaveCount(0);
  await expect(view.getByRole("heading", { name: "次の記事" })).toBeVisible();

  await page.keyboard.press("k");
  await expect(view.getByRole("heading", { name: "PDF の記事" })).toBeVisible();
  await expect(drawn(view)).toHaveCount(1);
  expect(seeded.server.pdfRequests).toEqual([seeded.pdfArticle.id, seeded.pdfArticle.id]);
});

test("More actions で、PDF と抜いた文字の表示を切り替えられる", async ({ page, context }) => {
  const view = await open(
    page,
    context,
    seed([{ text: "Page one" }], { text: "<p>抜いた文字</p>" }),
  );
  await expect(drawn(view)).toHaveCount(1);
  await chooseAction(page, "Show text");
  await expect(view.locator(".body")).toHaveText("抜いた文字");
  await expect(view.locator(".pdf-page")).toHaveCount(0);
  await chooseAction(page, "Show PDF");
  await expect(drawn(view)).toHaveCount(1);
});

test("訳文のある PDF の記事は、訳文（文字）と原文（PDF）を切り替えられる", async ({
  page,
  context,
}) => {
  const seeded = seed([{ text: "Original" }], { text: "<p>抜いた文字</p>", translated: true });
  const view = await open(page, context, seeded, "訳した PDF の記事");
  await expect(view.locator(".body")).toHaveText("訳した本文");
  await expect(view.locator(".pdf-page")).toHaveCount(0);
  expect(seeded.server.pdfRequests).toEqual([]);

  await page.keyboard.press("t");
  await expect(drawn(view)).toHaveCount(1);
  await expect(view.locator(".body")).toHaveCount(0);
  // 訳文を出している間は、PDF と抜いた文字の切り替えを出さない
  await page.keyboard.press("t");
  await expect(view.locator(".body")).toHaveText("訳した本文");
  await view.getByRole("button", { name: "More actions" }).click();
  await expect(actions(page).getByRole("button", { name: "Show text" })).toHaveCount(0);
  await expect(actions(page).getByRole("button", { name: "Show original text" })).toBeVisible();
});

test("PDF の中の http ／ https のリンクを押すと開いて、本文のリンクとして記録する。ほかのスキームは押せない", async ({
  page,
  context,
}) => {
  const seeded = seed(
    [
      {
        text: "Links",
        links: [
          { uri: "https://example.com/linked", y: 600 },
          { uri: "javascript:alert(1)", y: 500 },
          // PDF.js は通すが、http ／ https ではない
          { uri: "mailto:someone@example.com", y: 300 },
          { javascript: "app.alert(1)", y: 400 },
        ],
      },
    ],
    { text: "<p>抜いた文字</p>" },
  );
  await context.route(/^https:\/\/example\.com\//, (route) => route.fulfill({ body: "ok" }));
  const view = await open(page, context, seeded);
  await expect(drawn(view)).toHaveCount(1);
  const links = view.locator(".pdf-page a");
  await expect(links).toHaveCount(1);
  await expect(links).toHaveAttribute("href", "https://example.com/linked");
  await expect(links).toHaveAttribute("rel", "noopener noreferrer");
  const popup = page.waitForEvent("popup");
  await links.click();
  await (await popup).close();
  await page.keyboard.press("Escape");

  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
  await expect
    .poll(() => [...seeded.server.links.values()])
    .toEqual([
      expect.objectContaining({
        articleId: seeded.pdfArticle.id,
        kind: "body",
        url: "https://example.com/linked",
      }),
    ]);
});

test("j ／ k ／ Esc は PDF の記事でも効き、読み込み直したら PDF の同じページの位置に戻す", async ({
  page,
  context,
}) => {
  const pages = Array.from({ length: 5 }, (_, index) => ({ text: `Page ${index + 1}` }));
  const seeded = seed(pages);
  const view = await open(page, context, seeded);
  await expect(drawn(view).first()).toBeVisible();
  await page.keyboard.press("j");
  await expect(view.getByRole("heading", { name: "次の記事" })).toBeVisible();
  await expect(view.locator(".pdf-page")).toHaveCount(0);
  await page.keyboard.press("k");
  await expect(view.getByRole("heading", { name: "PDF の記事" })).toBeVisible();
  await expect(view.locator(".pdf-page")).toHaveCount(5);
  await scrollToPage(view, 3);
  await view.evaluate((element) => element.scrollBy(0, 120));
  await expect(view.locator(".pdf-page").nth(3).locator("canvas.drawn")).toHaveCount(1);
  const top = () =>
    view
      .locator(".pdf-page")
      .nth(3)
      .evaluate((frame) => {
        const scroller = frame.closest(".article-view");
        return frame.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0);
      });
  const saved = await top();
  // 位置は、スクロールが止まってから履歴の項目に覚える
  await page.waitForTimeout(500);

  await page.reload();
  await expect(view.getByRole("heading", { name: "PDF の記事" })).toBeAttached();
  await expect(view.locator(".pdf-page").nth(3).locator("canvas.drawn")).toHaveCount(1);
  await expect.poll(async () => Math.abs((await top()) - saved)).toBeLessThan(4);
  // PDF は手元に置かないので、記事を開くたびに取り直す
  expect(seeded.server.pdfRequests).toEqual(Array(3).fill(seeded.pdfArticle.id));

  await page.keyboard.press("Escape");
  await expect(view.getByRole("heading", { name: "PDF の記事" })).toBeHidden();
});

test("どこまで読んだかは、画面に入ったいちばん後ろのページまでのページ数で測る", async ({
  page,
  context,
}) => {
  const pages = Array.from({ length: 4 }, (_, index) => ({ text: `Page ${index + 1}` }));
  const seeded = seed(pages);
  const view = await open(page, context, seeded);
  await expect(drawn(view).first()).toBeVisible();
  await scrollToPage(view, 1);
  await expect(view.locator(".pdf-page").nth(1).locator("canvas.drawn")).toHaveCount(1);
  for (let i = 0; i < 4; i += 1) {
    await page.mouse.move(400 + i * 10, 400);
    await page.waitForTimeout(1000);
  }
  await page.keyboard.press("Escape");
  await expect(view.getByRole("heading", { name: "PDF の記事" })).toBeHidden();
  const sync = page.getByRole("button", { name: "Sync now" });
  await sync.click();
  await expect(sync).toBeEnabled();
  await expect.poll(() => seeded.server.views.size).toBe(1);
  const [recorded] = [...seeded.server.views.values()];
  // 4 ページのうち、2 ページめ（と、見えていれば 3 ページめ）まで
  expect([50, 75]).toContain(recorded?.depth);
});
