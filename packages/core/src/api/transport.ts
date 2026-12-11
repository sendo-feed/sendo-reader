import createClient from "openapi-fetch";
import type { User } from "../models";
import { SENDO_API_VERSION } from "./api-version.gen";
import { ApiError, errorFromBody, toApiError } from "./errors";
import type { paths } from "./schema.gen";

/**
 * sendo に送る土台（送る、待つ上限、中断、型付きのクライアント）と、画面のスレッドでも使う小さな問い合わせ。
 *
 * - 同期の応答の形（sync-contract.ts）に頼らない。画面のスレッドの窓口（アカウント、管理、記事の PDF）は
 *   これだけを使い、同期の処理を最初の画面の JS に入れない（docs/decisions/performance.md の 1）。
 *   同期と記事の本文の問い合わせは、これの上に client.ts の createSendoApi が足す
 * - 認証は sendo のセッションのクッキーで行い、Authorization を付けない（docs/decisions/local-first.md の 6）
 * - すべてのリクエストに、写した OpenAPI の info.version（api-version.gen.ts）を、前提の版として
 *   Sendo-Api-Version のヘッダーで付ける（docs/decisions/local-first.md の 7）。版が合わないと sendo が
 *   412 で断ったら、ApiError("api_version") になる（errors.ts）
 */

/** 前提の版を名乗るヘッダー（sendo が決めた名前。変わらない） */
export const API_VERSION_HEADER = "Sendo-Api-Version";

/** 1 つのリクエストを待つ上限。止まった通信で同期がいつまでも終わらないようにする */
export const REQUEST_TIMEOUT_MS = 30_000;

// PDF は 20MiB（sendo の PDF_MAX_MIB の既定）まであり、sendo は送り始めてから 5 分で打ち切る
// （sendo の docs/decisions/content.md の 29）。それまで待つ
const PDF_TIMEOUT_MS = 300_000;

export interface SendoApiOptions {
  /** API の入口。画面では同じオリジンの "/api/v1"（reader Worker が sendo に中継する） */
  baseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type SendoTransport = ReturnType<typeof createSendoTransport>;

export function createSendoTransport(options: SendoApiOptions) {
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const baseUrl = resolveBase(options.baseUrl.replace(/\/+$/, ""));
  const requestTimeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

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
   * 前提の版（API_VERSION_HEADER）も、ここで付ける。sendo に送るものはすべてここを通る。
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
    request.headers.set(API_VERSION_HEADER, SENDO_API_VERSION);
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

  /** options で渡した待つ上限（テスト用）。なければ問い合わせごとの既定の上限で待つ */
  const timeoutMs = options.timeoutMs;
  return { baseUrl, timeoutMs, send, client };
}

/** セッションのユーザー（GET /me）。ログインしていなければ ApiError("unauthorized") */
export async function fetchMe(transport: SendoTransport, signal?: AbortSignal): Promise<User> {
  const { data, error, response } = await transport.client(signal).GET("/me");
  if (data === undefined) throw errorFromBody(response.status, error);
  return toUser(data);
}

/**
 * 記事の PDF（GET /articles/{id}/pdf。sendo の docs/decisions/content.md の 29）。PDF がない（404。
 * 記事がない not_found も、PDF がない no_pdf も）なら null。PDF は信頼できないデータとして扱う。
 * ブラウザーのキャッシュに置かない（docs/decisions/pdf.md の 3）
 */
export async function fetchArticlePdf(
  transport: SendoTransport,
  id: string,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const url = `${transport.baseUrl}/articles/${encodeURIComponent(id)}/pdf`;
  const response = await transport.send(
    new Request(url, { cache: "no-store" }),
    signal,
    transport.timeoutMs ?? PDF_TIMEOUT_MS,
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await toApiError(response);
  const body = new Uint8Array(await response.arrayBuffer());
  if (body.byteLength === 0) throw new ApiError("server", "sendo の PDF の応答が空", 200);
  return body;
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
