import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page } from "@playwright/test";
import {
  speakerdeckEmbedPageHeaders,
  xEmbedPageHeaders,
  youtubeEmbedPageHeaders,
} from "../security-headers";
import {
  FrontDoor,
  type Running,
  SERVER,
  ServerPool,
  spawnServer,
  startServer,
  stopServer,
} from "./container-server";
import { FakeSendo, routeFakeSendo } from "./fake-sendo";

/**
 * 記事の中の埋め込みの隔離フレームのオリジン（docs/decisions/embeds.md の 3）を、本番のコンテナのサーバー
 * （dist-server/server.mjs。pnpm build で作る）で確かめる。設定を変えて起動し直すと、すでに
 * Service Worker が受け持っている画面にも、新しい版への切り替え（docs/decisions/ui.md の 5）で、
 * CSP の frame-src と <meta> が届く。前の名前の X_EMBED_ORIGIN は、値があっても読まない。
 *
 * 隔離フレームのオリジン（https://embed.test）への通信は、外へ出さずに context.route で返す
 *
 * サーバーは起動するときに画面のファイルをすべて圧縮するので、起動に数秒かかる。画面を開くテストは、設定
 * ごとのサーバーを裏のポートで起こしてワーカーの中で使い回し、表のポート（画面が開く PORT）のつなぎ先を
 * 替えることで、設定を変えて起動し直したことにする（e2e/container-server.ts）。画面を開かず、HTTP の応答
 * （index.html、sw.js、隔離フレームのページ）だけを見るテストは、index.html と sw.js だけを置いた画面の
 * ビルド（smallDist）で、テストの中でそのつど起こす
 */

const PORT = 4181;
const READER = `http://localhost:${PORT}/`;
const EMBED = "https://embed.test";
const DIST = fileURLToPath(new URL("../dist", import.meta.url));

/** 画面を開くテストで使い回す、設定ごとのサーバー（画面のビルドはそのまま） */
const SETTINGS = {
  none: { port: 4211, env: {} },
  embed: { port: 4212, env: { EMBED_ORIGIN: EMBED } },
  legacy: { port: 4213, env: { X_EMBED_ORIGIN: EMBED } },
} satisfies Record<string, { port: number; env: Record<string, string> }>;

const front = new FrontDoor(PORT);
const servers = new ServerPool();
/** テストの中で起こすサーバーや写したファイルを置く場所（ワーカーごと） */
let workDirectory: Promise<string> | null = null;
let small: Promise<string> | null = null;

function work(): Promise<string> {
  workDirectory ??= mkdtemp(path.join(tmpdir(), "sendo-reader-embed-origin-"));
  return workDirectory;
}

/** 設定のサーバーの裏のポート。まだ起こしていなければ起こす */
function ready(setting: keyof typeof SETTINGS): Promise<number> {
  const { port, env } = SETTINGS[setting];
  return servers.ready(setting, port, () => startServer(port, { DIST_DIR: DIST, ...env }));
}

/**
 * index.html と sw.js だけを置いた画面のビルド。設定で書き換わるのはこの 2 つだけ（server/assets.ts の
 * withEmbedOrigin）なので、HTTP の応答だけを見るテストは、これで起こしても確かめる中身は同じ
 */
function smallDist(): Promise<string> {
  small ??= (async () => {
    const target = await mkdtemp(path.join(await work(), "dist-"));
    for (const file of ["index.html", "sw.js"]) {
      await copyFile(path.join(DIST, file), path.join(target, file));
    }
    return target;
  })();
  return small;
}

const test = base.extend<object, { containers: undefined }>({
  // 設定ごとのサーバーと、写したファイルは、ワーカーの終わりに片付ける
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

/** 隔離フレームのオリジンへの要求の数（CSP に止められると、要求そのものが出ない） */
let embedRequests = 0;

/**
 * 隔離フレームのオリジンの iframe を足し、CSP に止められずに中身が読み込まれたかを返す。
 * 止められたときは、要求が出ず、frame-src の違反が起きる
 */
async function framed(page: Page): Promise<boolean> {
  const before = embedRequests;
  const violated = await page.evaluate(
    (src) =>
      new Promise<boolean>((resolve) => {
        document.addEventListener("securitypolicyviolation", (event) => {
          if (event.blockedURI.startsWith(src)) resolve(true);
        });
        const frame = document.createElement("iframe");
        frame.addEventListener("load", () => setTimeout(() => resolve(false), 300));
        frame.src = `${src}/`;
        document.body.append(frame);
      }),
    EMBED,
  );
  return !violated && embedRequests > before;
}

function metaOrigin(page: Page): Promise<string | null> {
  return page.evaluate(
    () =>
      document.querySelector('meta[name="sendo-embed-origin"]')?.getAttribute("content") ?? null,
  );
}

/** 画面を前に出したことにする（新しい版を確かめ、替わっていれば読み込み直すきっかけ） */
function bringToFront(page: Page): Promise<void> {
  return page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** reader を開き、Service Worker が受け持つまで待つ */
async function openControlled(page: Page): Promise<void> {
  await page.goto(READER);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
}

/**
 * 前に出して新しい版を確かめさせ、新しい Service Worker に替わるのを待ってから、もう一度前に出して
 * 読み込み直させる（docs/decisions/ui.md の 5）
 */
async function switchToNewVersion(page: Page): Promise<void> {
  await page.evaluate(() => {
    Object.assign(window, { controllerChanged: false });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      Object.assign(window, { controllerChanged: true });
    });
  });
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
  await Promise.all([page.waitForEvent("load"), bringToFront(page)]);
}

let running: Running | null = null;

test.beforeEach(async ({ context }) => {
  embedRequests = 0;
  await routeFakeSendo(context, new FakeSendo());
  // 隔離フレームのオリジンの中身（このサブ Issue では、まだページを配らない）
  await context.route(`${EMBED}/**`, (route) => {
    embedRequests += 1;
    return route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>embed</title><p>embed</p>",
    });
  });
});

test.afterEach(async () => {
  await front.stop();
  if (running) await stopServer(running);
  running = null;
});

test(`設定なしから EMBED_ORIGIN ありに替えると、Service Worker が受け持つ画面にも frame-src と <meta> が届く`, async ({
  page,
}) => {
  const [none, embed] = await Promise.all([ready("none"), ready("embed")]);
  await front.serve(none);
  await openControlled(page);
  expect(await metaOrigin(page)).toBeNull();
  expect(await framed(page)).toBe(false);

  // 同じ dist で、設定ありのサーバーに替える
  await front.serve(embed);
  await switchToNewVersion(page);
  expect(await metaOrigin(page)).toBe(EMBED);
  expect(await framed(page)).toBe(true);

  // サーバーを止めて読み込み直すと、Service Worker が、取り直した index.html を返す。
  // その応答の CSP（取り直したときのヘッダー）が効いている
  await front.stop();
  await page.reload();
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  expect(await metaOrigin(page)).toBe(EMBED);
  expect(await framed(page)).toBe(true);
});

test("設定ありから設定なしに替えると、同じ時点で frame-src と <meta> が消える", async ({
  page,
}) => {
  const [none, embed] = await Promise.all([ready("none"), ready("embed")]);
  await front.serve(embed);
  await openControlled(page);
  expect(await metaOrigin(page)).toBe(EMBED);
  expect(await framed(page)).toBe(true);

  await front.serve(none);
  await switchToNewVersion(page);
  expect(await metaOrigin(page)).toBeNull();
  expect(await framed(page)).toBe(false);

  await front.stop();
  await page.reload();
  expect(await metaOrigin(page)).toBeNull();
  expect(await framed(page)).toBe(false);
});

/** コンテナのサーバーに、Host を決めて送る */
function send(host: string, path: string): Promise<{ status: number; csp: string; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`http://127.0.0.1:${PORT}${path}`, {
      setHost: false,
      headers: { host },
    });
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          csp: String(response.headers["content-security-policy"] ?? ""),
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

test("コンテナは、バンドルに取り込んだ隔離フレームのページを、隔離フレームのホスト名でだけ返す", async () => {
  // バンドルだけを別の場所に写して動かす（隣に x-embed/ がなくても返すこと＝バンドルから返していること）
  const directory = await mkdtemp(path.join(await work(), "server-"));
  await copyFile(SERVER, path.join(directory, "server.mjs"));
  running = await startServer(
    PORT,
    { DIST_DIR: await smallDist(), EMBED_ORIGIN: EMBED },
    path.join(directory, "server.mjs"),
  );
  const html = readFileSync(
    fileURLToPath(new URL("../x-embed/index.html", import.meta.url)),
    "utf8",
  );
  const script = readFileSync(
    fileURLToPath(new URL("../x-embed/embed.js", import.meta.url)),
    "utf8",
  );
  for (const path of ["/", "/?from=reader"]) {
    const page = await send("embed.test", path);
    expect(page.status, path).toBe(200);
    expect(page.body, path).toBe(html);
    expect(page.csp).toBe(xEmbedPageHeaders()["Content-Security-Policy"]);
  }
  const embed = await send("embed.test", "/embed.js?v=1");
  expect(embed.status).toBe(200);
  expect(embed.body).toBe(script);
  const youtubeHtml = readFileSync(
    fileURLToPath(new URL("../x-embed/youtube.html", import.meta.url)),
    "utf8",
  );
  const youtubeScript = readFileSync(
    fileURLToPath(new URL("../x-embed/youtube.js", import.meta.url)),
    "utf8",
  );
  const youtube = await send("embed.test", "/youtube");
  expect(youtube.status).toBe(200);
  expect(youtube.body).toBe(youtubeHtml);
  expect(youtube.csp).toBe(youtubeEmbedPageHeaders()["Content-Security-Policy"]);
  const youtubeJs = await send("embed.test", "/youtube.js");
  expect(youtubeJs.body).toBe(youtubeScript);
  expect(youtubeJs.csp).toBe(youtubeEmbedPageHeaders()["Content-Security-Policy"]);
  const speakerdeckHtml = readFileSync(
    fileURLToPath(new URL("../x-embed/speakerdeck.html", import.meta.url)),
    "utf8",
  );
  const speakerdeckScript = readFileSync(
    fileURLToPath(new URL("../x-embed/speakerdeck.js", import.meta.url)),
    "utf8",
  );
  const speakerdeck = await send("embed.test", "/speakerdeck");
  expect(speakerdeck.status).toBe(200);
  expect(speakerdeck.body).toBe(speakerdeckHtml);
  expect(speakerdeck.csp).toBe(speakerdeckEmbedPageHeaders()["Content-Security-Policy"]);
  const speakerdeckJs = await send("embed.test", "/speakerdeck.js");
  expect(speakerdeckJs.body).toBe(speakerdeckScript);
  expect(speakerdeckJs.csp).toBe(speakerdeckEmbedPageHeaders()["Content-Security-Policy"]);
  // reader のホスト名では返さない
  expect((await send(`localhost:${PORT}`, "/embed.js")).body).not.toBe(script);
  expect((await send(`localhost:${PORT}`, "/youtube")).body).not.toBe(youtubeHtml);
  expect((await send(`localhost:${PORT}`, "/speakerdeck")).body).not.toBe(speakerdeckHtml);
  await stopServer(running);
  running = null;
});

/** 起動に失敗して終わるのを待ち、終わったときの出力を返す */
async function failedToStart(env: Record<string, string>): Promise<string> {
  const server = spawnServer(PORT, { DIST_DIR: DIST, ...env });
  const code = await new Promise<number | null>((resolve) => server.process.once("exit", resolve));
  expect(code, JSON.stringify(env)).toBe(1);
  expect(server.output()).not.toContain("sendo-reader is listening");
  return server.output();
}

test("コンテナは、形の合わない EMBED_ORIGIN では、理由を出して起動しない", async () => {
  for (const value of ["http://localhost:5174", "https://embed.test/x", "https://*.test"]) {
    expect(await failedToStart({ EMBED_ORIGIN: value })).toContain(
      "EMBED_ORIGIN must be an https origin",
    );
  }
});

test("コンテナは、前の名前の X_EMBED_ORIGIN だけなら、未設定と同じに動く（形の合わない値でも起動する）", async ({
  page,
}) => {
  // 画面を開くサーバーは、HTTP の応答を見ている間に起こしておく
  const legacy = ready("legacy");
  legacy.catch(() => {});
  const built = readFileSync(path.join(DIST, "sw.js"), "utf8");
  for (const value of [EMBED, "http://localhost:5174"]) {
    running = await startServer(PORT, { DIST_DIR: await smallDist(), X_EMBED_ORIGIN: value });
    const reader = await send(`localhost:${PORT}`, "/");
    expect(reader.csp, value).not.toContain("frame-src");
    expect(reader.body, value).not.toContain("sendo-embed-origin");
    expect((await send(`localhost:${PORT}`, "/sw.js")).body, value).toBe(built);
    // 隔離フレームのホスト名でも、隔離フレームのページは返さない
    expect((await send("embed.test", "/embed.js")).body, value).not.toContain("createTweet");
    await stopServer(running);
    running = null;
  }

  await front.serve(await legacy);
  await openControlled(page);
  expect(await metaOrigin(page)).toBeNull();
  expect(await framed(page)).toBe(false);
});

test("コンテナは、EMBED_ORIGIN と X_EMBED_ORIGIN の両方があれば、値が違っても起動し、EMBED_ORIGIN を使う", async () => {
  running = await startServer(PORT, {
    DIST_DIR: await smallDist(),
    EMBED_ORIGIN: EMBED,
    X_EMBED_ORIGIN: "https://other.test",
  });
  const reader = await send(`localhost:${PORT}`, "/");
  expect(reader.csp).toContain(`; frame-src ${EMBED}`);
  expect(reader.csp).not.toContain("other.test");
  expect(reader.body).toContain(`<meta name="sendo-embed-origin" content="${EMBED}">`);
});
