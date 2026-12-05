import createClient from "openapi-fetch";
import type { ArticleTag, User } from "../models";
import type { SyncPage } from "../sync/page";
import { ApiError, errorFromBody, toApiError } from "./errors";
import type { paths } from "./schema.gen";
import { toSyncPage, toTaggedArticlePage } from "./sync-contract";

export { ApiError, type ApiErrorKind, errorFromBody, toApiError } from "./errors";

/**
 * 手元に置く本文の大きさの上限（文字数）。sendo は 256KB を超える本文を持たないので、これより
 * 大きい応答は、決まりから外れている。本文なしとして扱う
 */
export const MAX_CONTENT_LENGTH = 1_000_000;

/** 1 つのリクエストを待つ上限。止まった通信で同期がいつまでも終わらないようにする */
export const REQUEST_TIMEOUT_MS = 30_000;

// 未抽出の全文では、記事ページを取ったあと、Sendo が画像の取得と照合を終えるまで待つ。
const PAGE_CONTENT_TIMEOUT_MS = 90_000;

// PDF は 20MiB（sendo の PDF_MAX_MIB の既定）まであり、sendo は送り始めてから 5 分で打ち切る
// （sendo の docs/decisions/content.md の 29）。それまで待つ
const PDF_TIMEOUT_MS = 300_000;

export interface SendoApiOptions {
  /** API の入口。画面では同じオリジンの "/api/v1"（reader Worker が sendo に中継する） */
  baseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type SendoApi = ReturnType<typeof createSendoApi>;

export function createSendoApi(options: SendoApiOptions) {
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const baseUrl = resolveBase(options.baseUrl.replace(/\/+$/, ""));
  const requestTimeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const pageContentTimeoutMs = options.timeoutMs ?? PAGE_CONTENT_TIMEOUT_MS;
  const pdfTimeoutMs = options.timeoutMs ?? PDF_TIMEOUT_MS;

  /**
   * 送る。届かない、時間切れ、中断は ApiError("network") にする。
   *
   * 認証は sendo のセッションのクッキーで行う（docs/decisions/local-first.md の 6）。クッキーは
   * ブラウザが同じオリジンへのリクエストに付ける（credentials の既定の same-origin）。
   * Authorization は付けない（付けると、sendo はクッキーを見ない）。
   *
   * 中断の合図（ログアウトしたら、そのログインで始めたリクエストを止める）は、Request には
   * 入れずに別に受け取り、自分の AbortController に直接つないで、終わるまで持っておく。
   * Request の signal や AbortSignal.any の引き継ぎは、Node（undici）では弱い参照でつながって
   * いて、途中のオブジェクトが回収されると中断が届かないことがある（Node 24 で確かめた）。
   *
   * 本文も、ここで読み終えてから返す。ヘッダーのあとで本文が止まっても、時間切れとログアウトで
   * 終わるようにするため（呼ぶ側は、どれも本文をすべて読むので、流れのまま渡す利点はない）。
   */
  async function send(
    request: Request,
    signal: AbortSignal | undefined,
    timeoutMs = requestTimeoutMs,
  ): Promise<Response> {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException(`${timeoutMs}ms`, "TimeoutError"));
    }, timeoutMs);
    try {
      const response = await doFetch(request, { signal: controller.signal });
      const body = await readBody(response, controller.signal);
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      const reason =
        signal?.aborted === true
          ? "中断した"
          : timedOut
            ? `${timeoutMs}ms 待っても応答がなかった`
            : String(error);
      throw new ApiError("network", `sendo に届かなかった：${reason}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * 生成した型付きのクライアント。中断の合図を結び付けて、呼び出しごとに作る
   * （openapi-fetch は Request しか渡さないので、合図をここで結び付ける）
   */
  function client(signal?: AbortSignal, timeoutMs?: number) {
    return createClient<paths>({ baseUrl, fetch: (request) => send(request, signal, timeoutMs) });
  }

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
      const timeoutMs = source === "page" ? pageContentTimeoutMs : requestTimeoutMs;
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
    async articlePdf(id: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
      const url = `${baseUrl}/articles/${encodeURIComponent(id)}/pdf`;
      const response = await send(new Request(url, { cache: "no-store" }), signal, pdfTimeoutMs);
      if (response.status === 404) return null;
      if (!response.ok) throw await toApiError(response);
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.byteLength === 0) throw new ApiError("server", "sendo の PDF の応答が空", 200);
      return body;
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
    async me(signal?: AbortSignal): Promise<User> {
      const { data, error, response } = await client(signal).GET("/me");
      if (data === undefined) throw errorFromBody(response.status, error);
      return toUser(data);
    },

    /** sendo のセッションを消す（POST /auth/logout）。セッションがなくても成功する */
    async logout(signal?: AbortSignal): Promise<void> {
      const { error, response } = await client(signal).POST("/auth/logout");
      if (!response.ok) throw errorFromBody(response.status, error);
    },
  };
}

/**
 * /me の応答を確かめてからユーザーにする。手元のユーザーと比べて、手元の行を消すかを決めるので、
 * 形が違えば使わない
 */
export function toUser(body: unknown): User {
  const user = (body as { user?: { id?: unknown; email?: unknown } } | null)?.user;
  if (typeof user?.id !== "string" || user.id === "" || typeof user.email !== "string") {
    throw new ApiError("server", "sendo の /me の応答の形が違う");
  }
  return { id: user.id, email: user.email };
}

/**
 * 本文をすべて読む。空なら null（204 などの本文のない応答も、作り直せるように）。
 * signal で止めたら、読みかけでも失敗にする。fetch の実装が本文に中断を伝えなくても
 * 終わるよう、自分で読み手を取り消す。
 */
async function readBody(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const cancel = () => {
    reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      chunks.push(read.value);
      size += read.value.byteLength;
    }
    // 取り消すと、読みかけでも「読み終えた」になるので、ここで失敗にする
    signal.throwIfAborted();
    if (size === 0) return null;
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * 画面では "/api/v1" のような同じオリジンのパスを渡す。ワーカーの中でも同じオリジンになるよう、
 * 今の場所（location）から絶対 URL にする。
 */
function resolveBase(baseUrl: string): string {
  if (!baseUrl.startsWith("/")) return baseUrl;
  const here = (globalThis as { location?: { href: string } }).location?.href;
  if (here === undefined)
    throw new Error(`相対の baseUrl（${baseUrl}）は、ブラウザの中でだけ使える`);
  return new URL(baseUrl, here).href.replace(/\/+$/, "");
}
