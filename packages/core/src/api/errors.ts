/** sendo の API の失敗を、扱い方ごとに分けたもの */
export type ApiErrorKind =
  /** 届かなかった（オフライン、タイムアウト、中断など）。あとでやり直す */
  | "network"
  /** ログインしていない、またはセッションが切れた・取り消された。ログインし直す */
  | "unauthorized"
  /** カーソルが読めない（古すぎて差分を出せない、形が変わった）。最初から同期し直す */
  | "cursor_invalid"
  /** 相手がない（404） */
  | "not_found"
  /** ぶつかった（409。名乗ったユーザーと違う断りは除く） */
  | "conflict"
  /**
   * 名乗った手元のユーザーが、sendo のセッションのユーザーと違うと断られた（409 の user_mismatch。
   * docs/decisions/local-first.md の 6）。sendo は断ったリクエストでは何も書き込まない。操作は捨てずに残し、
   * /me で確かめ直す
   */
  | "user_mismatch"
  /** リクエストが正しくない（そのほかの 4xx）。やり直しても変わらない */
  | "invalid"
  /** サーバーの不具合（5xx、429、応答の形の誤り）。あとでやり直す */
  | "server"
  /**
   * sendo が、名乗った API の版が合わないと断った（412。docs/decisions/local-first.md の 7）。sendo は
   * 断ったリクエストでは何も書き込まない。操作は捨てずに残し、版がそろうまで待つ（向きは apiVersionRefusal）
   */
  | "api_version";

/**
 * 版が合わないと断られた向き（docs/decisions/local-first.md の 7）。server_outdated は sendo の版が古い、
 * client_outdated は名乗った版（画面か reader のコンテナ）が古い、invalid_api_version は名乗った版の形が
 * 誤っている（どちらが古いかは言えない）。誤りのコードが知らない値の 412 も invalid_api_version にする
 */
export type ApiVersionRefusal = "server_outdated" | "client_outdated" | "invalid_api_version";

/** 名乗ったユーザーと違うと断られたときの誤りのコード（sendo が決めた名前。変わらない） */
export const USER_MISMATCH = "user_mismatch";

/**
 * 名乗ったユーザーと違うと断られ、確かめ直したら手元のユーザーが替わっていた（手元を消した）、または頼んだときの
 * ユーザーと手元のユーザーが違うので送らなかった、という失敗の code（kind は unauthorized）。画面は結果を捨てる
 */
export const ACCOUNT_CHANGED = "account_changed";

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** 失敗した応答を ApiError にする（本文は sendo の共通のエラーの形） */
export async function toApiError(response: Response): Promise<ApiError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // 本文が JSON でなければ、状態コードだけで分ける
  }
  return errorFromBody(response.status, body);
}

/** 失敗した応答の状態コードと本文から ApiError を作る */
export function errorFromBody(status: number, body: unknown): ApiError {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  const code = typeof error?.code === "string" ? error.code : undefined;
  const message = typeof error?.message === "string" ? error.message : `HTTP ${status}`;
  const kind: ApiErrorKind =
    status === 401
      ? "unauthorized"
      : status === 400 && code === "invalid_cursor"
        ? "cursor_invalid"
        : status === 404
          ? "not_found"
          : // 409 はほかの「ぶつかった」にも使うので、誤りのコードで先に見分ける
            status === 409 && code === USER_MISMATCH
            ? "user_mismatch"
            : status === 409
              ? "conflict"
              : // sendo は版の断りのほかに 412 を使わないので、誤りのコードによらない
                status === 412
                ? "api_version"
                : status === 429 || status >= 500
                  ? "server"
                  : "invalid";
  return new ApiError(kind, message, status, code);
}

/** 版が合わないと断られた失敗なら、その向き。ほかの失敗なら null */
export function apiVersionRefusal(error: unknown): ApiVersionRefusal | null {
  if (!(error instanceof ApiError) || error.kind !== "api_version") return null;
  return error.code === "server_outdated" || error.code === "client_outdated"
    ? error.code
    : "invalid_api_version";
}
