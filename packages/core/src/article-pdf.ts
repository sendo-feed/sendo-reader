import { createSendoTransport, fetchArticlePdf, type SendoApiOptions } from "./api/transport";

/**
 * 記事の PDF を sendo から取る、画面のスレッドで使う core の窓口（docs/decisions/pdf.md の 3）。
 *
 * - 取った PDF は、手元の DB にも、ブラウザーのキャッシュ（HTTP のキャッシュと Service Worker の
 *   キャッシュ）にも置かない。DB のワーカーも通さない（数 MB のバイト列を受け渡すだけになるため）
 * - 取るのは、画面が PDF を出すときだけ（先読みでは取らない）。PDF があるかは、全文の応答で知る
 *   （ReaderCore の getArticleContent ／ fetchArticleContent の pdf）
 * - PDF は信頼できないデータ。画面は PDF.js で描き、ブラウザーの PDF ビューアーに渡さない
 */
export function createArticlePdfApi(options: SendoApiOptions) {
  const transport = createSendoTransport(options);
  return {
    /**
     * 記事の PDF のバイト列。PDF がなければ null。届かなければ ApiError（network など）を投げる。
     * signal で取りやめると、ApiError（network）で終わる
     */
    fetch(articleId: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
      return fetchArticlePdf(transport, articleId, signal);
    },
  };
}

export type ArticlePdfApi = ReturnType<typeof createArticlePdfApi>;
