/**
 * 画面のスレッドから sendo に送る求め（アカウント、System、記事の PDF の窓口）で名乗る手元のユーザーと、違うと
 * 断られたときの確かめ直し（docs/decisions/local-first.md の 6）。
 *
 * - 名乗るのは、画面が知っている手元のユーザー（ReaderState の user）。手元にユーザーがない間（起動したばかり、
 *   ログアウトのあと、OAuth の許可の画面）は名乗らない
 * - 断られたら（user_mismatch）、代表のタブのワーカーに確かめ直しを頼む（reconfirmUser）。手元を消して替えたら、
 *   core の窓口が account_changed の失敗にする。同じユーザーだったときや確かめ直せなかったときは、その失敗になる
 *
 * 起動で connect するまでは、名乗らず、確かめ直しも頼まない。
 *
 * 手元のユーザーは、送るときに追わずに読む（untrack）。画面の $effect の中で窓口を呼ぶと、そうしないと
 * effect が手元のユーザーの状態に結び付き、同期の様子が届くたびに読み直してしまう
 */
import { untrack } from "svelte";

export interface SendoUserSource {
  /** 手元のユーザーの ID（なければ null） */
  userId(): string | null;
  /** 代表に確かめ直しを頼む。確かめ直したあとの手元のユーザーが userId でなければ true */
  reconfirm(userId: string): Promise<boolean>;
}

let source: SendoUserSource | null = null;

/** 起動したときに、画面の状態とつなぐ */
export function connectSendoUser(next: SendoUserSource): void {
  source = next;
}

/** 画面のスレッドの窓口（createAccountApi など）に渡す、名乗りと確かめ直し */
export const sendoUser = {
  userId: (): string | null => untrack(() => source?.userId() ?? null),
  onUserMismatch: (userId: string): Promise<boolean> =>
    source === null ? Promise.resolve(false) : source.reconfirm(userId),
};
