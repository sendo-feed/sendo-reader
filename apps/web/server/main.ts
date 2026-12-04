/**
 * コンテナ版の reader のサーバーの入口（docs/decisions/container.md）。設定を読んで組み立てるだけにし、
 * 処理の中身は app.ts に置く。HTTP だけを受け、TLS は手前のリバースプロキシで終える。
 *
 * 画面を配る唯一の形（Cloudflare では動かさない）。Node で動き、apps/web の中ではここ（server/）だけ node:* を
 * 使ってよい。assets.ts が画面のビルドを起動するときにメモリーに読み、static.ts が決まった応答（ヘッダー、ETag、
 * 圧縮、SPA）で返し、proxy.ts が sendo のパスを書き換えずに中継する（WebSocket の Upgrade は websocket.ts）。
 * 依存ごと esbuild で 1 つのファイルにまとめる（イメージに node_modules を入れない）。
 *
 * 設定（環境変数）
 * - SENDO_URL：中継の先の sendo のオリジン。既定は http://sendo:8787（compose の中の名前）
 * - PORT：受けるポート。既定は 8080
 * - HOST：受けるアドレス。既定は 0.0.0.0
 * - DIST_DIR：画面のビルドの置き場。既定は、このバンドル（dist-server/server.mjs）から見た ../dist
 * - EMBED_ORIGIN：記事の中の埋め込みの隔離フレームのオリジン（https）。なければ、この機能は出ない
 *   （docs/decisions/embeds.md の 3）
 */
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { contentSecurityPolicy } from "../security-headers";
import { createReaderServer } from "./app";
import { loadAssets, withEmbedOrigin } from "./assets";
import { type Env, parseEmbedOrigin, parsePort, parseSendoUrl } from "./config";
import { bundledEmbedPages } from "./embed-pages";
import { createUpgradeRelay } from "./websocket";

/** 止めるときに、処理中のリクエストを待つ上限 */
const SHUTDOWN_TIMEOUT_MS = 10 * 1000;

function distDirectory(env: Env): string {
  return env.DIST_DIR?.trim() || fileURLToPath(new URL("../dist", import.meta.url));
}

async function main(env: Env): Promise<void> {
  const sendoOrigin = parseSendoUrl(env.SENDO_URL);
  const port = parsePort(env.PORT);
  const embedOrigin = parseEmbedOrigin(env);
  const loaded = await loadAssets(distDirectory(env));
  // 設定があるときは、index.html と sw.js を書き換えて、読者に新しい版として届ける
  const assets =
    embedOrigin === null
      ? loaded
      : await withEmbedOrigin(
          loaded,
          embedOrigin,
          contentSecurityPolicy("production", { embedOrigin }),
        );
  // 隔離フレームのページは、設定があるときだけ使う（なければ、このホスト名の振り分けもない）
  const embedPages = embedOrigin === null ? undefined : bundledEmbedPages();
  const app = createReaderServer({ assets, sendoOrigin, embedOrigin, embedPages });

  const server = serve(
    { fetch: app.fetch, port, hostname: env.HOST?.trim() || "0.0.0.0" },
    (info) =>
      console.info("sendo-reader is listening", {
        address: info.address,
        port: info.port,
        sendo: sendoOrigin,
        embed: embedOrigin,
      }),
  );

  // sendo の通知（WebSocket）の Upgrade を中継する（websocket.ts）
  const relay = createUpgradeRelay(sendoOrigin, { embedOrigin });
  server.on("upgrade", relay.handle);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info("shutting down", { signal });
    const timeout = setTimeout(() => {
      console.error("shutdown timed out; exiting");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    // 中継している WebSocket は切る（ブラウザはつなぎ直す）。新しい接続を受けるのをやめ、
    // 処理中のリクエストが終わるのを待つ
    relay.closeAll();
    server.close(() => {
      clearTimeout(timeout);
      process.exit(0);
    });
    if ("closeIdleConnections" in server) server.closeIdleConnections();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main(process.env).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
