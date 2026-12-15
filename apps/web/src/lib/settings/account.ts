import { ACCOUNT_CHANGED, ApiError, createAccountApi, type User } from "@sendo-reader/core";
import { watchedFetch } from "../app/api-version-notice.svelte";
import { sendoUser } from "../app/sendo-user";

/**
 * アカウントの画面（設定、OAuth の許可）が使う sendo の API（docs/decisions/account.md）。
 * sendo にしかないものを扱うので、手元の DB を通さず、画面から core の API の窓口で直接呼ぶ。
 * 同じオリジンの /api（reader Worker が sendo に中継する）に送り、セッションのクッキーが付く。版で断られたら
 * 知らせる（watchedFetch）。手元のユーザーを名乗る（sendoUser。docs/decisions/local-first.md の 6）
 */
export const account = createAccountApi({ baseUrl: "/api/v1", fetch: watchedFetch, ...sendoUser });

/**
 * OAuth の許可の画面で、画面に出したアカウント（userId）を名乗って送る窓口（docs/decisions/account.md の 5）。
 * 許可の画面は手元の DB を使わず、手元のユーザーによらず、/me で確かめて出したアカウントを名乗る。違うと断られたら
 * ApiError（user_mismatch）になる。core に確かめ直しは頼まない（画面が /me を聞き直して、出すアカウントを替える）
 */
export function accountAs(userId: string) {
  return createAccountApi({ baseUrl: "/api/v1", fetch: watchedFetch, userId: () => userId });
}

/** 用途の名前 */
export const PURPOSE_LABELS = {
  reader: "REST API",
  mcp: "MCP client",
} as const;

/** 範囲の説明 */
export function describeScopes(scopes: readonly string[]): string {
  return scopes.includes("write") ? "読み書き（購読や既読などの変更も）" : "読むだけ";
}

/**
 * sendo のセッションが、手元のユーザーと別のユーザーのものだった（別のタブなどでログインし直した）。
 * 操作は送らない。手元のユーザーの切り替えは同期に任せる（docs/decisions/local-first.md の 6）
 */
export class AccountChangedError extends Error {
  constructor() {
    super("sendo のセッションが、手元のユーザーと違う");
    this.name = "AccountChangedError";
  }
}

/**
 * 送る前に確かめたら別のユーザーだった（AccountChangedError）か、名乗った手元のユーザーと違うと断られ、確かめ直したら
 * 手元が別のユーザーに替わっていた（core の account_changed。docs/decisions/local-first.md の 6）。どちらも
 * ログインし直しは促さない（ログインは切れていない）
 */
export function isAccountChanged(error: unknown): boolean {
  return (
    error instanceof AccountChangedError ||
    (error instanceof ApiError && error.code === ACCOUNT_CHANGED)
  );
}

/**
 * 設定の画面で sendo に聞く前に、セッションのユーザーが手元のユーザーと同じかを確かめる。
 * 違えば onChanged（同期を頼む）を呼んで、AccountChangedError を投げる
 */
export async function confirmAccount(
  expected: User | null,
  onChanged: () => void,
  signal?: AbortSignal,
): Promise<void> {
  const current = await account.me(signal);
  if (expected === null || current.id !== expected.id) {
    onChanged();
    throw new AccountChangedError();
  }
}
