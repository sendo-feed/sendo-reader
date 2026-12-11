/** 画面の下に少しの間出す知らせ。undo があれば「取り消す」を出す */
export interface ToastMessage {
  message: string;
  undo: string[] | null;
  /** 一覧の終わりから既読にしたときは、取り消したあとも同じ一覧を読み直す */
  reloadKey: string | null;
}

/**
 * 画面の下に少しの間出す知らせ（Reader.svelte）。取り消せる知らせは 10 秒、ほかは 4 秒出し、薄くしてから
 * 消す（動きを減らす設定なら、すぐ消す）。新しい知らせは、前の知らせに替えて出す
 */
export class Toast {
  current = $state<ToastMessage | null>(null);
  /** 知らせを消している最中（薄くしてから消す） */
  leaving = $state(false);
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #reducedMotion: () => boolean;

  /** reducedMotion：動きを減らす設定か（本番は layout.svelte.ts の reducedMotion） */
  constructor(reducedMotion: () => boolean) {
    this.#reducedMotion = reducedMotion;
  }

  show(message: string, undo: string[] | null = null, reloadKey: string | null = null): void {
    clearTimeout(this.#timer);
    this.current = { message, undo, reloadKey };
    this.leaving = false;
    this.#timer = setTimeout(() => this.#hide(), undo === null ? 4000 : 10_000);
  }

  /** すぐ消す（ワークスペースやユーザーが替わったとき） */
  clear(): void {
    clearTimeout(this.#timer);
    this.current = null;
  }

  #hide(): void {
    if (this.#reducedMotion()) {
      this.current = null;
      return;
    }
    this.leaving = true;
    this.#timer = setTimeout(() => {
      this.current = null;
      this.leaving = false;
    }, 200);
  }
}
