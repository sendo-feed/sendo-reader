import {
  AdminStatusUpdates,
  ApiError,
  adminStatusUpdatesUrl,
  isAdminRequired,
  isAdminUnavailable,
  type WebSocketLike,
} from "@sendo-reader/core";
import { untrack } from "svelte";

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
  /**
   * 401 で止めたあと（suspend）に、Retry で読めたとき。画面は、もう片方の読み直しと状態の通知を再開する
   * （system.md の 3）
   */
  onResumed?: () => void;
}

/** 1008 のあとの確かめの結果。fatal（403、404）は、画面全体を替えて止めたことを表す */
export type SessionCheck = "ok" | "unauthorized" | "fatal";

/**
 * 今の状態（と健全性の直近の記録）を、画面が見えている間だけ、状態の通知で変わったと知らされたときと、最後に
 * 読み直してから 15 秒たったときに読み直す（system.md の 3・6・7）。
 *
 * - 前の読み直しが終わってから、次の 15 秒を数える（同時に 2 つを送らない）
 * - 知らせ（notify）を読み直しの途中に受けたら、印だけ付け、終わったあとに 1 回だけ読み直す
 * - 1008 のあとの確かめ（check）は、同じ列に乗せる。読み直しの途中なら、その次の 1 回を確かめにする
 * - 裏に回ったら、待っているのをやめ、読み直しの途中なら中断し、知らせの印を捨てる（確かめは残し、前に
 *   戻ったときのすぐの読み直しで確かめる）。前に戻ったら、すぐ読み直す
 * - 失敗しても（403 と 404、確かめで受けた 401 を除く）読み直し続ける。一度出した値は残し、失敗を添える
 * - 403 と 404 では、読み直しを止め、fatal に印を付ける（unavailable を hide にしたら、404 では hidden に印を
 *   付ける）
 * - 確かめで 401 を受けたら、読み直しを止め、signedOut に印を付ける。Retry で読めたら再開する（前に戻った
 *   だけでは再開しない）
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
  /** 1008 のあとの確かめで 401 を受けて、読み直しを止めているか（Retry で読めたら再開する） */
  signedOut = $state(false);

  readonly #load: (signal: AbortSignal) => Promise<T>;
  readonly #visibility: Visibility;
  readonly #interval: number;
  readonly #unavailable: "fatal" | "hide";
  readonly #onResumed: () => void;
  #controller: AbortController | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running = false;
  /** 読み直しの途中に知らせを受けた（終わったあとに 1 回だけ読み直す） */
  #notified = false;
  /** 次の読み直しを、1008 のあとの確かめにする */
  #checkWanted: ((result: SessionCheck) => void) | null = null;
  /** 今の読み直しが、1008 のあとの確かめ */
  #checking: ((result: SessionCheck) => void) | null = null;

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
    this.#onResumed = options.onResumed ?? (() => {});
  }

  /** 読み直しを止めたか（画面全体を替えたか、区画を出さないと決めたか、確かめで 401 を受けたか） */
  get #stopped(): boolean {
    return this.fatal !== null || this.hidden || this.signedOut;
  }

  /** 読み直しを、画面全体を替えて止めたか（403、404） */
  get #halted(): boolean {
    return this.fatal !== null || this.hidden;
  }

  /** 読み直しを始める。止める関数を返す（画面を離れるときに呼ぶ） */
  start(): () => void {
    this.#running = true;
    this.#visibility.addEventListener("visibilitychange", this.#onVisibilityChange);
    // 画面は $effect の中で呼ぶ。読み直しの中で読む状態（signedOut など）を、その effect の依存にしない
    // （依存にすると、401 で止めたときに effect が走り直して、Retry を待たずに読み直してしまう）
    if (!this.#visibility.hidden) untrack(() => void this.#read());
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
    this.#dropCheck("fatal");
  }

  /** 待たずに、すぐ読み直す（Retry）。読み直しの途中なら、何もしない。401 で止めていても読む */
  retry(): void {
    if (!this.#running || this.#controller !== null || this.#halted) return;
    this.#clearTimer();
    void this.#read();
  }

  /**
   * 今の状態が変わったと知らされた（状態の通知。接続が開いたときも）。読み直しの途中なら、終わったあとに 1 回
   * だけ読み直す。見えていないか、止めていれば何もしない
   */
  notify(): void {
    if (!this.#running || this.#visibility.hidden || this.#stopped) return;
    if (this.#controller !== null) {
      this.#notified = true;
      return;
    }
    this.#clearTimer();
    void this.#read();
  }

  /**
   * 1008 のあとの確かめ。今の状態の読み直しと同じ列に乗せ、別の求めを足さない。読み直しの途中なら、その結果は
   * 確かめに使わず、終わったあとの 1 回で確かめる。裏に回っていれば、前に戻ったときのすぐの読み直しで確かめる
   */
  check(done: (result: SessionCheck) => void): void {
    if (this.#halted) {
      done("fatal");
      return;
    }
    this.#checkWanted = done;
    if (!this.#running || this.#visibility.hidden || this.signedOut) return;
    if (this.#controller !== null) return;
    this.#clearTimer();
    void this.#read();
  }

  /**
   * もう片方の読み直しが確かめで 401 を受けた。こちらも読み直しを止め、同じ失敗を出す（Retry で読めたら
   * 再開する）
   */
  suspend(error: unknown): void {
    if (this.#halted || this.signedOut) return;
    this.signedOut = true;
    this.error = error;
    this.#pause();
  }

  /** もう片方の Retry で読めた。401 で止めていたら、すぐ読み直して再開する */
  resume(): void {
    if (!this.signedOut) return;
    this.signedOut = false;
    if (this.#running && !this.#visibility.hidden && this.#controller === null) {
      this.#clearTimer();
      void this.#read();
    }
  }

  #dropCheck(result: SessionCheck): void {
    const pending = this.#checking ?? this.#checkWanted;
    this.#checking = null;
    this.#checkWanted = null;
    pending?.(result);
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

  /**
   * 待っているのをやめ、読み直しの途中なら中断する。知らせの印は捨てる。確かめの途中なら、次の読み直しで
   * 確かめ直す
   */
  #pause(): void {
    this.#clearTimer();
    this.#controller?.abort();
    this.#controller = null;
    this.loading = false;
    this.#notified = false;
    if (this.#checking !== null) {
      this.#checkWanted ??= this.#checking;
      this.#checking = null;
    }
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  async #read(): Promise<void> {
    const controller = new AbortController();
    this.#controller = controller;
    this.loading = true;
    this.#notified = false;
    const checking = this.#checkWanted;
    this.#checkWanted = null;
    this.#checking = checking;
    let checked: SessionCheck = "ok";
    try {
      const status = await this.#load(controller.signal);
      if (controller.signal.aborted) return;
      this.status = status;
      this.error = null;
      // 401 で止めていたら再開する。もう片方の Retry で先に再開していれば（signedOut が戻っていれば）、
      // もう一度は再開しない
      if (this.signedOut) {
        this.signedOut = false;
        this.#onResumed();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const fatal = adminFatal(error);
      if (fatal !== null) {
        if (fatal === "unavailable" && this.#unavailable === "hide") this.hidden = true;
        else this.fatal = fatal;
        this.#controller = null;
        this.loading = false;
        this.#notified = false;
        this.#dropCheck("fatal");
        return;
      }
      this.error = error;
      if (checking !== null && isUnauthorized(error)) {
        this.signedOut = true;
        checked = "unauthorized";
      }
    }
    this.#controller = null;
    this.loading = false;
    if (checking !== null) {
      this.#checking = null;
      checking(checked);
    }
    if (this.signedOut) {
      this.#notified = false;
      this.#checkWanted = null;
      return;
    }
    if (!this.#running || this.#visibility.hidden || this.#stopped) return;
    if (this.#notified || this.#checkWanted !== null) {
      // 読み直しの途中に届いた知らせ（と確かめ）は、終わったあとの 1 回にまとめる
      void this.#read();
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#read();
    }, this.#interval);
  }
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.kind === "unauthorized";
}

/**
 * System の画面の、状態の通知の受け方（system.md の 3）。画面を出していて、ページが見えている間だけ、同じ
 * オリジンの /api/v1/admin/status/updates につなぎ、知らせを受けたら今の状態と Recent issues を読み直す。
 * 接続と閉じるコードごとの動きは core（AdminStatusUpdates）で、ここはいつつなぐか・閉じるかと、読み直しの
 * 求めのまとめ方（StatusPoller）を決める。
 */
export class StatusUpdatesConnection {
  readonly #status: StatusPoller<unknown>;
  readonly #health: StatusPoller<unknown>;
  readonly #visibility: Visibility;
  readonly #updates: AdminStatusUpdates;

  constructor(
    status: StatusPoller<unknown>,
    health: StatusPoller<unknown>,
    options: {
      visibility?: Visibility;
      connect?: () => WebSocketLike;
      updates?: (options: {
        connect: () => WebSocketLike;
        onChanged: () => void;
        checkSession: () => void;
      }) => AdminStatusUpdates;
    } = {},
  ) {
    this.#status = status;
    this.#health = health;
    this.#visibility = options.visibility ?? document;
    const connect =
      options.connect ??
      (() =>
        new WebSocket(adminStatusUpdatesUrl("/api/v1", location.href)) as unknown as WebSocketLike);
    const create = options.updates ?? ((o) => new AdminStatusUpdates(o));
    this.#updates = create({
      connect,
      onChanged: () => {
        this.#status.notify();
        this.#health.notify();
      },
      checkSession: () => {
        this.#status.check((result) => {
          if (result === "fatal") {
            this.#updates.stop();
            return;
          }
          if (result === "unauthorized") this.#health.suspend(this.#status.error);
          this.#updates.sessionChecked(result);
        });
      },
    });
  }

  /** 401 で止めたあと、どちらかの区画の Retry で読めた。もう片方も再開し、すぐつなぎ直す */
  resumed(): void {
    this.#status.resume();
    this.#health.resume();
    this.#updates.restart();
  }

  /** 403 か 404 で読み直しを止めた。もうつながない */
  stop(): void {
    this.#updates.stop();
  }

  /** つなぎ始める。止める関数を返す（画面を離れるときに呼ぶ） */
  start(): () => void {
    this.#visibility.addEventListener("visibilitychange", this.#onVisibilityChange);
    if (!this.#visibility.hidden) this.#updates.resume();
    return () => {
      this.#visibility.removeEventListener("visibilitychange", this.#onVisibilityChange);
      this.#updates.stop();
    };
  }

  readonly #onVisibilityChange = () => {
    if (this.#visibility.hidden) this.#updates.pause();
    else this.#updates.resume();
  };
}
