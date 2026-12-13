import { execSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { createLogger, defineConfig, type Logger, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { applyEmbedOrigin, isEmbedHost, readEmbedOrigin, withEmbedMeta } from "./embed-origin.ts";
import { mainThreadChunkPlugin } from "./main-thread-chunk.ts";
import { pdfjsDataPlugin } from "./pdfjs-data.ts";
import { contentSecurityPolicy, embedPageHeaders, securityHeaders } from "./security-headers.ts";
import { isSendoPath, SENDO_NAVIGATION_DENYLIST } from "./sendo-paths.ts";

/**
 * 記事の中の埋め込みの隔離フレームのオリジン（docs/decisions/embeds.md の 3）。本番のコンテナと同じ
 * 環境変数 EMBED_ORIGIN を、同じ関数（embed-origin.ts）で読む。手元では、
 * 開発用の http://localhost と http://127.0.0.1 も受け付ける（reader と違うほうのホスト名にする）
 */
const EMBED_ORIGIN = readEmbedOrigin(process.env, { allowDevelopment: true });

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

/** 隔離フレームのページ（x-embed/）。dev と preview は、開くたびにファイルから読む */
const EMBED_PAGES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/embed.js", { file: "embed.js", type: "text/javascript; charset=utf-8" }],
  ["/youtube", { file: "youtube.html", type: "text/html; charset=utf-8" }],
  ["/youtube.js", { file: "youtube.js", type: "text/javascript; charset=utf-8" }],
  ["/speakerdeck", { file: "speakerdeck.html", type: "text/html; charset=utf-8" }],
  ["/speakerdeck.js", { file: "speakerdeck.js", type: "text/javascript; charset=utf-8" }],
]);
const X_EMBED_DIR = fileURLToPath(new URL("./x-embed/", import.meta.url));

/**
 * 隔離フレームのホスト名への要求は、隔離フレームのページ（X の / と /embed.js、YouTube の /youtube と
 * /youtube.js、Speaker Deck の /speakerdeck と /speakerdeck.js）だけを、ページごとのヘッダーで返し、sendo にも画面にも回さない（本番の server/app.ts と同じ）
 */
function xEmbedHostMiddleware(headers: Record<string, string>): Middleware {
  return (req, res, next) => {
    if (EMBED_ORIGIN === null || !isEmbedHost(req.headers.host, EMBED_ORIGIN)) return next();
    const isGet = req.method === "GET" || req.method === "HEAD";
    const pathname = new URL(req.url ?? "/", "http://x-embed.invalid").pathname;
    const page = EMBED_PAGES.get(pathname);
    const pageHeaders = embedPageHeaders(pathname);
    if (isGet && page !== undefined && pageHeaders !== null) {
      for (const [name, value] of Object.entries(pageHeaders)) res.setHeader(name, value);
      res.setHeader("content-type", page.type);
      res.setHeader("cache-control", "no-cache");
      res.end(req.method === "HEAD" ? undefined : readFileSync(path.join(X_EMBED_DIR, page.file)));
      return;
    }
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    if (!isGet) {
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD");
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end(req.method === "HEAD" ? undefined : "Not Found");
  };
}

/**
 * 隔離フレームのホスト名への要求は、sendo に中継しない（WebSocket の Upgrade も）。Vite の中継の
 * bypass で false を返すと、Vite が 404 を返して、中継しない
 */
function bypassXEmbedHost(req: IncomingMessage): false | undefined {
  return EMBED_ORIGIN !== null && isEmbedHost(req.headers.host, EMBED_ORIGIN) ? false : undefined;
}

/** preview が返すビルドのファイルのうち、ほかのパスの代わりに index.html を返すものか（SPA） */
function isIndexPath(pathname: string, outDir: string): boolean {
  if (pathname === "/" || pathname === "/index.html") return true;
  if (isSendoPath(pathname)) return false;
  let file: string;
  try {
    file = path.resolve(outDir, `.${decodeURIComponent(pathname)}`);
  } catch {
    return true;
  }
  if (!file.startsWith(outDir + path.sep)) return true;
  return !(existsSync(file) && statSync(file).isFile());
}

/**
 * 手元の dev サーバーと preview にヘッダーを付ける。本番は、reader のコンテナのサーバーが同じものを付ける
 * （server/static.ts）。記事の中の埋め込みの隔離フレームのオリジンが設定してあれば、本番のコンテナと同じく、
 * CSP の frame-src に入れ、index.html に <meta> を足し（preview は sw.js の版の印も書き換え）、
 * 隔離フレームのホスト名への要求を断る
 */
function securityHeadersPlugin(): Plugin[] {
  const developmentHeaders = securityHeaders("development", { embedOrigin: EMBED_ORIGIN });
  const productionHeaders = securityHeaders("production", { embedOrigin: EMBED_ORIGIN });
  return [
    {
      name: "sendo-reader:security-headers",
      configureServer(server) {
        server.middlewares.use(xEmbedHostMiddleware(developmentHeaders));
        server.middlewares.use((_req, res, next) => {
          for (const [name, value] of Object.entries(developmentHeaders)) {
            res.setHeader(name, value);
          }
          next();
        });
      },
      async configurePreviewServer(server) {
        server.middlewares.use(xEmbedHostMiddleware(productionHeaders));
        server.middlewares.use((_req, res, next) => {
          for (const [name, value] of Object.entries(productionHeaders)) res.setHeader(name, value);
          next();
        });
        if (EMBED_ORIGIN === null) return;
        // 本番のコンテナと同じく、起動するときに index.html と sw.js を書き換える
        const outDir = path.resolve(server.config.root, server.config.build.outDir);
        const files = await applyEmbedOrigin(
          {
            indexHtml: readFileSync(path.join(outDir, "index.html"), "utf8"),
            sw: readFileSync(path.join(outDir, "sw.js"), "utf8"),
          },
          EMBED_ORIGIN,
          contentSecurityPolicy("production", { embedOrigin: EMBED_ORIGIN }),
        );
        server.middlewares.use((req, res, next) => {
          if (req.method !== "GET" && req.method !== "HEAD") return next();
          const pathname = new URL(req.url ?? "/", "http://preview.invalid").pathname;
          const body =
            pathname === "/sw.js"
              ? files.sw
              : isIndexPath(pathname, outDir)
                ? files.indexHtml
                : null;
          if (body === null) return next();
          res.setHeader(
            "content-type",
            pathname === "/sw.js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8",
          );
          res.setHeader("cache-control", "no-cache");
          res.end(req.method === "HEAD" ? undefined : body);
        });
      },
    },
    {
      // 手元の dev サーバーだけ。ビルドした index.html には埋めない（イメージは 1 つのまま。
      // 本番はコンテナが起動するときに埋める）
      name: "sendo-reader:embed-origin-meta",
      apply: "serve",
      transformIndexHtml(html) {
        return EMBED_ORIGIN === null ? html : withEmbedMeta(html, EMBED_ORIGIN);
      },
    },
  ];
}

/**
 * 手元で動かす sendo（sendo の pnpm dev）。e2e は、だれも待ち受けないポートか、偽の通知のサーバーに向ける
 * （SENDO_DEV_URL。playwright.config.ts、e2e/fake-updates.ts）
 */
const SENDO_DEV_URL = process.env.SENDO_DEV_URL || "http://localhost:8787";

/**
 * e2e では、偽の通知のサーバーを、通知のテスト（e2e/sync-updates.spec.ts、e2e/system-updates.spec.ts）が
 * 自分の preview の先にだけ、テストの間だけ立てる。ほかのときは、ワーカー（と System の画面）がつなぎに
 * いくたびに中継の先に断られ（ECONNREFUSED）、そのたびに Vite が
 * エラーとスタックを出して、e2e のログが読めなくなる。e2e（playwright.config.ts と通知のテストが
 * E2E_QUIET_UPDATES_REFUSED を付ける）のときだけ、その断りのログを出さない。どちらも届かなければ
 * 間隔を延ばしてやり直すので、テストの結果には関わらない。ほかのエラーは、そのまま出す
 */
function e2eLogger(): Logger {
  const logger = createLogger();
  const error = logger.error.bind(logger);
  logger.error = (message, options) => {
    const code = (options?.error as NodeJS.ErrnoException | null | undefined)?.code;
    if (message.includes("ws proxy error") && code === "ECONNREFUSED") return;
    error(message, options);
  };
  return logger;
}

/**
 * 動いている版を、設定の画面で見分けるための印（コミットと、ビルドした時刻）。
 * PWA は、新しい版に替わるのが遅れることがあるので、いまどの版かを画面で確かめられるようにする。
 * コンテナのイメージは、CI がビルドの引数で APP_COMMIT_SHA に渡す（イメージを作るときは .git がない）。
 * 手元では git から読む
 */
function appVersion(): { commit: string; builtAt: string } {
  let commit = process.env.APP_COMMIT_SHA || "";
  if (commit === "") {
    try {
      commit = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
    } catch {
      commit = "unknown";
    }
  }
  // 日時は ISO 8601 のまま埋め込み、表示するときに利用者のロケールとタイムゾーンに合わせる。
  return { commit: commit.slice(0, 7), builtAt: new Date().toISOString() };
}

const version = JSON.stringify(appVersion());

export default defineConfig({
  ...(process.env.E2E_QUIET_UPDATES_REFUSED === "1" ? { customLogger: e2eLogger() } : {}),
  define: { __APP_VERSION__: version },
  plugins: [
    svelte(),
    ...securityHeadersPlugin(),
    // PDF.js の付属のデータ（docs/decisions/pdf.md の 2）
    pdfjsDataPlugin(),
    // 最初の画面が読む JS を 1 つのチャンクにまとめる（docs/decisions/performance.md の 1）
    mainThreadChunkPlugin(),
    {
      name: "sendo-reader:app-version",
      apply: "build",
      generateBundle() {
        // workbox の globPatterns に JSON は含めない。そのままサーバーに問い合わせる
        this.emitFile({ type: "asset", fileName: "version.json", source: version });
      },
    },
    // アプリの外枠と SQLite の wasm をキャッシュして、ネットワークがなくても起動する
    // （docs/decisions/ui.md の 5）。Service Worker は sw/sw.ts に自分で書き、通知も受ける
    // （docs/decisions/push-receive.md の 1）。登録は src/main.ts で、Trusted Types のポリシーを通して行う
    VitePWA({
      strategies: "injectManifest",
      srcDir: "sw",
      filename: "sw.ts",
      injectRegister: false,
      manifest: {
        name: "Sendo",
        short_name: "Sendo",
        description: "Sendo の公式リーダー",
        lang: "ja",
        start_url: "/",
        scope: "/",
        display: "standalone",
        theme_color: "#0f766e",
        background_color: "#ffffff",
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          {
            src: "/icons/icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,png,wasm,webmanifest}"],
        globIgnores: [
          // sqlite-wasm が一緒に出力するが、使わないワーカーの JS はキャッシュしない
          "**/sqlite3-worker1-*.js",
          "**/sqlite3-opfs-async-proxy-*.js",
          // PDF.js（画面のスレッドのチャンク、ワーカー）と付属のデータは precache に入れない
          // （docs/decisions/pdf.md の 2。PDF の本体を取れないオフラインでは描けない）
          "assets/PdfView-*",
          "assets/pdf.worker.min-*.mjs",
          "pdfjs/**",
        ],
        // CSP で Trusted Types を強制しているので、Service Worker の中で importScripts に文字列を
        // 渡せない。Workbox の部品も含めて、import のない 1 つのファイルにまとめる
        rollupFormat: "iife",
      },
    }),
  ],
  // modulepreload に対応しないブラウザーのための読み込みの補い（polyfill）は入れない。対応しないブラウザーでも、
  // 先読みしないだけで、読み込みは import のときに行う。入れると、入口のチャンクが別に要り、最初の画面の JS が
  // 増える（docs/decisions/performance.md の 1）
  build: { modulePreload: { polyfill: false } },
  // DB のワーカー（src/db.worker.ts）は ES モジュールで作る。sqlite-wasm は wasm を自分の場所から
  // 読むので、Vite の事前バンドルに入れない
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
  // 開発用の隔離フレームのオリジン（http://localhost と http://127.0.0.1 の、reader と違うほう）を
  // 設定したときは、127.0.0.1 で待ち受ける。localhost の名前は、環境によって IPv6（::1）だけを指し、
  // 127.0.0.1 に届かないため。ブラウザーは、localhost を 127.0.0.1 にも引くので、reader にも届く
  ...(EMBED_ORIGIN?.startsWith("http:") ? { preview: { host: "127.0.0.1" } } : {}),
  server: {
    ...(EMBED_ORIGIN?.startsWith("http:") ? { host: "127.0.0.1" } : {}),
    // 手元では、本番の reader のコンテナのサーバーと同じパス（sendo-paths.ts）を、sendo の pnpm dev
    // （ポート 8787）に中継する（docs/decisions/ui.md の 4）。^ で始まるキーは、Vite が正規表現として
    // パスとクエリに当てる
    proxy: Object.fromEntries(
      // ws: true で、sendo の通知（WebSocket の Upgrade）も中継する
      SENDO_NAVIGATION_DENYLIST.map((pattern) => [
        pattern.source,
        // preview も、この中継を引き継ぐ。隔離フレームのホスト名への要求は中継しない
        { target: SENDO_DEV_URL, ws: true, bypass: bypassXEmbedHost },
      ]),
    ),
  },
});
