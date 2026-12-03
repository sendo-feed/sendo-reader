import { type BrowserContext, expect, type Frame, type Page, test } from "@playwright/test";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";
import { type RunningPreview, startPreview } from "./x-embed-preview";

/**
 * 記事の中の YouTube の動画を、押してから隔離フレームで再生する（docs/decisions/embeds.md の 8〜12）。
 * 手元の preview に、開発用の隔離フレームのオリジン（http://127.0.0.1）を設定し、隔離フレームの
 * ページは、リポジトリの本物（x-embed/youtube.html と youtube.js）を返させる。YouTube
 * （www.youtube-nocookie.com）は、外へ出さずに context.route で偽物にする
 */

const PORT = 4189;
const READER = `http://localhost:${PORT}`;
const EMBED = `http://127.0.0.1:${PORT}`;
const SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox";
const ALLOW = "autoplay; fullscreen; encrypted-media; picture-in-picture";

const ID_1 = "dQw4w9WgXcQ";
const ID_2 = "abc_DEF-123";
const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;

// 記事の画面の Service Worker は要らない（同じオリジンの読み込みを横取りする）
test.use({ serviceWorkers: "block" });

let preview: RunningPreview | null = null;
test.beforeAll(async () => {
  preview = await startPreview(PORT, { EMBED_ORIGIN: EMBED });
});
test.afterAll(async () => {
  await preview?.stop();
});

/** 偽の YouTube のプレイヤー（中のボタンを押した回数を数える） */
const FAKE_PLAYER = `<!doctype html><html><body style="margin:0">
<button id="inner" style="display:block;width:100%;height:100px">中のボタン</button>
<script>window.__clicks = 0; document.getElementById("inner").addEventListener("click", () => { window.__clicks += 1; });</script>
</body></html>`;

type Requested = {
  /** ホスト名に youtube を含む要求 */
  youtube: string[];
  /** 隔離フレームのオリジンへの要求 */
  embed: string[];
  /** YouTube のプレイヤーの要求に付いた Referer */
  referers: (string | null)[];
};

async function routeYouTube(context: BrowserContext): Promise<Requested> {
  const requested: Requested = { youtube: [], embed: [], referers: [] };
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.hostname.includes("youtube")) requested.youtube.push(request.url());
    if (request.url().startsWith(`${EMBED}/`)) requested.embed.push(request.url());
  });
  await context.route("https://**.youtube-nocookie.com/**", async (route) => {
    requested.referers.push((await route.request().headerValue("referer")) ?? null);
    return route.fulfill({ contentType: "text/html", body: FAKE_PLAYER });
  });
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

/** 印の付いたリンク（sendo が付けた形）。thumbnail は中継の画像の URL */
function marked(id: string, thumbnail: string | null, text = watch(id)): string {
  const image = thumbnail === null ? "" : `<img src="${thumbnail}" alt="">`;
  return `<a href="${watch(id)}" data-embed="youtube:${id}">${image}${text}</a>`;
}

function filler(count: number, from = 0): string {
  return Array.from(
    { length: count },
    (_, i) => `<p>段落 ${from + i}。${"本文。".repeat(30)}</p>`,
  ).join("");
}

type Opened = {
  server: FakeSendo;
  requested: Requested;
  violations: () => Promise<string[]>;
};

/**
 * 記事を届け、reader を開いて、その記事を開く。content は、サムネイルの中継の URL を作る関数を受ける
 */
async function openArticle(
  page: Page,
  context: BrowserContext,
  content: (thumb: (n: number) => string) => string,
  options: {
    origin?: string;
    extra?: (server: FakeSendo, feedId: string) => void;
  } = {},
): Promise<Opened> {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const thumb = (n: number) => server.imageUrl(`https://i.ytimg.com/vi/${n}/hqdefault.jpg`);
  server.deliver(feed.id, { title: "動画を引いた記事", summary: "要約", content: content(thumb) });
  options.extra?.(server, feed.id);
  const requested = await routeYouTube(context);
  const violations = await collectViolations(page);
  await routeFakeSendo(context, server);
  await page.goto(`${options.origin ?? READER}/`);
  await signIn(page);
  await page.locator(".article-list .item", { hasText: "動画を引いた記事" }).click();
  await expect(page.locator(".article-view h1")).toHaveText("動画を引いた記事");
  return { server, requested, violations };
}

const videos = (page: Page) => page.locator(".article-view .youtube");
const video = (page: Page, n: number) => videos(page).nth(n - 1);
const playButton = (page: Page, n: number) =>
  video(page, n).getByRole("button", { name: "YouTube の動画を再生する" });
const openLink = (page: Page, n: number) =>
  video(page, n).getByRole("link", { name: "Open on YouTube" });

/** 動画の隔離フレームの中の、YouTube のプレイヤーの文書 */
async function playerOf(page: Page, id: string): Promise<Frame> {
  const find = () =>
    page
      .frames()
      .find((frame) => frame.url().startsWith(`https://www.youtube-nocookie.com/embed/${id}`));
  await expect.poll(() => find() !== undefined).toBe(true);
  const frame = find();
  if (frame === undefined) throw new Error("プレイヤーがない");
  await frame.waitForLoadState("load");
  return frame;
}

async function topOf(page: Page, text: string): Promise<number> {
  const box = await page.locator(".article-view .body p", { hasText: text }).boundingBox();
  if (box === null) throw new Error(`${text} がない`);
  return box.y;
}

test("押す前は、16:9 の枠にサムネイル、再生のボタン、Open on YouTube を出し、YouTube に通信しない", async ({
  page,
  context,
}) => {
  const { server, requested, violations } = await openArticle(
    page,
    context,
    (thumb) => `<p>前の文 ${marked(ID_1, thumb(1), "作者の書いた文字")} 後の文</p><p>次の段落</p>`,
  );
  const item = video(page, 1);
  await expect(item).toHaveCount(1);
  // 枠は入れ物の幅いっぱいの 16:9
  const frame = item.locator(".frame");
  const box = await frame.boundingBox();
  const bodyWidth = (await page.locator(".article-view .body").boundingBox())?.width ?? 0;
  expect(Math.abs((box?.width ?? 0) - bodyWidth)).toBeLessThanOrEqual(1);
  expect(Math.abs((box?.height ?? 0) - (bodyWidth * 9) / 16)).toBeLessThanOrEqual(1);
  // サムネイルは sendo の中継の画像で、枠いっぱい
  const image = frame.locator("img");
  await expect(image).toHaveAttribute(
    "src",
    server.imageUrl("https://i.ytimg.com/vi/1/hqdefault.jpg"),
  );
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  expect(
    Math.abs(((await image.boundingBox())?.width ?? 0) - (box?.width ?? 0)),
  ).toBeLessThanOrEqual(1);
  await expect(playButton(page, 1)).toBeVisible();
  await expect(openLink(page, 1)).toHaveAttribute("href", watch(ID_1));
  // リンクの文字は出さない
  await expect(page.locator(".article-view .body")).not.toContainText("作者の書いた文字");
  // 段落の文の中にあれば、そこで分ける（前の文、動画、後の文の順）
  const order = await page
    .locator(".article-view .youtube-split > *")
    .evaluateAll((nodes) =>
      nodes.map((node) => `${node.tagName.toLowerCase()}:${node.textContent?.trim()}`),
    );
  expect(order).toEqual(["p:前の文", "div:Open on YouTube", "p:後の文"]);
  await expect(page.locator(".article-view .body p", { hasText: "次の段落" })).toBeVisible();

  await page.waitForTimeout(500);
  expect(requested.youtube).toEqual([]);
  expect(requested.embed).toEqual([]);
  await expect(item.locator("iframe")).toHaveCount(0);
  expect(await violations()).toEqual([]);
});

test("印のリンクに画像がなければ、同じ枠に再生のボタンと Open on YouTube を出す", async ({
  page,
  context,
}) => {
  await openArticle(page, context, () => `<p>${marked(ID_1, null)}</p>`);
  const frame = video(page, 1).locator(".frame");
  await expect(frame).toBeVisible();
  await expect(frame.locator("img")).toHaveCount(0);
  const box = await frame.boundingBox();
  expect(Math.abs((box?.height ?? 0) - ((box?.width ?? 0) * 9) / 16)).toBeLessThanOrEqual(1);
  await expect(playButton(page, 1)).toBeVisible();
  await expect(openLink(page, 1)).toBeVisible();
});

test("押すと、同じ大きさの枠の隔離フレームで youtube-nocookie.com のプレイヤーを出し、下の本文は動かない", async ({
  page,
  context,
}) => {
  const { requested, violations } = await openArticle(
    page,
    context,
    (thumb) => `<p>前の文</p>${marked(ID_1, thumb(1))}<p>後の段落</p>`,
  );
  const item = video(page, 1);
  const before = await item.locator(".frame").boundingBox();
  if (before === null) throw new Error("枠がない");
  // 枠から、その下の段落までの間（記事を開いたあとの動きで、画面の中の位置ごと少しずれることがある）
  const gap = (await topOf(page, "後の段落")) - before.y;
  await playButton(page, 1).click();

  const iframe = item.locator("iframe");
  await expect(iframe).toHaveAttribute("src", `${EMBED}/youtube#id=${ID_1}`);
  await expect(iframe).toHaveAttribute("sandbox", SANDBOX);
  await expect(iframe).toHaveAttribute("allow", ALLOW);
  await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(iframe).toHaveAttribute("title", "YouTube の動画");
  await expect(iframe).toHaveAttribute("tabindex", "-1");
  for (const name of ["loading", "srcdoc", "style"]) {
    expect(await iframe.getAttribute(name), name).toBeNull();
  }
  // 中で、youtube-nocookie.com のプレイヤーを自動再生で出す
  const player = await playerOf(page, ID_1);
  expect(player.url()).toBe(`https://www.youtube-nocookie.com/embed/${ID_1}?autoplay=1`);
  const inner = page.frameLocator(".article-view .youtube iframe").locator("iframe");
  await expect(inner).toHaveAttribute("allow", ALLOW);
  // YouTube に送る Referer は、隔離フレームのオリジンだけ（パスとハッシュは送らない）
  expect(requested.referers).toEqual([`${EMBED}/`]);

  // 押す前と同じ大きさで、その下の本文は動かない。押す前の形は消える
  const after = await iframe.boundingBox();
  if (after === null) throw new Error("iframe がない");
  expect({ width: after.width, height: after.height }).toEqual({
    width: before.width,
    height: before.height,
  });
  expect((await topOf(page, "後の段落")) - after.y).toBe(gap);
  await expect(playButton(page, 1)).toHaveCount(0);
  await expect(item.locator("img")).toHaveCount(0);
  // フォーカスは Open on YouTube に移る
  await expect(openLink(page, 1)).toBeFocused();
  expect(await violations()).toEqual([]);
});

test("サムネイルは押しても何もしない", async ({ page, context }) => {
  const { requested } = await openArticle(page, context, (thumb) => marked(ID_1, thumb(1)));
  const box = await video(page, 1).locator(".frame").boundingBox();
  if (box === null) throw new Error("枠がない");
  // 再生のボタン（真ん中）から離れた、サムネイルの隅
  await page.mouse.click(box.x + 10, box.y + 10);
  await page.waitForTimeout(500);
  await expect(video(page, 1).locator("iframe")).toHaveCount(0);
  await expect(playButton(page, 1)).toBeVisible();
  expect(requested.embed).toEqual([]);
  expect(requested.youtube).toEqual([]);
});

test("再生のボタンは Tab で止まり、Enter と Space で押せ、押したらフォーカスが Open on YouTube に移る。iframe は Tab の順に入らない", async ({
  page,
  context,
}) => {
  await openArticle(
    page,
    context,
    (thumb) =>
      `<p><a href="https://example.com/before">前のリンク</a></p>${marked(ID_1, thumb(1))}` +
      `${marked(ID_2, thumb(2))}<p><a href="https://example.com/after">後ろのリンク</a></p>`,
  );
  const body = page.locator(".article-view .body");
  await body.getByRole("link", { name: "前のリンク" }).focus();
  for (const next of [playButton(page, 1), openLink(page, 1), playButton(page, 2)]) {
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
  }
  // Space で 2 つ目、Enter で 1 つ目を押す
  await page.keyboard.press("Space");
  await expect(video(page, 2).locator("iframe")).toHaveCount(1);
  await expect(openLink(page, 2)).toBeFocused();
  await playButton(page, 1).focus();
  await page.keyboard.press("Enter");
  await expect(video(page, 1).locator("iframe")).toHaveCount(1);
  await expect(openLink(page, 1)).toBeFocused();
  await playerOf(page, ID_1);
  // プレイヤーの iframe には入らず、次の動画の再生のボタン、Open on YouTube、後ろのリンクへ進む
  for (const next of [
    playButton(page, 2),
    openLink(page, 2),
    body.getByRole("link", { name: "後ろのリンク" }),
  ]) {
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
  }
});

test("2 つ目の動画を押すと、1 つ目は押す前の形に戻る", async ({ page, context }) => {
  await openArticle(page, context, (thumb) => `${marked(ID_1, thumb(1))}${marked(ID_2, null)}`);
  await playButton(page, 1).click();
  await expect(video(page, 1).locator("iframe")).toHaveCount(1);
  await playButton(page, 2).click();
  await expect(video(page, 2).locator("iframe")).toHaveAttribute(
    "src",
    `${EMBED}/youtube#id=${ID_2}`,
  );
  await expect(video(page, 1).locator("iframe")).toHaveCount(0);
  await expect(playButton(page, 1)).toBeVisible();
  await expect(video(page, 1).locator("img")).toBeVisible();
  await expect(page.locator(".article-view iframe")).toHaveCount(1);
});

test("押してから 10 秒たっても準備ができなければ、押す前の形に戻し、読み込めなかったと出す。押し直すと消える", async ({
  page,
  context,
}) => {
  await page.clock.install();
  const { requested } = await openArticle(
    page,
    context,
    (thumb) => `${marked(ID_1, thumb(1))}${marked(ID_2, null)}<p>後の段落</p>`,
  );
  // 隔離フレームのページは開くが、準備ができたと知らせない
  let silent = true;
  await context.route(`${EMBED}/youtube.js`, (route) =>
    silent ? route.fulfill({ contentType: "text/javascript", body: "" }) : route.fallback(),
  );
  await playButton(page, 1).click();
  const iframe = video(page, 1).locator("iframe");
  await expect(iframe).toHaveCount(1);
  await expect.poll(() => requested.embed.some((url) => url.endsWith("/youtube.js"))).toBe(true);
  await page.clock.fastForward(8_000);
  await expect(iframe).toHaveCount(1);
  // 時計は、早送りの間も実際の時間で進むので、境の前後に少し幅を持たせる
  await page.clock.fastForward(2_500);
  await expect(iframe).toHaveCount(0);
  await expect(playButton(page, 1)).toBeVisible();
  await expect(video(page, 1).getByRole("status")).toHaveText("動画を読み込めませんでした。");
  expect(requested.youtube).toEqual([]);

  // ほかの動画を押したら、文を消す
  await playButton(page, 2).click();
  await expect(video(page, 1).getByRole("status")).toHaveCount(0);
  await page.clock.fastForward(10_500);
  await expect(video(page, 2).getByRole("status")).toBeVisible();

  // もう一度押せば、最初から読み込む。準備ができたら、10 秒たっても外さない
  silent = false;
  await playButton(page, 2).click();
  await expect(video(page, 2).getByRole("status")).toHaveCount(0);
  await playerOf(page, ID_2);
  await page.clock.fastForward(15_000);
  await expect(video(page, 2).locator("iframe")).toHaveCount(1);
});

test("オフラインでは再生のボタンを出さず、サムネイルと Open on YouTube だけ（サムネイルもなければ Open だけ）。つながったら出す", async ({
  page,
  context,
}) => {
  const { requested } = await openArticle(
    page,
    context,
    (thumb) => `${marked(ID_1, thumb(1))}<p>間</p>${marked(ID_2, null)}`,
  );
  await expect(video(page, 1).locator("img")).toBeVisible();
  await context.setOffline(true);
  await expect(playButton(page, 1)).toHaveCount(0);
  await expect(playButton(page, 2)).toHaveCount(0);
  await expect(video(page, 1).locator(".frame img")).toBeVisible();
  await expect(openLink(page, 1)).toBeVisible();
  await expect(video(page, 2).locator(".frame")).toHaveCount(0);
  await expect(openLink(page, 2)).toBeVisible();
  await context.setOffline(false);
  await expect(playButton(page, 1)).toBeVisible();
  await expect(playButton(page, 2)).toBeVisible();
  expect(requested.youtube).toEqual([]);
});

test("押したあとにオフラインになっても、プレイヤーを外さない", async ({ page, context }) => {
  await openArticle(page, context, (thumb) => marked(ID_1, thumb(1)));
  await playButton(page, 1).click();
  await playerOf(page, ID_1);
  await context.setOffline(true);
  await page.waitForTimeout(500);
  await expect(video(page, 1).locator("iframe")).toHaveCount(1);
  await context.setOffline(false);
});

test("X の投稿を読み込む設定（reader.xPosts）を切っても、再生のボタンは出る", async ({
  page,
  context,
}) => {
  await openArticle(page, context, (thumb) => marked(ID_1, thumb(1)), {
    extra: (server) => server.putSetting("desktop", "reader.xPosts", false),
  });
  await playButton(page, 1).click();
  await playerOf(page, ID_1);
});

test("印の値の形が違えば、ふつうのリンクで出す", async ({ page, context }) => {
  await openArticle(
    page,
    context,
    (thumb) =>
      `<p><a href="${watch(ID_1)}" data-embed="speakerdeck:${ID_1}">知らないサービス</a></p>` +
      `<p><a href="${watch(ID_1)}" data-embed="youtube:short">短い ID</a></p>` +
      `<p><a href="${watch(ID_1)}" data-embed="youtube:${ID_1}x"><img src="${thumb(1)}" alt="画像">長い ID</a></p>`,
  );
  await expect(videos(page)).toHaveCount(0);
  const body = page.locator(".article-view .body");
  for (const name of ["知らないサービス", "短い ID", /長い ID/]) {
    await expect(body.getByRole("link", { name })).toHaveAttribute("href", watch(ID_1));
  }
});

test("プレイヤーの中を押したあとも j ／ k ／ Esc が効く", async ({ page, context }) => {
  await openArticle(page, context, (thumb) => `${marked(ID_1, thumb(1))}${filler(3)}`, {
    extra: (server, feedId) =>
      server.deliver(feedId, {
        title: "次の記事",
        summary: "要約",
        content: filler(5),
        publishedAt: 0,
      }),
  });
  await playButton(page, 1).click();
  const player = await playerOf(page, ID_1);
  await page
    .frameLocator(".article-view .youtube iframe")
    .frameLocator("iframe")
    .locator("#inner")
    .click();
  await expect
    .poll(() => player.evaluate(() => (window as unknown as { __clicks: number }).__clicks))
    .toBe(1);
  // フォーカスは本文に戻る
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.className ?? ""))
    .toContain("content");
  await page.keyboard.press("j");
  await expect(page.locator(".article-view h1")).toHaveText("次の記事");
  // 記事を替えたら、プレイヤーも外れる
  await expect(page.locator(".article-view iframe")).toHaveCount(0);
  await page.keyboard.press("k");
  await expect(page.locator(".article-view h1")).toHaveText("動画を引いた記事");
  await page.keyboard.press("Escape");
  await expect(page.locator(".article-view h1")).toHaveCount(0);
});

test("隔離フレームのオリジンが未設定なら、再生のボタンを出さず、サムネイルと Open on YouTube だけ（サムネイルもなければ Open だけ）", async ({
  page,
  context,
}) => {
  // EMBED_ORIGIN のない preview（playwright.config.ts の webServer）
  const { requested } = await openArticle(
    page,
    context,
    (thumb) => `${marked(ID_1, thumb(1))}<p>間</p>${marked(ID_2, null)}`,
    { origin: "http://localhost:4173" },
  );
  await expect(video(page, 1).locator(".frame img")).toBeVisible();
  await expect(openLink(page, 1)).toBeVisible();
  await expect(video(page, 2).locator(".frame")).toHaveCount(0);
  await expect(openLink(page, 2)).toBeVisible();
  await expect(page.getByRole("button", { name: "YouTube の動画を再生する" })).toHaveCount(0);
  expect(requested.youtube).toEqual([]);
});

test("オフラインでサムネイルを読み込めなければ、何も出ない枠を残さず Open on YouTube だけにする", async ({
  page,
  context,
}) => {
  await openArticle(page, context, (thumb) => `${marked(ID_1, thumb(1))}<p>後の段落</p>`, {
    // サムネイルを取れない（画像のキャッシュにない、など）
    extra: (server) => {
      server.imageStatus = 404;
    },
  });
  // つながっている間は、枠に再生のボタンを出す
  await expect(playButton(page, 1)).toBeVisible();
  await context.setOffline(true);
  await expect(video(page, 1).locator(".frame")).toHaveCount(0);
  await expect(openLink(page, 1)).toBeVisible();
  await context.setOffline(false);
  await expect(playButton(page, 1)).toBeVisible();
});

test("段落を分けたものは、閲覧の記録の 1 つのかたまりで、動画は元のリンクの文字で数える", async ({
  page,
  context,
}) => {
  await openArticle(
    page,
    context,
    (thumb) => `<p>前の文 ${marked(ID_1, thumb(1), "作者の書いた文字")} 後の文</p>`,
  );
  const split = page.locator(".article-view .body > .youtube-split");
  await expect(split).toHaveCount(1);
  // 入れ物の印（data-depth-group）がないので、中に降りず 1 つのかたまりになる
  await expect(split).not.toHaveAttribute("data-depth-group");
  await expect(split.locator(".youtube")).toHaveAttribute(
    "data-depth-length",
    String("作者の書いた文字".length),
  );
});

test.describe("YouTube の隔離フレームのページ", () => {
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
      { src: `${EMBED}/youtube${hash}`, sandbox: SANDBOX },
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

  test("挨拶を受けたら、中にプレイヤーを足し、準備ができたと 1 回だけ送る", async ({
    page,
    context,
  }) => {
    const requested = await routeYouTube(context);
    await openFrame(page, `#id=${ID_1}`);
    // 挨拶の前は、YouTube に通信しない
    expect(await players(page)).toBe(0);
    expect(requested.youtube).toEqual([]);
    await hello(page);
    await expect.poll(() => received(page)).toEqual([{ type: "sendo:embed:ready" }]);
    expect(await players(page)).toBe(1);
    // 2 回目の挨拶では、足さず、送らない
    await hello(page);
    await page.waitForTimeout(300);
    expect(await received(page)).toEqual([{ type: "sendo:embed:ready" }]);
    expect(await players(page)).toBe(1);
  });

  for (const hash of ["#id=short", `#id=${ID_1}x`, "#id=abc%20defghij", ""]) {
    test(`ID の形が違えば（${hash || "なし"}）、何も足さず、知らせも送らない`, async ({
      page,
      context,
    }) => {
      const requested = await routeYouTube(context);
      await openFrame(page, hash);
      await hello(page);
      await page.waitForTimeout(500);
      expect(await received(page)).toEqual([]);
      expect(await players(page)).toBe(0);
      expect(requested.youtube).toEqual([]);
    });
  }

  test("親でない窓からの挨拶は受けない", async ({ page, context }) => {
    await routeYouTube(context);
    await openFrame(page, `#id=${ID_1}`);
    // 隔離フレームの中から、自分あてに送る（送り元が親でない）
    await page
      .frameLocator("#test-frame")
      .locator("body")
      .evaluate((_, origin) => window.postMessage({ type: "sendo:embed:hello" }, origin), EMBED);
    await page.waitForTimeout(500);
    expect(await received(page)).toEqual([]);
    expect(await players(page)).toBe(0);
  });
});
