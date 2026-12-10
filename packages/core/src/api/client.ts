import type { ArticleTag, User } from "../models";
import type { SyncPage } from "../sync/page";
import { ApiError, errorFromBody, toApiError } from "./errors";
import { toSyncPage, toTaggedArticlePage } from "./sync-contract";
import { createSendoTransport, fetchArticlePdf, fetchMe, type SendoApiOptions } from "./transport";

export { ApiError, type ApiErrorKind, errorFromBody, toApiError } from "./errors";
export { REQUEST_TIMEOUT_MS, type SendoApiOptions, toUser } from "./transport";

/**
 * 手元に置く本文の大きさの上限（文字数）。sendo は 256KB を超える本文を持たないので、これより
 * 大きい応答は、決まりから外れている。本文なしとして扱う
 */
export const MAX_CONTENT_LENGTH = 1_000_000;

// 未抽出の全文では、記事ページを取ったあと、Sendo が画像の取得と照合を終えるまで待つ。
const PAGE_CONTENT_TIMEOUT_MS = 90_000;

export type SendoApi = ReturnType<typeof createSendoApi>;

/**
 * DB のワーカーが使う sendo の API。送る土台（transport.ts）に、同期と記事の本文の問い合わせを足す。
 * 画面のスレッドの窓口は、同期の処理を最初の画面に入れないよう、これを使わずに transport.ts を使う
 */
export function createSendoApi(options: SendoApiOptions) {
  const transport = createSendoTransport(options);
  const { baseUrl, send, client } = transport;
  const pageContentTimeoutMs = transport.timeoutMs ?? PAGE_CONTENT_TIMEOUT_MS;

  return {
    client,

    /** 差分を 1 ページ取る（sendo の docs/decisions/sync.md）。cursor が null なら最初の同期 */
    async sync(cursor: string | null, signal?: AbortSignal): Promise<SyncPage> {
      const url = new URL(`${baseUrl}/sync`);
      if (cursor !== null) url.searchParams.set("cursor", cursor);
      url.searchParams.set("includeSaved", "true");
      url.searchParams.set("includeWorkspaces", "true");
      // ベルを手元に置いたまま外すと、外した印が届かなくなる（sendo の notifications.md の 4）
      url.searchParams.set("includeBells", "true");
      // タグも、手元に置いたまま外すと消した印が届かなくなる（docs/decisions/tags.md の 1）
      url.searchParams.set("includeTags", "true");
      const response = await send(new Request(url), signal);
      if (!response.ok) throw await toApiError(response);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new ApiError("server", "sendo の同期の応答が JSON でない", response.status);
      }
      return toSyncPage(body);
    },

    /**
     * 記事の本文（GET /articles/{id}/content。sendo の docs/decisions/content.md の 6）。
     * 本文がない（404。記事がない not_found も、本文がない no_content も）なら null。
     * html は sendo がサニタイズしてあるが、信頼できない HTML として扱う。source は、知らない
     * 値もそのまま返す（あとで、出どころが増える）
     */
    async articleContent(
      id: string,
      signal?: AbortSignal,
      source: "feed" | "page" = "feed",
    ): Promise<{ html: string; source: string; hasPdf?: boolean } | null> {
      const timeoutMs = source === "page" ? pageContentTimeoutMs : undefined;
      const { data, error, response } = await client(signal, timeoutMs).GET(
        "/articles/{id}/content",
        {
          params: { path: { id }, ...(source === "page" ? { query: { source } } : {}) },
        },
      );
      if (response.status === 404) return null;
      if (data === undefined) throw errorFromBody(response.status, error);
      const body = data as { html?: unknown; source?: unknown; hasPdf?: unknown } | null;
      if (typeof body?.html !== "string" || typeof body.source !== "string") {
        throw new ApiError("server", "sendo の本文の応答の形が違う");
      }
      if (body.html.length > MAX_CONTENT_LENGTH) return null;
      // PDF があることは、全文の応答にだけ付く（sendo の docs/decisions/content.md の 30）
      const hasPdf = source === "page" && body.hasPdf === true;
      return { html: body.html, source: body.source.slice(0, 100), ...(hasPdf ? { hasPdf } : {}) };
    },

    /**
     * 記事の PDF（GET /articles/{id}/pdf。sendo の docs/decisions/content.md の 29）。PDF がない（404。
     * 記事がない not_found も、PDF がない no_pdf も）なら null。PDF は信頼できないデータとして扱う。
     * ブラウザーのキャッシュに置かない（docs/decisions/pdf.md の 3）
     */
    articlePdf(id: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
      return fetchArticlePdf(transport, id, signal);
    },

    /**
     * 記事の訳文の本文（GET /articles/{id}/translation。docs/decisions/translation.md の 8）。訳文が
     * ない（404。記事がない not_found も、訳文がない no_translation も）なら null。html が null なら、
     * sendo が本文を訳さなかった（タイトルと要約だけを訳した）。html は信頼できない HTML として扱う
     */
    async articleTranslation(
      id: string,
      signal?: AbortSignal,
    ): Promise<{ html: string | null; source: string | null; translatedAt: number } | null> {
      const { data, error, response } = await client(signal).GET("/articles/{id}/translation", {
        params: { path: { id } },
      });
      if (response.status === 404) return null;
      if (data === undefined) throw errorFromBody(response.status, error);
      const body = data as {
        content?: unknown;
        contentSource?: unknown;
        translatedAt?: unknown;
      } | null;
      const translatedAt =
        typeof body?.translatedAt === "string" ? Date.parse(body.translatedAt) : Number.NaN;
      if (
        body === null ||
        Number.isNaN(translatedAt) ||
        !(body.content === null || typeof body.content === "string") ||
        !(body.contentSource == null || typeof body.contentSource === "string")
      ) {
        throw new ApiError("server", "sendo の訳文の応答の形が違う");
      }
      // 決まりより大きい本文は、本文を訳さなかったものとして扱う（原文の本文を出す）
      const html =
        body.content === null || body.content.length > MAX_CONTENT_LENGTH ? null : body.content;
      const source =
        html === null || typeof body.contentSource !== "string"
          ? null
          : body.contentSource.slice(0, 100);
      return { html, source, translatedAt };
    },

    /**
     * タグで絞った記事の一覧（GET /articles?tagId）の 1 ページの、記事ごとの記事のタグ
     * （docs/decisions/tags.md の 2 で補うのに使う）。cursor が null なら最初のページ。タグがなければ
     * ApiError（not_found）、カーソルを断られたら ApiError（status 400）
     */
    async taggedArticles(
      tagId: string,
      cursor: string | null,
      signal?: AbortSignal,
    ): Promise<{ items: { articleId: string; tags: ArticleTag[] }[]; nextCursor: string | null }> {
      const { data, error, response } = await client(signal).GET("/articles", {
        params: { query: { tagId, limit: 100, ...(cursor !== null && { cursor }) } },
      });
      if (data === undefined) throw errorFromBody(response.status, error);
      return toTaggedArticlePage(data);
    },

    /** セッションのユーザー（GET /me）。ログインしていなければ ApiError("unauthorized") */
    me(signal?: AbortSignal): Promise<User> {
      return fetchMe(transport, signal);
    },

    /** sendo のセッションを消す（POST /auth/logout）。セッションがなくても成功する */
    async logout(signal?: AbortSignal): Promise<void> {
      const { error, response } = await client(signal).POST("/auth/logout");
      if (!response.ok) throw errorFromBody(response.status, error);
    },
  };
}
