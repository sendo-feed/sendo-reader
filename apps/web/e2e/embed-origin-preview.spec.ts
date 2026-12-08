import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  speakerdeckEmbedPageHeaders,
  xEmbedPageHeaders,
  youtubeEmbedPageHeaders,
} from "../security-headers";
import { type RunningPreview, startPreview } from "./x-embed-preview";

/**
 * 手元の Vite の preview も、コンテナと同じ設定（EMBED_ORIGIN）を、同じ処理（値の確かめ、Host での
 * 振り分け、index.html と sw.js の書き換え）に通す（docs/decisions/embeds.md の 3）。開発用の
 * http://127.0.0.1 を、reader（localhost）と違うホスト名として使う。sendo の代わりに、受けた要求を
 * 数える偽のサーバーに中継させる
 */

const PORT = 4186;
const EMBED = `http://127.0.0.1:${PORT}`;
// ビルドした sw.js は、使うときに読む（読み込んだときに読むと、ビルドの前の --list が落ちる。
// CI の e2e は、組の一覧を --list から作る。scripts/e2e-test-list.mjs）
const builtSw = () =>
  readFileSync(fileURLToPath(new URL("../dist/sw.js", import.meta.url)), "utf8");

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

/** preview に、Host を決めて送る */
function send(host: string, path: string, method = "GET"): Promise<Answer> {
  return new Promise((resolve, reject) => {
    // preview は 127.0.0.1 で待ち受ける（vite.config.ts）。Host は、引数で決める
    const request = httpRequest(`http://127.0.0.1:${PORT}${path}`, {
      method,
      setHost: false,
      headers: { host },
    });
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

/** WebSocket の Upgrade を送り、返った状態を読む */
function upgrade(host: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // preview は 127.0.0.1 で待ち受ける（vite.config.ts）。Host は、引数で決める
    const request = httpRequest(`http://127.0.0.1:${PORT}${path}`, {
      setHost: false,
      headers: {
        host,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });
}

test("preview も、EMBED_ORIGIN を、コンテナと同じ処理に通す", async () => {
  // 偽の sendo。受けた要求（Upgrade を含む）を数える
  const received: string[] = [];
  const sendo = createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"from":"sendo"}');
  });
  sendo.on("upgrade", (req, socket) => {
    received.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => sendo.listen(0, "127.0.0.1", resolve));
  const sendoPort = (sendo.address() as AddressInfo).port;

  let preview: RunningPreview | null = null;
  try {
    preview = await startPreview(PORT, {
      EMBED_ORIGIN: EMBED,
      SENDO_DEV_URL: `http://127.0.0.1:${sendoPort}`,
    });

    // reader のホスト名：CSP に frame-src、index.html に <meta>、sw.js の revision が替わる
    const page = await send(`localhost:${PORT}`, "/");
    expect(page.headers["content-security-policy"]).toContain(`; frame-src ${EMBED}`);
    expect(page.body).toContain(`<meta name="sendo-embed-origin" content="${EMBED}">`);
    expect((await send(`localhost:${PORT}`, "/feeds/abc")).body).toBe(page.body);
    const sw = (await send(`localhost:${PORT}`, "/sw.js")).body;
    const revision = (source: string) =>
      /\{"revision":"([0-9a-f]+)","url":"index\.html"\}/.exec(source)?.[1];
    expect(revision(sw)).toMatch(/^[0-9a-f]{32}$/);
    expect(revision(sw)).not.toBe(revision(builtSw()));
    // sendo のパスは、今までどおり中継する
    expect((await send(`localhost:${PORT}`, "/api/v1/me")).body).toBe('{"from":"sendo"}');
    expect(received).toEqual(["GET /api/v1/me"]);

    // 隔離フレームのホスト名：sendo に中継せず、reader の画面も返さない
    received.length = 0;
    // 返すのは、隔離フレームのページ（/ と /embed.js）だけ
    const framePage = await send(`127.0.0.1:${PORT}`, "/");
    expect(framePage.status).toBe(200);
    expect(framePage.body).toContain('<script src="/embed.js" defer></script>');
    expect(framePage.headers["content-security-policy"]).toBe(
      xEmbedPageHeaders()["Content-Security-Policy"],
    );
    expect((await send(`127.0.0.1:${PORT}`, "/embed.js")).status).toBe(200);
    // YouTube のページは、YouTube のページのヘッダーで返す
    const youtubePage = await send(`127.0.0.1:${PORT}`, "/youtube");
    expect(youtubePage.status).toBe(200);
    expect(youtubePage.body).toContain('<script src="/youtube.js" defer></script>');
    for (const answer of [youtubePage, await send(`127.0.0.1:${PORT}`, "/youtube.js")]) {
      expect(answer.status).toBe(200);
      expect(answer.headers["content-security-policy"]).toBe(
        youtubeEmbedPageHeaders()["Content-Security-Policy"],
      );
      expect(answer.headers["referrer-policy"]).toBe("strict-origin");
    }
    // Speaker Deck のページは、Speaker Deck のページのヘッダーで返す
    const speakerdeckPage = await send(`127.0.0.1:${PORT}`, "/speakerdeck");
    expect(speakerdeckPage.status).toBe(200);
    expect(speakerdeckPage.body).toContain('<script src="/speakerdeck.js" defer></script>');
    for (const answer of [speakerdeckPage, await send(`127.0.0.1:${PORT}`, "/speakerdeck.js")]) {
      expect(answer.status).toBe(200);
      expect(answer.headers["content-security-policy"]).toBe(
        speakerdeckEmbedPageHeaders()["Content-Security-Policy"],
      );
      expect(answer.headers["referrer-policy"]).toBe("no-referrer");
    }
    for (const path of ["/index.html", "/api/v1/me", "/settings", "/sw.js"]) {
      const answer = await send(`127.0.0.1:${PORT}`, path);
      expect(answer.status, path).toBe(404);
      expect(answer.body, path).not.toContain("<title>Sendo</title>");
    }
    expect((await send(`127.0.0.1:${PORT}`, "/api/v1/auth/logout", "POST")).status).toBe(405);
    expect(await upgrade(`127.0.0.1:${PORT}`, "/api/v1/sync/updates")).toBe(404);
    expect(received).toEqual([]);
  } finally {
    await preview?.stop();
    await new Promise<void>((resolve) => sendo.close(() => resolve()));
  }
});

test("preview も、前の名前の X_EMBED_ORIGIN だけなら、未設定と同じに動く", async () => {
  const preview = await startPreview(PORT, { X_EMBED_ORIGIN: EMBED });
  try {
    const page = await send(`localhost:${PORT}`, "/");
    expect(page.headers["content-security-policy"]).not.toContain("frame-src");
    expect(page.body).not.toContain("sendo-embed-origin");
    expect((await send(`localhost:${PORT}`, "/sw.js")).body).toBe(builtSw());
  } finally {
    await preview.stop();
  }
});
