import type { User } from "../models";
import { SENDO_API_VERSION } from "./api-version.gen";
import { ACCOUNT_CHANGED, ApiError, errorFromBody, toApiError, USER_MISMATCH } from "./errors";
import { createApiClient } from "./typed-client";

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
 * - 手元にユーザーがあれば（options.userId）、その ID を Sendo-User-Id のヘッダーで名乗る（docs/decisions/local-first.md
 *   の 6）。/me（今のユーザーを知る口）とログアウトには名乗らない（anonymousClient）。違うと sendo が 409 の
 *   user_mismatch で断ったら、options.onUserMismatch で代表に確かめ直してもらい、手元のユーザーが替わっていれば
 *   ApiError("unauthorized"、code は account_changed)、同じなら ApiError("user_mismatch") になる。確かめ直せなければ、
 *   その失敗になる
 */

/** 前提の版を名乗るヘッダー（sendo が決めた名前。変わらない） */
export const API_VERSION_HEADER = "Sendo-Api-Version";

/** 手元のユーザーを名乗るヘッダー（sendo が決めた名前。変わらない） */
export const USER_ID_HEADER = "Sendo-User-Id";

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
  /**
   * 手元のユーザーの ID（手元にユーザーがなければ null）。送るときに読み、Sendo-User-Id のヘッダーで名乗る。
   * なければ名乗らない
   */
  userId?: () => string | null;
  /**
   * 名乗った ID（userId）が違うと断られたら（user_mismatch）呼ぶ。代表のタブのワーカーが /me で確かめ直し
   * （1 つにまとめる）、そのあとの手元のユーザーが userId でなければ（手元を消して替えた、ログアウトした）true。
   * 同じなら false。確かめ直せなければ（届かない、401、版の断り）その失敗で投げる
   */
  onUserMismatch?: (userId: string) => Promise<boolean>;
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
   * 前提の版（API_VERSION_HEADER）も、ここで付ける。sendo に送るものはすべてここを通る。手元のユーザー
   * （USER_ID_HEADER）も、identify なら（/me とログアウトのほか）ここで名乗り、断られたら確かめ直してもらう。
   *
   * 本文も、ここで読み終えてから返す。ヘッダーのあとで本文が止まっても、時間切れとログアウトで
   * 終わるようにするため（呼ぶ側は、どれも本文をすべて読むので、流れのまま渡す利点はない）。
   */
  async function send(
    request: Request,
    signal: AbortSignal | undefined,
    timeoutMs = requestTimeoutMs,
    identify = true,
  ): Promise<Response> {
    const named = identify ? (options.userId?.() ?? null) : null;
    const userId = named === "" ? null : named;
    if (userId !== null) request.headers.set(USER_ID_HEADER, userId);
    else request.headers.delete(USER_ID_HEADER);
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
    let received: Response;
    let body: Uint8Array<ArrayBuffer> | null;
    try {
      received = await doFetch(request, { signal: controller.signal });
      body = await readBody(received, controller.signal);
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
    // 待つ上限の外で確かめ直す（/me を待つ間に、断られた求めの上限で切らない）
    if (
      userId !== null &&
      received.status === 409 &&
      options.onUserMismatch !== undefined &&
      errorCodeOf(body) === USER_MISMATCH &&
      (await options.onUserMismatch(userId))
    ) {
      throw new ApiError(
        "unauthorized",
        "ユーザーが替わったので、送れなかった",
        undefined,
        ACCOUNT_CHANGED,
      );
    }
    return new Response(body, {
      status: received.status,
      statusText: received.statusText,
      headers: received.headers,
    });
  }

  /**
   * 生成した型付きのクライアント（typed-client.ts）。中断の合図を結び付けて、呼び出しごとに作る
   * （クライアントは Request しか渡さないので、合図をここで結び付ける）
   */
  function client(signal?: AbortSignal, timeoutMs?: number) {
    return createApiClient(baseUrl, (request) => send(request, signal, timeoutMs));
  }

  /** 手元のユーザーを名乗らないクライアント（/me とログアウトだけが使う。docs/decisions/local-first.md の 6） */
  function anonymousClient(signal?: AbortSignal) {
    return createApiClient(baseUrl, (request) => send(request, signal, undefined, false));
  }

  /** options で渡した待つ上限（テスト用）。なければ問い合わせごとの既定の上限で待つ */
  const timeoutMs = options.timeoutMs;
  return { baseUrl, timeoutMs, send, client, anonymousClient };
}

/** セッションのユーザー（GET /me）。ログインしていなければ ApiError("unauthorized") */
export async function fetchMe(transport: SendoTransport, signal?: AbortSignal): Promise<User> {
  const { data, error, response } = await transport.anonymousClient(signal).GET("/me");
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

/** 失敗の本文（sendo の共通のエラーの形）の誤りのコード。読めなければ null */
function errorCodeOf(body: Uint8Array | null): string | null {
  if (body === null) return null;
  try {
    const code = (
      JSON.parse(new TextDecoder().decode(body)) as { error?: { code?: unknown } } | null
    )?.error?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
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
