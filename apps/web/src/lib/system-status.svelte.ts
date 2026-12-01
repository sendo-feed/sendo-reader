import { isAdminRequired, isAdminUnavailable } from "@sendo-reader/core";

/** 今の状態を読み直す間隔（system.md の 3。sendo が重い集計を使い回す長さと同じ） */
export const STATUS_INTERVAL_MS = 15_000;

/**
 * 画面全体を替える失敗（system.md の 6）。どちらも読み直しても変わらないので、読み直しも止める。
 * admin_required は管理者でない（403）、unavailable は管理者の API のない古い sendo（404）
 */
export type AdminFatal = "admin_required" | "unavailable";

export function adminFatal(error: unknown): AdminFatal | null {
  if (isAdminRequired(error)) return "admin_required";
  if (isAdminUnavailable(error)) return "unavailable";
  return null;
}

/** 見えているか（document.hidden）と、その変わり目。テストで差し替える */
export interface Visibility {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface PollerOptions {
  /**
   * 管理者の API のない古い sendo（404）を受けたときの扱い。fatal は画面全体を替える（今の状態）。hide は
   * その区画だけを出さないと決め、読み直しを止める（健全性の記録。system.md の 7）
   */
  unavailable?: "fatal" | "hide";
}

/**
 * 今の状態（と健全性の直近の記録）を、画面が見えている間だけ、15 秒ごとに読み直す（system.md の 3・6・7）。
 *
 * - 前の読み直しが終わってから、次の 15 秒を数える（同時に 2 つを送らない）
 * - 裏に回ったら、待っているのをやめ、読み直しの途中なら中断する。前に戻ったら、すぐ読み直す
 * - 失敗しても（403 と 404 を除く）15 秒ごとに読み直し続ける。一度出した値は残し、失敗を添える
 * - 403 と 404 では、読み直しを止め、fatal に印を付ける（unavailable を hide にしたら、404 では hidden に印を
 *   付ける）
 */
export class StatusPoller<T> {
  status = $state<T | null>(null);
  /** 最後の読み直しの失敗。届けば null に戻す */
  error = $state<unknown>(null);
  fatal = $state<AdminFatal | null>(null);
  /** 404 を受けて、区画ごと出さないと決めたか（unavailable を hide にしたとき） */
  hidden = $state(false);
  /** 読み直しの途中か */
  loading = $state(false);

  readonly #load: (signal: AbortSignal) => Promise<T>;
  readonly #visibility: Visibility;
  readonly #interval: number;
  readonly #unavailable: "fatal" | "hide";
  #controller: AbortController | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running = false;

  constructor(
    load: (signal: AbortSignal) => Promise<T>,
    visibility: Visibility = document,
    interval = STATUS_INTERVAL_MS,
    options: PollerOptions = {},
  ) {
    this.#load = load;
    this.#visibility = visibility;
    this.#interval = interval;
    this.#unavailable = options.unavailable ?? "fatal";
  }

  /** 読み直しを止めたか（画面全体を替えたか、区画を出さないと決めたか） */
  get #stopped(): boolean {
    return this.fatal !== null || this.hidden;
  }

  /** 読み直しを始める。止める関数を返す（画面を離れるときに呼ぶ） */
  start(): () => void {
    this.#running = true;
    this.#visibility.addEventListener("visibilitychange", this.#onVisibilityChange);
    if (!this.#visibility.hidden) void this.#read();
    return () => {
      this.#running = false;
      this.#visibility.removeEventListener("visibilitychange", this.#onVisibilityChange);
      this.#pause();
    };
  }

  /**
   * 画面のほかの読み込み（グラフなど）で、画面全体を替える失敗（403、404）を受けたとき。今の状態の読み直しも
   * 止め、もう読み直さない（system.md の 6）
   */
  fail(fatal: AdminFatal): void {
    if (this.fatal !== null) return;
    this.fatal = fatal;
    this.#pause();
  }

  /** 待たずに、すぐ読み直す（Retry）。読み直しの途中なら、何もしない */
  retry(): void {
    if (!this.#running || this.#controller !== null || this.#stopped) return;
    this.#clearTimer();
    void this.#read();
  }

  readonly #onVisibilityChange = () => {
    if (this.#visibility.hidden) {
      this.#pause();
      return;
    }
    if (this.#controller === null && !this.#stopped) {
      this.#clearTimer();
      void this.#read();
    }
  };

  /** 待っているのをやめ、読み直しの途中なら中断する */
  #pause(): void {
    this.#clearTimer();
    this.#controller?.abort();
    this.#controller = null;
    this.loading = false;
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  async #read(): Promise<void> {
    const controller = new AbortController();
    this.#controller = controller;
    this.loading = true;
    try {
      const status = await this.#load(controller.signal);
      if (controller.signal.aborted) return;
      this.status = status;
      this.error = null;
    } catch (error) {
      if (controller.signal.aborted) return;
      const fatal = adminFatal(error);
      if (fatal !== null) {
        if (fatal === "unavailable" && this.#unavailable === "hide") this.hidden = true;
        else this.fatal = fatal;
        this.#controller = null;
        this.loading = false;
        return;
      }
      this.error = error;
    }
    this.#controller = null;
    this.loading = false;
    if (this.#running && !this.#visibility.hidden && !this.#stopped) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        void this.#read();
      }, this.#interval);
    }
  }
}
