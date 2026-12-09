import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page, type Request } from "@playwright/test";
import { FrontDoor, ServerPool, startServer } from "./container-server";
import { FakeSendo, routeFakeSendo, signIn } from "./fake-sendo";

/**
 * 新しい版への切り替え（docs/decisions/ui.md の 5）を、本番のコンテナのサーバー
 * （dist-server/server.mjs。pnpm build で作る）で確かめる。画面のファイルを替えてサーバーを起動し直すと、
 * 開いている画面の Service Worker も新しい版に替わり、前に出たときに読み込み直す。前に出ている間は、
 * 新しい版に替わったことを知らせる
 *
 * サーバーの起動には数秒かかるので、版ごとのサーバーを裏のポートで起こしてワーカーの中で使い回し、表の
 * ポート（画面が開く PORT）のつなぎ先を替えることで、サーバーを新しい版で起動し直したことにする
 * （e2e/container-server.ts）。版のファイルも、ワーカーの中で版ごとに 1 回だけ作る。どのテストも、使う版の
 * サーバーがなければ自分で起こすので、1 本だけでも、どの順でも流せる
 */

const PORT = 4183;
const READER = `http://localhost:${PORT}/`;
const DIST = fileURLToPath(new URL("../dist", import.meta.url));

/** 画面と Service Worker の両方が見分けられる版を、ビルドし直さずに作る */
async function copyDist(target: string, version: string, brokenPrecache = false): Promise<void> {
  // 作り直すときも、ビルドからやり直す（前に名前を替えたファイルを残さない）
  await rm(target, { recursive: true, force: true });
  await cp(DIST, target, { recursive: true });
  const index = path.join(target, "index.html");
  const html = await readFile(index, "utf8");
  const sw = path.join(target, "sw.js");
  const source = await readFile(sw, "utf8");
  const revision = Buffer.from(version.padEnd(16, "0")).toString("hex").slice(0, 32);
  // コンテナは存在しない静的パスに index.html を返すので、integrity の不一致で取り込みを失敗させる
  const missing =
    ',{"integrity":"sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=","revision":"1","url":"missing.js"}';
  let manifest = source.replace(
    /\{"revision":"[0-9a-f]+","url":"index\.html"\}/,
    `{"revision":"${revision}","url":"index.html"}${brokenPrecache ? missing : ""}`,
  );
  if (manifest === source) throw new Error("sw.js の中に、index.html の revision が見つからない");

  const versionFile = path.join(target, "version.json");
  const built = JSON.parse(await readFile(versionFile, "utf8")) as {
    commit: string;
    builtAt: string;
  };
  const entry = html.match(/src="\/(assets\/[^"]+\.js)"/)?.[1];
  if (entry === undefined) throw new Error("index.html の中に入口の JS が見つからない");
  const script = await readFile(path.join(target, entry), "utf8");
  // a はビルド時の版を使い、b 以降は同じコミットを別の日時にビルドした版を作る
  const builtAt = new Date(
    Date.parse(built.builtAt) + (version.charCodeAt(0) - 97) * 1000,
  ).toISOString();
  const asset = entry.replace(/\.js$/, `-${version}.js`);
  if (
    !script.includes(built.builtAt) ||
    !manifest.includes(entry) ||
    manifest.includes('"version.json"')
  ) {
    throw new Error("版の埋め込みか Service Worker の precache の内容が違う");
  }
  await writeFile(versionFile, JSON.stringify({ ...built, builtAt }));
  await writeFile(path.join(target, asset), script.replaceAll(built.builtAt, builtAt));
  await rm(path.join(target, entry));
  // 開いたときに読み込む画面のファイルも、版ごとに別の名前にする（本番で版が替わると、古い版の
  // ファイルは Service Worker のキャッシュにもサーバーにもなくなる）。ファイルどうしは名前で import
  // するので、どのファイルの中でも、替えた名前を指す
  const assets = path.join(target, "assets");
  const renames = new Map([[path.basename(entry), path.basename(asset)]]);
  const pages = ["Settings", "Manage", "ManageTags", "System"];
  for (const name of await readdir(assets)) {
    if (new RegExp(`^(?:${pages.join("|")})-[\\w-]+\\.js$`).test(name)) {
      renames.set(name, name.replace(/\.js$/, `-${version}.js`));
    }
  }
  // 入口と、開いたときに読み込む画面（チャンクの名前の付け方が変わったら、ここで気づく）
  if (renames.size !== pages.length + 1)
    throw new Error(`名前を替える画面のファイルが見つからない：${[...renames.keys()]}`);
  // 名前を替えたファイルを import するファイル（画面どうしで分け合うチャンクなど）も、名前を替える。
  // 本番のビルドでは、import する先の名前が変われば、そのファイルの名前も変わる。替えないと、
  // Service Worker が同じ名前の古い版のファイルを使い続け、もうない古い版の入口を import する
  const scripts = (await readdir(assets)).filter((name) => name.endsWith(".js"));
  for (let changed = true; changed; ) {
    changed = false;
    for (const name of scripts) {
      // 替えた名前で、もう置いてある入口も飛ばす
      if (renames.has(name) || [...renames.values()].includes(name)) continue;
      const source = await readFile(path.join(assets, name), "utf8");
      if ([...renames.keys()].some((from) => source.includes(from))) {
        renames.set(name, name.replace(/\.js$/, `-${version}.js`));
        changed = true;
      }
    }
  }
  for (const name of await readdir(assets)) {
    if (!name.endsWith(".js")) continue;
    const source = await readFile(path.join(assets, name), "utf8");
    let text = source;
    for (const [from, to] of renames) text = text.replaceAll(from, to);
    const renamed = renames.get(name) ?? name;
    if (text === source && renamed === name) continue;
    await writeFile(path.join(assets, renamed), text);
    if (renamed !== name) await rm(path.join(assets, name));
  }
  for (const [from, to] of renames) manifest = manifest.replaceAll(from, to);
  await writeFile(sw, manifest);
  await writeFile(
    index,
    html
      .replace(entry, asset)
      .replace("</head>", `<meta name="e2e-version" content="${version}"></head>`),
  );
}

function version(page: Page): Promise<string | null> {
  return page.evaluate(
    () => document.querySelector('meta[name="e2e-version"]')?.getAttribute("content") ?? null,
  );
}

/** 画面を前に出したことにする（新しい版を確かめ、替わっていれば読み込み直すきっかけ） */
function changeVisibility(page: Page, visibility: "visible" | "hidden"): Promise<void> {
  return page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visibility);
}

function bringToFront(page: Page): Promise<void> {
  return changeVisibility(page, "visible");
}

function sendToBackground(page: Page): Promise<void> {
  return changeVisibility(page, "hidden");
}

/** 新しい版の知らせ */
function updateNotice(page: Page) {
  return page.getByRole("status").filter({ hasText: "新しい版があります" });
}

/** 配る版。それぞれ、裏のポートのサーバーで配る */
const VERSIONS = {
  a: { port: 4201, make: (target: string) => copyDist(target, "a") },
  b: { port: 4202, make: (target: string) => copyDist(target, "b") },
  c: { port: 4203, make: (target: string) => copyDist(target, "c") },
  // 版 b と同じ版で、precache の取り込みに失敗するもの
  "b-broken": { port: 4204, make: (target: string) => copyDist(target, "b", true) },
  // 版 a から、版の要求（version.json）に答えるファイルを除いたもの
  "a-without-version": {
    port: 4205,
    make: async (target: string) => {
      await copyDist(target, "a");
      await rm(path.join(target, "version.json"));
    },
  },
} satisfies Record<string, { port: number; make: (target: string) => Promise<void> }>;

type Version = keyof typeof VERSIONS;

const front = new FrontDoor(PORT);
const servers = new ServerPool();
/** 版のファイルを作る場所（ワーカーごと） */
let workDirectory: Promise<string> | null = null;

/** 版のサーバーの裏のポート。まだ起こしていなければ、版のファイルを作って起こす */
function ready(version: Version): Promise<number> {
  const { port, make } = VERSIONS[version];
  return servers.ready(version, port, async () => {
    workDirectory ??= mkdtemp(path.join(tmpdir(), "sendo-reader-app-update-"));
    const target = path.join(await workDirectory, version);
    await make(target);
    return startServer(port, { DIST_DIR: target });
  });
}

/** テストで使う版のサーバーを、並べて起こしておく */
async function prepare(...versions: Version[]): Promise<void> {
  await Promise.all(versions.map(ready));
}

/** サーバーを、その版で起動し直したことにする */
async function serveVersion(version: Version): Promise<void> {
  await front.serve(await ready(version));
}

/** サーバーを止めたことにする（表のポートで受けない） */
function stopServing(): Promise<void> {
  return front.stop();
}

const test = base.extend<object, { containers: undefined }>({
  // 版のサーバーとファイルは、ワーカーの終わりに片付ける
  containers: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright の fixture は、引数を分割代入で受ける
    async ({}, use) => {
      await use(undefined);
      await front.stop();
      await servers.close();
      if (workDirectory !== null) {
        await rm(await workDirectory, { recursive: true, force: true });
      }
    },
    { scope: "worker", auto: true },
  ],
});

/**
 * 画面が版を確かめに行く要求（version.json）。いま出ているものと、いまの文書が出して終えた数。
 * 文書は、主のフレームの移動の要求で替わる（replaceState など、同じ文書の中の移動では替わらない）。
 * 時計を差し替えるテストでは performance も偽物になるので、画面の中ではなく、ここで数える
 */
const versionChecks = new WeakMap<Page, { pending: Set<Request>; done: number }>();

function watchVersionChecks(page: Page): void {
  const checks = { pending: new Set<Request>(), done: 0 };
  versionChecks.set(page, checks);
  let document = 0;
  const issuedBy = new WeakMap<Request, number>();
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      document += 1;
      checks.done = 0;
    }
    if (request.url() !== `${READER}version.json`) return;
    checks.pending.add(request);
    issuedBy.set(request, document);
  });
  page.on("requestfinished", (request) => {
    if (checks.pending.delete(request) && issuedBy.get(request) === document) checks.done += 1;
  });
  page.on("requestfailed", (request) => checks.pending.delete(request));
}

/**
 * 画面は、起動したときと、初めて Service Worker が受け持ったときに、サーバーの版を確かめる（app-update.ts）。
 * その確かめが終わるまで待つ。本番では、開いてから新しい版が出るまでにどちらも終わっているので、版を替える
 * 前に待つ（終わる前に替えると、開いたときに新しい版を見つけたことになる）。
 *
 * 受け持ったときに確かめるかは、受け持つのが読み込みの前か後かで変わるので、回数では待たない。いまの文書で
 * 確かめが 1 回以上終わり、出ている要求がない状態が 500ms 続けば、終わったとする。受け持ったときの確かめは、
 * controller が替わるのと同じ流れ（controllerchange）で出るので、Service Worker が受け持つまで待ってから
 * 呼べば、もう出ている（要求の知らせが少し遅れて届いても、500ms の間に届く）
 */
async function settleVersionChecks(page: Page): Promise<void> {
  const checks = versionChecks.get(page);
  if (checks === undefined) throw new Error("watchVersionChecks を開く前に呼んでいない");
  let idleSince: number | null = null;
  await expect
    .poll(
      () => {
        if (checks.done === 0 || checks.pending.size > 0) {
          idleSince = null;
          return false;
        }
        idleSince ??= Date.now();
        return Date.now() - idleSince >= 500;
      },
      { intervals: [100], timeout: 10_000 },
    )
    .toBe(true);
}

/** 版 a の画面を開き、使えるなら Service Worker が受け持つまで待つ */
async function openVersionA(
  page: Page,
  url = READER,
  signedIn = false,
  serviceWorker = true,
): Promise<() => number> {
  await prepare("a", "b");
  await serveVersion("a");
  let loads = 0;
  page.on("load", () => {
    loads += 1;
  });
  watchVersionChecks(page);
  await page.goto(url);
  if (signedIn) {
    await signIn(page);
    // ログインで、ページごと移って戻ってくる。戻った画面が出るまで待つ
    await expect(page.getByRole("link", { name: "Settings" })).toBeVisible();
  }
  if (serviceWorker) {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
      .toBe(true);
  }
  await settleVersionChecks(page);
  return () => loads;
}

/** サーバーを版 b に替え、画面を前に出して、Service Worker が版 b に替わるまで待つ */
async function switchToVersionB(page: Page): Promise<void> {
  await serveVersion("b");
  await page.evaluate(() => {
    Object.assign(window, { controllerChanged: false });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      Object.assign(window, { controllerChanged: true });
    });
  });
  // 前に出すと、新しい版を確かめて取り込み、待機させずに使い始める
  await bringToFront(page);
  await expect
    .poll(
      () =>
        page.evaluate(
          () => (window as unknown as { controllerChanged: boolean }).controllerChanged,
        ),
      { timeout: 15_000 },
    )
    .toBe(true);
}

test.beforeEach(async ({ context }) => {
  await routeFakeSendo(context, new FakeSendo());
});

test.afterEach(async () => {
  await stopServing();
});

test("開いている画面も、新しい版の Service Worker に替わり、前に出たときに読み込み直す", async ({
  page,
}) => {
  const loads = await openVersionA(page);
  // 初めて入れたとき（受け持ち始めたとき）は、読み込み直さず、知らせも出さない
  await page.waitForTimeout(500);
  expect(loads()).toBe(1);
  expect(await version(page)).toBe("a");
  await expect(updateNotice(page)).toHaveCount(0);

  await switchToVersionB(page);
  // 前に出ている間は、読み込み直さずに知らせる。次に前に出たときに読み込み直す
  await expect(updateNotice(page)).toBeVisible();
  await expect(updateNotice(page)).toContainText(
    "新しい版があります。Reload を押すか、ページを読み込み直すと切り替わります。",
  );
  // 広い画面では右下に出す（見出しの操作を覆わない）
  const box = await updateNotice(page).boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null) throw new Error("知らせか画面の大きさが分からない");
  expect(viewport.width - (box.x + box.width)).toBeLessThan(40);
  expect(viewport.height - (box.y + box.height)).toBeLessThan(40);
  expect(box.y).toBeGreaterThan(viewport.height / 2);
  expect(loads()).toBe(1);
  expect(await version(page)).toBe("a");
  await Promise.all([page.waitForEvent("load"), bringToFront(page)]);
  expect(loads()).toBe(2);
  expect(await version(page)).toBe("b");
  await expect(updateNotice(page)).toHaveCount(0);

  // サーバーを止めても、Service Worker が新しい版を返す
  await stopServing();
  await page.reload();
  expect(await version(page)).toBe("b");
});

test("新しい版の知らせの Reload で、その場で新しい版に切り替わる", async ({ page }) => {
  const loads = await openVersionA(page);
  await switchToVersionB(page);
  await Promise.all([
    page.waitForEvent("load"),
    updateNotice(page).getByRole("button", { name: "Reload" }).click(),
  ]);
  expect(loads()).toBe(2);
  expect(await version(page)).toBe("b");
  await expect(updateNotice(page)).toHaveCount(0);
});

test("新しい版の知らせを閉じたら出し直さず、次に画面の表示が替わったときに自動で切り替わる", async ({
  page,
}) => {
  const loads = await openVersionA(page);
  await switchToVersionB(page);
  await updateNotice(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(updateNotice(page)).toHaveCount(0);
  // 前に出したままなら、出し直さず、読み込み直さない
  await page.waitForTimeout(500);
  await expect(updateNotice(page)).toHaveCount(0);
  expect(loads()).toBe(1);
  expect(await version(page)).toBe("a");
  // 画面の表示が替わる（visibilitychange。裏に回る、前に出る）と、自動で読み込み直す
  await Promise.all([page.waitForEvent("load"), bringToFront(page)]);
  expect(await version(page)).toBe("b");
  await expect(updateNotice(page)).toHaveCount(0);
});

test("読み込み直すと消えるものを出している画面では知らせず、ほかの画面に移ったら知らせる", async ({
  page,
}) => {
  const loads = await openVersionA(page, READER, true);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page).toHaveURL(/\/settings$/);
  // ログインで、ページごと移って戻ってきている。ここから数える
  const before = loads();
  await switchToVersionB(page);
  await page.waitForTimeout(500);
  await expect(updateNotice(page)).toHaveCount(0);
  expect(loads()).toBe(before);
  // 一覧に戻ると出る（読み込み直してはいない）
  await page.goBack();
  await expect(page).not.toHaveURL(/\/settings$/);
  await expect(updateNotice(page)).toBeVisible();
  expect(loads()).toBe(before);
  expect(await version(page)).toBe("a");
});

test("Save a URL の窓を開いている間は知らせず、閉じたら知らせる", async ({ page }) => {
  // 窓を開け閉めしても、画面の中で失敗しない（印を付ける effect が走り続けるなど）
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const loads = await openVersionA(page, `${READER}starred`, true);
  const before = loads();
  await page.getByRole("button", { name: "Save a URL" }).click();
  const dialog = page.getByRole("dialog", { name: "Save a URL" });
  await dialog.getByLabel("Page URL").fill("https://example.com/typing");
  await switchToVersionB(page);
  await page.waitForTimeout(500);
  await expect(updateNotice(page)).toHaveCount(0);
  // 入力中の窓は、読み込み直して消さない
  await expect(dialog.getByLabel("Page URL")).toHaveValue("https://example.com/typing");
  expect(loads()).toBe(before);
  // 閉じたら、同じ画面のまま出る（読み込み直してはいない）
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(updateNotice(page)).toBeVisible();
  expect(loads()).toBe(before);
  expect(await version(page)).toBe("a");
  // 知らせを出している間も、見出しの Save a URL を押せる。開いている間は消え、閉じるとまた出る
  await page.getByRole("button", { name: "Save a URL" }).click();
  await expect(dialog).toBeVisible();
  await expect(updateNotice(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(updateNotice(page)).toBeVisible();
  expect(errors.filter((message) => /effect_update_depth_exceeded|svelte/i.test(message))).toEqual(
    [],
  );
});

test("記事の画面のタグの窓を開いている間は知らせず、閉じたら知らせる", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  const article = server.deliver(feed.id, { title: "GPU の新製品", publishedAt: Date.now() });
  const tag = server.addTag("AI");
  server.setArticleTag(article.id, tag.id, { kind: "auto", on: true });
  await routeFakeSendo(context, server);
  const loads = await openVersionA(page, READER, true);
  const before = loads();
  await page.locator(".article-list .row .item").first().click();
  await page.locator(".article-view").getByRole("button", { name: "Edit tags" }).click();
  const dialog = page.getByRole("dialog", { name: "Tags" });
  await expect(dialog).toBeVisible();
  await switchToVersionB(page);
  await page.waitForTimeout(500);
  await expect(updateNotice(page)).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(loads()).toBe(before);
  // 閉じたら、同じ画面のまま出る（読み込み直してはいない）
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(updateNotice(page)).toBeVisible();
  expect(loads()).toBe(before);
});

test("Dashboard の Issues の、購読をやめる確かめの窓を開いている間は知らせず、閉じたら知らせる", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.userHealth = [
    {
      metric: "subscription-quiet",
      state: "warning",
      value: 120 * 1440,
      unit: "minutes",
      judgedAt: new Date().toISOString(),
      description: null,
      targets: [
        {
          target: feed.id,
          state: "warning",
          value: 120 * 1440,
          unit: "minutes",
          description: null,
        },
      ],
    },
  ];
  await routeFakeSendo(context, server);
  const loads = await openVersionA(page, `${READER}dashboard?tab=issues`, true);
  const before = loads();
  await page.getByRole("button", { name: "Unsubscribe: Blog" }).click();
  const dialog = page.getByRole("dialog", { name: "Blog" });
  await expect(dialog).toBeVisible();
  await switchToVersionB(page);
  await page.waitForTimeout(500);
  await expect(updateNotice(page)).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(loads()).toBe(before);
  // 閉じたら、同じ画面のまま出る（読み込み直してはいない）
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(updateNotice(page)).toBeVisible();
  expect(loads()).toBe(before);
});

test("新しい版に替わったあとの古い版のタブで、まだ開いていない画面は読めず、その文と Reload を出す", async ({
  page,
}) => {
  const loads = await openVersionA(page, READER, true);
  const before = loads();
  await switchToVersionB(page);
  await expect(updateNotice(page)).toBeVisible();
  // 古い版のまま設定を開く。古い版のファイルは、もうどこにもない
  await page.getByRole("link", { name: "Settings" }).click();
  const failed = page.getByRole("alert").filter({ hasText: "この画面を読み込めませんでした" });
  await expect(failed).toBeVisible();
  // 表示の Reload と 2 か所に出さないよう、新しい版の知らせは出さない。裏に回っても読み込み直さない
  await expect(updateNotice(page)).toHaveCount(0);
  await changeVisibility(page, "hidden");
  await changeVisibility(page, "visible");
  await page.waitForTimeout(500);
  expect(loads()).toBe(before);
  expect(await version(page)).toBe("a");
  // Reload で新しい版の設定が開く
  await Promise.all([
    page.waitForEvent("load"),
    failed.getByRole("button", { name: "Reload" }).click(),
  ]);
  expect(await version(page)).toBe("b");
  await expect(page.getByRole("tab", { name: "Connections", exact: true })).toBeVisible();
});

test("古い版のタブで画面を読めなかった表示の間は、知らせず読み込み直さず、ほかの画面に移ると知らせる", async ({
  page,
}) => {
  const loads = await openVersionA(page, READER, true);
  const before = loads();
  await switchToVersionB(page);
  await expect(updateNotice(page)).toBeVisible();
  // Manage semantic tags は、パスでは読み込み直しを止めない画面。読めなかった表示の印で止める
  await page.getByRole("link", { name: "Manage semantic tags" }).click();
  const failed = page.getByRole("alert").filter({ hasText: "この画面を読み込めませんでした" });
  await expect(failed).toBeVisible();
  await expect(updateNotice(page)).toHaveCount(0);
  await changeVisibility(page, "hidden");
  await changeVisibility(page, "visible");
  await page.waitForTimeout(500);
  expect(loads()).toBe(before);
  expect(await version(page)).toBe("a");
  // ほかの画面に移ると、印が外れて知らせる（その場では読み込み直さない）
  await page.getByRole("link", { name: "All", exact: true }).click();
  await expect(failed).toHaveCount(0);
  await expect(updateNotice(page)).toBeVisible();
  expect(loads()).toBe(before);
  // 裏に回ると、自動で新しい版に切り替わる
  await Promise.all([page.waitForEvent("load"), bringToFront(page)]);
  expect(await version(page)).toBe("b");
});

test("Manage semantic tags で押した操作を送り終えるまでは、ほかの画面に移っても知らせず、送り終えたら知らせる", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  server.tagCandidates = [{ key: "rust", label: "Rust", count: 3 }];
  await routeFakeSendo(context, server);
  let release = () => {};
  await context.route("**/api/v1/tags", async (route) => {
    if (route.request().method() === "POST") {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    await route.fallback();
  });
  const loads = await openVersionA(page, READER, true);
  await page.getByRole("link", { name: "Manage semantic tags" }).click();
  const main = page.locator("main.manage-tags");
  await main.getByRole("button", { name: "Add as tag: Rust" }).click();
  await expect(main.locator(".notice")).toHaveText("送っています（残り 1）");
  // 並びは画面ではなくタブのメモリーにあるので、ほかの画面に移っても印は外れない
  await page.getByRole("link", { name: "All", exact: true }).click();
  await expect(main).toHaveCount(0);
  const before = loads();
  await switchToVersionB(page);
  await page.waitForTimeout(500);
  await expect(updateNotice(page)).toHaveCount(0);
  expect(loads()).toBe(before);
  // 送り終えたら、同じ画面のまま知らせる（読み込み直してはいない）
  release();
  await expect.poll(() => [...server.tags.values()].map((tag) => tag.name)).toEqual(["Rust"]);
  await expect(updateNotice(page)).toBeVisible();
  expect(loads()).toBe(before);
});

test.describe("狭い画面", () => {
  test.use({ viewport: { width: 390, height: 780 } });

  test("知らせは下のバーの上に出し、下のバーとメニューの操作を覆わない", async ({ page }) => {
    const loads = await openVersionA(page, READER, false);
    await signIn(page);
    const tabs = page.getByRole("navigation", { name: "Main" });
    await expect(tabs).toBeVisible();
    // ログインで読み込み直した画面も、起動したときに版を確かめる
    await settleVersionChecks(page);
    const before = loads();
    await switchToVersionB(page);
    await expect(updateNotice(page)).toBeVisible();
    expect(loads()).toBe(before);

    // 下のバーのすぐ上にあり、重ならない
    const notice = await updateNotice(page).boundingBox();
    const bar = await tabs.boundingBox();
    if (notice === null || bar === null) throw new Error("知らせか下のバーの位置が分からない");
    const gap = bar.y - (notice.y + notice.height);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(24);

    // 下のバーのタブを押せる
    await tabs.getByRole("link", { name: "Saved" }).click();
    await expect(page).toHaveURL(/\/starred$/);

    // メニューを開くと、メニューの下のほうの操作を押せる（知らせより手前）
    await tabs.getByRole("button", { name: "Menu" }).click();
    await expect(page.getByRole("link", { name: "Settings" })).toBeVisible();
    const center = { x: notice.x + notice.width / 2, y: notice.y + notice.height / 2 };
    const covered = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest(".update-ready") === null,
      center,
    );
    expect(covered).toBe(true);
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    expect(loads()).toBe(before);
  });
});

test.describe("Service Worker を使わない画面", () => {
  test.use({ serviceWorkers: "block" });

  async function detectVersionB(page: Page): Promise<void> {
    await serveVersion("b");
    await bringToFront(page);
    await expect(updateNotice(page).getByRole("button", { name: "Reload" })).toBeVisible();
    expect(await version(page)).toBe("a");
  }

  test("新版の知らせが出て、Reload でその場で切り替わる", async ({ page }) => {
    const loads = await openVersionA(page, READER, false, false);
    await detectVersionB(page);
    expect(loads()).toBe(1);
    await Promise.all([
      page.waitForEvent("load"),
      updateNotice(page).getByRole("button", { name: "Reload" }).click(),
    ]);
    expect(await version(page)).toBe("b");
    await expect(updateNotice(page)).toHaveCount(0);
  });

  test("裏に回ったら新版を取り直して自動で切り替わる", async ({ page }) => {
    await openVersionA(page, READER, false, false);
    await detectVersionB(page);
    await Promise.all([page.waitForEvent("load"), sendToBackground(page)]);
    expect(await version(page)).toBe("b");
  });

  test("閉じたあとにさらに新版が出たら知らせ直す", async ({ page }) => {
    await prepare("a", "b", "c");
    const loads = await openVersionA(page, READER, false, false);
    await detectVersionB(page);
    await updateNotice(page).getByRole("button", { name: "Dismiss" }).click();
    await expect(updateNotice(page)).toHaveCount(0);

    await serveVersion("c");
    await bringToFront(page);
    await expect(updateNotice(page).getByRole("button", { name: "Reload" })).toBeVisible();
    expect(loads()).toBe(1);
    expect(await version(page)).toBe("a");
  });

  test("オフラインでは再読み込みせず、オンラインに戻ってから切り替わる", async ({
    page,
    context,
  }) => {
    const loads = await openVersionA(page, READER, false, false);
    await detectVersionB(page);
    await context.setOffline(true);
    const failed = page.waitForEvent("requestfailed", {
      predicate: (request) => request.url() === `${READER}version.json`,
    });
    await sendToBackground(page);
    await failed;
    expect(loads()).toBe(1);
    expect(await version(page)).toBe("a");

    await context.setOffline(false);
    await Promise.all([page.waitForEvent("load"), sendToBackground(page)]);
    expect(await version(page)).toBe("b");
  });

  for (const status of [404, 200]) {
    test(`版の要求に ${status === 404 ? "404" : "index.html"} が返れば知らせない`, async ({
      page,
    }) => {
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      if (status === 200) {
        await serveVersion("a-without-version");
      } else {
        await page.route("**/version.json", (route) => route.fulfill({ status }));
        await serveVersion("a");
      }
      const response = page.waitForResponse(`${READER}version.json`);
      await page.goto(READER);
      const received = await response;
      expect(received.status()).toBe(status);
      await expect(page.getByText("Sendo", { exact: true })).toBeVisible();
      await expect(updateNotice(page)).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
});

test("precache の取り込みに失敗した版では Reload を出さず、同じ版なら Dismiss 後も出し直さない", async ({
  page,
}) => {
  await prepare("a", "b", "b-broken");
  const loads = await openVersionA(page);
  await serveVersion("b-broken");
  await bringToFront(page);
  const notice = updateNotice(page);
  await expect(notice).toContainText("新しい版がありますが、切り替えられませんでした。");
  await expect(notice.getByRole("button", { name: "Reload" })).toHaveCount(0);
  const box = await notice.boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null) throw new Error("知らせか画面の大きさが分からない");
  expect(viewport.width - (box.x + box.width)).toBeLessThan(40);
  expect(viewport.height - (box.y + box.height)).toBeLessThan(40);
  await sendToBackground(page);
  expect(loads()).toBe(1);
  expect(await version(page)).toBe("a");
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) throw new Error("登録した worker が見つからない");
    const failed = new Promise<void>((resolve) => {
      registration.addEventListener(
        "updatefound",
        () => {
          const worker = registration.installing;
          const check = () => {
            if (worker?.state === "redundant") resolve();
          };
          worker?.addEventListener("statechange", check);
          check();
        },
        { once: true },
      );
    });
    Object.assign(window, { failed });
  });
  await bringToFront(page);
  await page.evaluate(() => (window as unknown as { failed: Promise<void> }).failed);
  await expect(notice).toHaveCount(0);
  expect(loads()).toBe(1);

  // 同じ版の取り込みが次に成功したら、Reload の知らせに替わる
  await switchToVersionB(page);
  await expect(notice.getByRole("button", { name: "Reload" })).toBeVisible();
  expect(loads()).toBe(1);
});

test("取り込めた新版の知らせは、定期確認が来ても失敗の知らせに変わらない", async ({ page }) => {
  await page.clock.install();
  const loads = await openVersionA(page);
  await switchToVersionB(page);
  const notice = updateNotice(page);
  await expect(notice.getByRole("button", { name: "Reload" })).toBeVisible();
  const checked = page.waitForResponse(`${READER}version.json`);
  await page.clock.fastForward(60 * 60 * 1000);
  await (await checked).finished();
  await expect(notice.getByRole("button", { name: "Reload" })).toBeVisible();
  expect(loads()).toBe(1);
});

test("強制再読み込みで新版が出ていれば、あとから新版の worker が入っても知らせない", async ({
  page,
  context,
}) => {
  const loads = await openVersionA(page);
  await serveVersion("b");
  const session = await context.newCDPSession(page);
  await Promise.all([
    page.waitForEvent("load"),
    session.send("Page.reload", { ignoreCache: true }),
  ]);
  expect(await version(page)).toBe("b");
  await bringToFront(page);
  // 通常の確認で画面 b の入口が precache に入るまで待つ
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
        return (
          entry !== null && (await caches.match(entry.src, { ignoreSearch: true })) !== undefined
        );
      }),
    )
    .toBe(true);
  await bringToFront(page);
  await expect(updateNotice(page)).toHaveCount(0);
  expect(loads()).toBe(2);
});
