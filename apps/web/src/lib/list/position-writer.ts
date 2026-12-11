/**
 * 動かし終えた位置を、少し待ってから履歴の項目に書く（lib/reader/reader-list.svelte.ts の ReaderList の remember。
 * docs/decisions/ui.md の 1）。待っている間に読み込み直されたら、beforeunload で書く。Chromium は、
 * 読み込み直すときに pagehide や visibilitychange の中で書いた履歴の項目を残さない（別のページへ移って
 * 戻るときは残る）が、beforeunload の中で書いたものは残すため。beforeunload を聞くのは待っている間だけに
 * し、書くか待つのをやめたら外す（いつも聞いていると、bfcache に入れないブラウザーがあるおそれがある。
 * lib/app/back-forward-cache.ts）
 */

/** beforeunload を聞ける相手。本番は window */
export interface UnloadTarget {
  addEventListener(type: "beforeunload", listener: () => void): void;
  removeEventListener(type: "beforeunload", listener: () => void): void;
}

export interface PositionWriter {
  /** 動いた。delay の間動かなければ書く（その前に読み込み直されたら、そのときに書く） */
  moved(): void;
  /** 待つのをやめる（書くとき、ほかの道で書いたとき、画面を外すとき） */
  cancel(): void;
}

export function createPositionWriter(
  write: () => void,
  target: UnloadTarget = window,
  delay = 250,
): PositionWriter {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    clearTimeout(timer);
    target.removeEventListener("beforeunload", flush);
  }
  function flush() {
    cancel();
    write();
  }
  return {
    moved() {
      clearTimeout(timer);
      timer = setTimeout(flush, delay);
      target.addEventListener("beforeunload", flush);
    },
    cancel,
  };
}
