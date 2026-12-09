import { type BrowserContext, expect, type Frame, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";
import { type RunningPreview, startPreview } from "./x-embed-preview";
import { mark, useDiag } from "./_diag";
useDiag();

/**
 * 記事の中の Speaker Deck のスライドを、押してから隔離フレームで出す（docs/decisions/embeds.md の 13〜17）。
 * 手元の preview に、開発用の隔離フレームのオリジン（http://127.0.0.1）を設定し、隔離フレームの
 * ページは、リポジトリの本物（x-embed/speakerdeck.html と speakerdeck.js）を返させる。Speaker Deck
 * （speakerdeck.com）と YouTube（www.youtube-nocookie.com）は、外へ出さずに context.route で偽物にする。
 * 表紙の画像は、sendo の中継の URL に、決めた大きさの画像を返させる
 */

const PORT = 4190;
const READER = `http://localhost:${PORT}`;
const EMBED = `http://127.0.0.1:${PORT}`;
const SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox";

// sendo の test/jobs/speakerdeck-cover.test.ts と同じ形（小文字の 16 進の 24 文字と 32 文字）
const ID_1 = "0123456789abcdef0123456789abcdef";
const ID_2 = "fedcba9876543210fedcba98";
const VIDEO = "dQw4w9WgXcQ";
const player = (id: string) => `https://speakerdeck.com/player/${id}`;
const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const coverOf = (n: number) => `https://files.speakerdeck.com/presentations/${n}/slide_0.jpg`;

// 記事の画面の Service Worker は要らない（同じオリジンの読み込みを横取りする）
test.use({ serviceWorkers: "block" });

let preview: RunningPreview | null = null;
test.beforeAll(async () => {
  preview = await startPreview(PORT, { EMBED_ORIGIN: EMBED });
});
test.afterAll(async () => {
  await preview?.stop();
});

/** 偽のプレイヤー（中のボタンを押した回数を数える） */
const FAKE_PLAYER = `<!doctype html><html><body style="margin:0">
<button id="inner" style="display:block;width:100%;height:100px">中のボタン</button>
<script>window.__clicks = 0; document.getElementById("inner").addEventListener("click", () => { window.__clicks += 1; });</script>
</body></html>`;

type Requested = {
  /** speakerdeck.com への要求 */
  speakerdeck: string[];
  /** ホスト名に youtube を含む要求 */
  youtube: string[];
  /** 隔離フレームのオリジンへの要求 */
  embed: string[];
  /** Speaker Deck のプレイヤーの要求に付いた Referer */
  referers: (string | null)[];
};

async function routeServices(context: BrowserContext): Promise<Requested> {
  const requested: Requested = { speakerdeck: [], youtube: [], embed: [], referers: [] };
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.hostname.endsWith("speakerdeck.com")) requested.speakerdeck.push(request.url());
    if (url.hostname.includes("youtube")) requested.youtube.push(request.url());
    if (request.url().startsWith(`${EMBED}/`)) requested.embed.push(request.url());
  });
  await context.route("https://speakerdeck.com/**", async (route) => {
    requested.referers.push((await route.request().headerValue("referer")) ?? null);
    return route.fulfill({ contentType: "text/html", body: FAKE_PLAYER });
  });
  await context.route("https://**.speakerdeck.com/**", (route) => route.abort("blockedbyclient"));
  await context.route("https://**.youtube-nocookie.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: FAKE_PLAYER }),
  );
  await context.route("https://**.youtube.com/**", (route) => route.abort("blockedbyclient"));
  return requested;
}

/** reader のページの CSP の違反を集める */
async function collectViolations(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const found: string[] = [];
    Object.assign(window, { cspViolations: found });
    document.addEventListener("securitypolicyviolation", (event) => {
      found.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  return () =>
    page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
}

/** 印の付いたリンク（sendo が付けた形）。cover は中継の画像の URL */
function marked(id: string, cover: string | null, text = player(id)): string {
  const image = cover === null ? "" : `<img src="${cover}">`;
  return `<a href="${player(id)}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${id}">${image}${text}</a>`;
}

/** YouTube の動画の印の付いたリンク */
function video(id: string): string {
  return `<a href="${watch(id)}" data-embed="youtube:${id}">${watch(id)}</a>`;
}

/** 決めた大きさの画像（SVG。読めたときの naturalWidth と naturalHeight が、この大きさになる） */
function image(width: number, height: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#468"/></svg>`;
}

type Opened = {
  server: FakeSendo;
  requested: Requested;
  violations: () => Promise<string[]>;
};

/**
 * 記事を届け、reader を開いて、その記事を開く。content は、表紙の中継の URL を作る関数を受ける。
 * covers は、表紙の番号ごとの画像の大きさ（決めていない表紙は、偽の sendo の小さな画像）
 */
async function openArticle(
  page: Page,
  context: BrowserContext,
  content: (cover: (n: number) => string) => string,
  options: {
    origin?: string;
    covers?: Record<number, [number, number]>;
    extra?: (server: FakeSendo, feedId: string) => void;
  } = {},
): Promise<Opened> {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const cover = (n: number) => server.imageUrl(coverOf(n));
  server.deliver(feed.id, {
    title: "スライドを引いた記事",
    summary: "要約",
    content: content(cover),
  });
  options.extra?.(server, feed.id);
  const requested = await routeServices(context);
  const violations = await collectViolations(page);
  await routeFakeSendo(context, server);
  // 表紙の画像は、決めた大きさで返す（あとに足した route が先に効く）
  for (const [n, [width, height]] of Object.entries(options.covers ?? {})) {
    const original = coverOf(Number(n));
    await context.route(
      (url) => url.pathname === "/api/v1/images" && url.searchParams.get("url") === original,
      (route) => route.fulfill({ contentType: "image/svg+xml", body: image(width, height) }),
    );
  }
  await page.goto(`${options.origin ?? READER}/`);
  await signIn(page);
  await page.locator(".article-list .item", { hasText: "スライドを引いた記事" }).click();
  await expect(page.locator(".article-view h1")).toHaveText("スライドを引いた記事");
  return { server, requested, violations };
}

const slides = (page: Page) => page.locator(".article-view .speakerdeck");
const slide = (page: Page, n: number) => slides(page).nth(n - 1);
const openButton = (page: Page, n: number) =>
  slide(page, n).getByRole("button", { name: "Speaker Deck のスライドを開く" });
const openLink = (page: Page, n: number) =>
  slide(page, n).getByRole("link", { name: "Open on Speaker Deck" });
const playButton = (page: Page) =>
  page.locator(".article-view .youtube").getByRole("button", { name: "YouTube の動画を再生する" });

/** スライドの隔離フレームの中の、Speaker Deck のプレイヤーの文書 */
async function playerOf(page: Page, id: string): Promise<Frame> {
  const find = () => page.frames().find((frame) => frame.url() === player(id));
  await expect.poll(() => find() !== undefined).toBe(true);
  const frame = find();
  if (frame === undefined) throw new Error("プレイヤーがない");
  await frame.waitForLoadState("load");
  return frame;
}

/** 枠の幅 ÷ 高さ */
async function ratioOf(page: Page, n: number): Promise<number> {
  const box = await slide(page, n).locator(".frame").boundingBox();
  if (box === null) throw new Error("枠がない");
  return box.width / box.height;
}

/** 表紙の画像が読めるのを待つ */
async function coverLoaded(page: Page, n: number): Promise<void> {
  await expect
    .poll(() =>
      slide(page, n)
        .locator(".frame img")
        .evaluate((node) => (node as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
}

async function topOf(page: Page, text: string): Promise<number> {
  const box = await page.locator(".article-view .body p", { hasText: text }).boundingBox();
  if (box === null) throw new Error(`${text} がない`);
  return box.y;
}

for (const [label, width, height] of [
  ["4:3", 1024, 768],
  ["16:9", 1920, 1080],
] as const) {
  test(`表紙が ${label} なら、押す前も押したあとも ${label} の枠に出す。押すまで隔離フレームも Speaker Deck も読み込まない`, async ({
    page,
    context,
  }) => {
    const { server, requested, violations } = await openArticle(
      page,
      context,
      (cover) =>
        `<p>前の文 ${marked(ID_1, cover(1), "作者の書いた文字")} 後の文</p><p>後の段落</p>`,
      { covers: { 1: [width, height] } },
    );
    const item = slide(page, 1);
    await expect(item).toHaveCount(1);
    // 表紙は sendo の中継の画像で、枠いっぱい
    const cover = item.locator(".frame img");
    await expect(cover).toHaveAttribute("src", server.imageUrl(coverOf(1)));
    await coverLoaded(page, 1);
    // 枠は入れ物の幅いっぱいで、表紙と同じ縦横比
    await expect.poll(() => ratioOf(page, 1)).toBeCloseTo(width / height, 2);
    const before = await item.locator(".frame").boundingBox();
    if (before === null) throw new Error("枠がない");
    const bodyWidth = (await page.locator(".article-view .body").boundingBox())?.width ?? 0;
    expect(Math.abs(before.width - bodyWidth)).toBeLessThanOrEqual(1);
    await expect(openButton(page, 1)).toBeVisible();
    await expect(openLink(page, 1)).toHaveAttribute("href", player(ID_1));
    // リンクの文字は出さない。段落の文の中にあれば、そこで分ける
    await expect(page.locator(".article-view .body")).not.toContainText("作者の書いた文字");
    const order = await page
      .locator(".article-view .embed-split > *")
      .evaluateAll((nodes) =>
        nodes.map((node) => `${node.tagName.toLowerCase()}:${node.textContent?.trim()}`),
      );
    expect(order).toEqual(["p:前の文", "div:Open on Speaker Deck", "p:後の文"]);
    await page.waitForTimeout(300);
    expect(requested.speakerdeck).toEqual([]);
    expect(requested.embed).toEqual([]);
    await expect(item.locator("iframe")).toHaveCount(0);

    await mark(page, `before.y=${before.y} h=${before.height}`);
    const gap = (await topOf(page, "後の段落")) - before.y;
    await mark(page, `gap=${gap}`);
    await openButton(page, 1).click();
    const iframe = item.locator("iframe");
    await expect(iframe).toHaveAttribute("src", `${EMBED}/speakerdeck#id=${ID_1}`);
    await expect(iframe).toHaveAttribute("sandbox", SANDBOX);
    await expect(iframe).toHaveAttribute("allow", "fullscreen");
    await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect(iframe).toHaveAttribute("title", "Speaker Deck のスライド");
    await expect(iframe).toHaveAttribute("tabindex", "-1");
    for (const name of ["loading", "srcdoc", "style"]) {
      expect(await iframe.getAttribute(name), name).toBeNull();
    }
    // 中で、Speaker Deck のプレイヤーを出す。Referer は送らない
    await playerOf(page, ID_1);
    const inner = page.frameLocator(".article-view .speakerdeck iframe").locator("iframe");
    await expect(inner).toHaveAttribute("allow", "fullscreen");
    expect(requested.referers).toEqual([null]);
    // 押す前と同じ大きさで、その下の本文は動かない。押す前の形は消える
    const after = await iframe.boundingBox();
    if (after === null) throw new Error("iframe がない");
    await mark(page, `after.y=${after.y} h=${after.height}`);
    await mark(page, `para=${await topOf(page, "後の段落")}`);
    expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
    expect(Math.abs((await topOf(page, "後の段落")) - after.y - gap)).toBeLessThanOrEqual(1);
    await expect(openButton(page, 1)).toHaveCount(0);
    await expect(item.locator("img")).toHaveCount(0);
    // フォーカスは Open on Speaker Deck に移る
    await expect(openLink(page, 1)).toBeFocused();
    expect(requested.youtube).toEqual([]);
    expect(await violations()).toEqual([]);
  });
}

test("表紙がない、読めない、縦横比が範囲の外なら、16:9 の枠に「開く」と Open on Speaker Deck を出す", async ({
  page,
  context,
}) => {
  await openArticle(
    page,
    context,
    (cover) =>
      `${marked(ID_1, null)}<p>間 1</p>${marked(ID_2, cover(2))}<p>間 2</p>${marked(ID_1, cover(3))}`,
    {
      covers: { 3: [4000, 1000] },
      extra: (server) => server.imageStatusFor.set(coverOf(2), 404),
    },
  );
  for (const n of [1, 2, 3]) {
    await expect(slide(page, n).locator(".frame")).toBeVisible();
    await expect(openButton(page, n)).toBeVisible();
    await expect(openLink(page, n)).toBeVisible();
  }
  await expect(slide(page, 1).locator(".frame img")).toHaveCount(0);
  await expect(slide(page, 2).locator(".frame img")).toHaveCount(0);
  await coverLoaded(page, 3);
  for (const n of [1, 2, 3]) {
    await expect.poll(() => ratioOf(page, n), `${n}`).toBeCloseTo(16 / 9, 2);
  }
  // 押したあとも 16:9
  await openButton(page, 3).click();
  await expect(slide(page, 3).locator("iframe")).toHaveCount(1);
  const box = await slide(page, 3).locator("iframe").boundingBox();
  expect((box?.width ?? 0) / (box?.height ?? 1)).toBeCloseTo(16 / 9, 2);
});

test("表紙は押しても何もしない", async ({ page, context }) => {
  const { requested } = await openArticle(page, context, (cover) => marked(ID_1, cover(1)), {
    covers: { 1: [1024, 768] },
  });
  await coverLoaded(page, 1);
  const box = await slide(page, 1).locator(".frame").boundingBox();
  if (box === null) throw new Error("枠がない");
  await page.mouse.click(box.x + 10, box.y + 10);
  await page.waitForTimeout(500);
  await expect(slide(page, 1).locator("iframe")).toHaveCount(0);
  await expect(openButton(page, 1)).toBeVisible();
  expect(requested.embed).toEqual([]);
  expect(requested.speakerdeck).toEqual([]);
});

test("印の値の形が違う、知らないサービス、a でない要素は、ふつうのリンクのまま出す", async ({
  page,
  context,
}) => {
  await openArticle(
    page,
    context,
    (cover) =>
      `<p><a href="${player(ID_1)}" data-embed="vimeo:${ID_1}">知らないサービス</a></p>` +
      `<p><a href="${player(ID_1)}" data-embed="speakerdeck:${ID_1.slice(1)}">31 文字</a></p>` +
      `<p><a href="${player(ID_1)}" data-embed="speakerdeck:${ID_1.toUpperCase()}"><img src="${cover(1)}" alt="画像">大文字</a></p>` +
      `<p data-embed="speakerdeck:${ID_1}"><a href="${player(ID_2)}">a でない要素</a></p>`,
  );
  await expect(slides(page)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open on Speaker Deck" })).toHaveCount(0);
  const body = page.locator(".article-view .body");
  for (const name of ["知らないサービス", "31 文字", /大文字/]) {
    await expect(body.getByRole("link", { name })).toHaveAttribute("href", player(ID_1));
  }
  await expect(body.getByRole("link", { name: "a でない要素" })).toHaveAttribute(
    "href",
    player(ID_2),
  );
});

test("隔離フレームのオリジンが未設定なら、「開く」を出さず、表紙と Open on Speaker Deck だけ（表紙もなければ Open だけ）", async ({
  page,
  context,
}) => {
  // EMBED_ORIGIN のない preview（playwright.config.ts の webServer）
  const { requested } = await openArticle(
    page,
    context,
    (cover) => `${marked(ID_1, cover(1))}<p>間</p>${marked(ID_2, null)}`,
    { origin: "http://localhost:4173", covers: { 1: [1024, 768] } },
  );
  await coverLoaded(page, 1);
  await expect(openLink(page, 1)).toBeVisible();
  await expect(slide(page, 2).locator(".frame")).toHaveCount(0);
  await expect(openLink(page, 2)).toBeVisible();
  await expect(page.getByRole("button", { name: "Speaker Deck のスライドを開く" })).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(requested.speakerdeck).toEqual([]);
});

test("オフラインでは「開く」を出さず、表紙と Open on Speaker Deck だけ（表紙が読めなければ Open だけ）。つながったら出す", async ({
  page,
  context,
}) => {
  const { requested } = await openArticle(
    page,
    context,
    (cover) =>
      `${marked(ID_1, cover(1))}<p>間 1</p>${marked(ID_2, null)}<p>間 2</p>${marked(ID_1, cover(2))}`,
    {
      covers: { 1: [1024, 768] },
      extra: (server) => server.imageStatusFor.set(coverOf(2), 404),
    },
  );
  await coverLoaded(page, 1);
  await context.setOffline(true);
  for (const n of [1, 2, 3]) {
    await expect(openButton(page, n)).toHaveCount(0);
    await expect(openLink(page, n)).toBeVisible();
  }
  await expect(slide(page, 1).locator(".frame img")).toBeVisible();
  await expect(slide(page, 2).locator(".frame")).toHaveCount(0);
  await expect(slide(page, 3).locator(".frame")).toHaveCount(0);
  await context.setOffline(false);
  for (const n of [1, 2, 3]) await expect(openButton(page, n)).toBeVisible();
  expect(requested.speakerdeck).toEqual([]);
});

test("押してから 10 秒たっても準備ができなければ、押す前の形に戻し、読み込めなかったと出す。押し直すと消える", async ({
  page,
  context,
}) => {
  await page.clock.install();
  const { requested } = await openArticle(page, context, (cover) => marked(ID_1, cover(1)), {
    covers: { 1: [1024, 768] },
  });
  await coverLoaded(page, 1);
  // 隔離フレームのページは開くが、準備ができたと知らせない
  let silent = true;
  await context.route(`${EMBED}/speakerdeck.js`, (route) =>
    silent ? route.fulfill({ contentType: "text/javascript", body: "" }) : route.fallback(),
  );
  await openButton(page, 1).click();
  const iframe = slide(page, 1).locator("iframe");
  await expect(iframe).toHaveCount(1);
  await expect
    .poll(() => requested.embed.some((url) => url.endsWith("/speakerdeck.js")))
    .toBe(true);
  await page.clock.fastForward(8_000);
  await expect(iframe).toHaveCount(1);
  // 時計は、早送りの間も実際の時間で進むので、境の前後に少し幅を持たせる
  await page.clock.fastForward(2_500);
  await expect(iframe).toHaveCount(0);
  await expect(openButton(page, 1)).toBeVisible();
  await expect(slide(page, 1).locator(".frame img")).toBeVisible();
  await expect(slide(page, 1).getByRole("status")).toHaveText("スライドを読み込めませんでした。");
  // 戻した枠も、表紙の縦横比のまま
  await expect.poll(() => ratioOf(page, 1)).toBeCloseTo(4 / 3, 2);
  expect(requested.speakerdeck).toEqual([]);

  // もう一度押せば、文を消して最初から読み込む。準備ができたら、10 秒たっても外さない
  silent = false;
  await openButton(page, 1).click();
  await expect(slide(page, 1).getByRole("status")).toHaveCount(0);
  await playerOf(page, ID_1);
  await page.clock.fastForward(15_000);
  await expect(slide(page, 1).locator("iframe")).toHaveCount(1);
});

test("YouTube の動画を再生中にスライドを押すと、動画は押す前の形に戻る（逆も同じ）", async ({
  page,
  context,
}) => {
  await openArticle(page, context, (cover) => `${video(VIDEO)}${marked(ID_1, cover(1))}`, {
    covers: { 1: [1024, 768] },
  });
  const youtubeFrame = page.locator(".article-view .youtube iframe");
  await playButton(page).click();
  await expect(youtubeFrame).toHaveCount(1);
  await openButton(page, 1).click();
  await expect(slide(page, 1).locator("iframe")).toHaveAttribute(
    "src",
    `${EMBED}/speakerdeck#id=${ID_1}`,
  );
  await expect(youtubeFrame).toHaveCount(0);
  await expect(playButton(page)).toBeVisible();
  await expect(page.locator(".article-view iframe")).toHaveCount(1);

  await playButton(page).click();
  await expect(youtubeFrame).toHaveCount(1);
  await expect(slide(page, 1).locator("iframe")).toHaveCount(0);
  await expect(openButton(page, 1)).toBeVisible();
  await expect(slide(page, 1).locator(".frame img")).toBeVisible();
  await expect.poll(() => ratioOf(page, 1)).toBeCloseTo(4 / 3, 2);
  await expect(page.locator(".article-view iframe")).toHaveCount(1);
});

test("プレイヤーの中を押したあとも j ／ k ／ Esc が効き、記事を替えるとプレイヤーも外れる", async ({
  page,
  context,
}) => {
  await openArticle(page, context, (cover) => marked(ID_1, cover(1)), {
    extra: (server, feedId) =>
      server.deliver(feedId, {
        title: "次の記事",
        summary: "要約",
        content: "<p>次の本文</p>",
        publishedAt: 0,
      }),
  });
  await openButton(page, 1).click();
  const inner = await playerOf(page, ID_1);
  await page
    .frameLocator(".article-view .speakerdeck iframe")
    .frameLocator("iframe")
    .locator("#inner")
    .click();
  await expect
    .poll(() => inner.evaluate(() => (window as unknown as { __clicks: number }).__clicks))
    .toBe(1);
  // フォーカスは本文に戻る
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.className ?? ""))
    .toContain("content");
  await page.keyboard.press("j");
  await expect(page.locator(".article-view h1")).toHaveText("次の記事");
  await expect(page.locator(".article-view iframe")).toHaveCount(0);
  await page.keyboard.press("k");
  await expect(page.locator(".article-view h1")).toHaveText("スライドを引いた記事");
  await page.keyboard.press("Escape");
  await expect(page.locator(".article-view h1")).toHaveCount(0);
});

test.describe("Speaker Deck の隔離フレームのページ", () => {
  /** reader の画面に、隔離フレームのページを本番と同じ属性の iframe で開き、届いた知らせを集める */
  async function openFrame(page: Page, hash: string): Promise<void> {
    await page.goto(`${READER}/`);
    await page.evaluate(
      ({ src, sandbox }) => {
        const found: unknown[] = [];
        Object.assign(window, { received: found });
        window.addEventListener("message", (event) => found.push(event.data));
        const iframe = document.createElement("iframe");
        iframe.id = "test-frame";
        iframe.setAttribute("sandbox", sandbox);
        iframe.setAttribute("referrerpolicy", "no-referrer");
        iframe.addEventListener("load", () => {
          Object.assign(window, { frameLoaded: true });
        });
        iframe.src = src;
        document.body.append(iframe);
      },
      { src: `${EMBED}/speakerdeck${hash}`, sandbox: SANDBOX },
    );
    await expect.poll(() => page.evaluate(() => "frameLoaded" in window)).toBe(true);
  }

  const received = (page: Page) =>
    page.evaluate(() => (window as unknown as { received: unknown[] }).received);
  const hello = (page: Page) =>
    page.evaluate((origin) => {
      const frame = document.getElementById("test-frame") as HTMLIFrameElement;
      frame.contentWindow?.postMessage({ type: "sendo:embed:hello" }, origin);
    }, EMBED);
  const players = (page: Page) => page.frameLocator("#test-frame").locator("iframe").count();

  for (const id of [ID_1, ID_2]) {
    test(`挨拶を受けたら、中にプレイヤーを足し、準備ができたと 1 回だけ送る（${id.length} 文字）`, async ({
      page,
      context,
    }) => {
      const requested = await routeServices(context);
      await openFrame(page, `#id=${id}`);
      // 挨拶の前は、Speaker Deck に通信しない
      expect(await players(page)).toBe(0);
      expect(requested.speakerdeck).toEqual([]);
      await hello(page);
      await expect.poll(() => received(page)).toEqual([{ type: "sendo:embed:ready" }]);
      expect(await players(page)).toBe(1);
      await expect(page.frameLocator("#test-frame").locator("iframe")).toHaveAttribute(
        "src",
        player(id),
      );
      await playerOf(page, id);
      // 隔離フレームのページは Referrer-Policy: no-referrer なので、Referer を送らない
      expect(requested.referers).toEqual([null]);
      // 2 回目の挨拶では、足さず、送らない
      await hello(page);
      await page.waitForTimeout(300);
      expect(await received(page)).toEqual([{ type: "sendo:embed:ready" }]);
      expect(await players(page)).toBe(1);
    });
  }

  for (const hash of [
    `#id=${ID_1.slice(1)}`,
    `#id=${ID_1}0`,
    `#id=${ID_2.toUpperCase()}`,
    `#id=${VIDEO}`,
    "",
  ]) {
    test(`ID の形が違えば（${hash || "なし"}）、何も足さず、知らせも送らない`, async ({
      page,
      context,
    }) => {
      const requested = await routeServices(context);
      await openFrame(page, hash);
      await hello(page);
      await page.waitForTimeout(500);
      expect(await received(page)).toEqual([]);
      expect(await players(page)).toBe(0);
      expect(requested.speakerdeck).toEqual([]);
    });
  }

  test("親でない窓からの挨拶は受けない", async ({ page, context }) => {
    await routeServices(context);
    await openFrame(page, `#id=${ID_1}`);
    await page
      .frameLocator("#test-frame")
      .locator("body")
      .evaluate((_, origin) => window.postMessage({ type: "sendo:embed:hello" }, origin), EMBED);
    await page.waitForTimeout(500);
    expect(await received(page)).toEqual([]);
    expect(await players(page)).toBe(0);
  });
});
