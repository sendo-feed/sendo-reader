/**
 * 記事の中の埋め込みの隔離フレームのページ（apps/web/x-embed）を、サーバーのバンドル（dist-server/server.mjs）に
 * 文字として取り込む（esbuild の import attributes の type: "text"）。イメージには、画面のビルドと、
 * 1 つのファイルにまとめたサーバーだけを入れる（docs/decisions/container.md の 7）。
 *
 * ページはサービスごとに分ける：X の投稿は index.html と embed.js、YouTube の動画は youtube.html と youtube.js、
 * Speaker Deck のスライドは speakerdeck.html と speakerdeck.js。画面のビルド（dist）には入れない。コンテナの
 * サーバー（と dev ／ preview）が、隔離フレームのオリジン（EMBED_ORIGIN。読み方は embed-origin.ts の
 * readEmbedOrigin）のホスト名の、X は / と /embed.js、YouTube は /youtube と /youtube.js、Speaker Deck は
 * /speakerdeck と /speakerdeck.js でだけ返す。CSP はページごとに分け、security-headers.ts の embedPageHeaders
 * （X は xEmbedPageHeaders、YouTube は youtubeEmbedPageHeaders、Speaker Deck は speakerdeckEmbedPageHeaders）で
 * 付ける。style 属性は使えないので、見た目は CSSOM で付ける。X のページは Trusted Types も使えない
 */
// @ts-expect-error 型のない .js を、esbuild が文字として取り込む（TypeScript はこの読み方を知らない）
import xScript from "../x-embed/embed.js" with { type: "text" };
import xHtml from "../x-embed/index.html" with { type: "text" };
import speakerdeckHtml from "../x-embed/speakerdeck.html" with { type: "text" };
// @ts-expect-error 型のない .js を、esbuild が文字として取り込む（TypeScript はこの読み方を知らない）
import speakerdeckScript from "../x-embed/speakerdeck.js" with { type: "text" };
import youtubeHtml from "../x-embed/youtube.html" with { type: "text" };
// @ts-expect-error 型のない .js を、esbuild が文字として取り込む（TypeScript はこの読み方を知らない）
import youtubeScript from "../x-embed/youtube.js" with { type: "text" };
import { embedPageAssets } from "./assets";
import type { Assets } from "./static";

export function bundledEmbedPages(): Assets {
  return embedPageAssets({
    xHtml,
    xScript: String(xScript),
    youtubeHtml,
    youtubeScript: String(youtubeScript),
    speakerdeckHtml,
    speakerdeckScript: String(speakerdeckScript),
  });
}
