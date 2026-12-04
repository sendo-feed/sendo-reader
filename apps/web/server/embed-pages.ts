/**
 * 記事の中の埋め込みの隔離フレームのページ（apps/web/x-embed）を、サーバーのバンドル（dist-server/server.mjs）に
 * 文字として取り込む（esbuild の import attributes の type: "text"）。イメージには、画面のビルドと、
 * 1 つのファイルにまとめたサーバーだけを入れる（docs/decisions/container.md の 7）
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
