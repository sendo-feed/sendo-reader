/**
 * 手元で作ったフォルダの ID から、まとめた先（sendo にあった、同じ名前のフォルダ）の ID への対応。画面が、まとめる
 * 前の ID を持ったままでも使えるようにする。ReaderCore が 1 つだけ作り、書き込み（./feed-writes.ts）と購読に渡す。
 *
 * 対応は、開いたときに手元の DB（sync/ops.ts の getFolderIdRemaps。./open.ts）から読んで渡してもらい、送ってまとめた
 * とき（push の onRemap）に足す。ログアウトとユーザーの切り替えで消す（onSessionEnd）。
 */
import type { CoreContext } from "./context";

export class FolderIdRemaps {
  readonly #remaps = new Map<string, string>();

  constructor(ctx: CoreContext, stored: Readonly<Record<string, string>> = {}) {
    for (const [from, to] of Object.entries(stored)) this.#remaps.set(from, to);
    ctx.onSessionEnd(() => this.#remaps.clear());
  }

  /** 送ってまとめた（from を to にまとめた）ことを覚える */
  remember(from: string, to: string): void {
    this.#remaps.set(from, to);
  }

  /** まとめた先の ID（まとめていなければ、そのまま） */
  resolve(folderId: string): string {
    return this.#remaps.get(folderId) ?? folderId;
  }
}
