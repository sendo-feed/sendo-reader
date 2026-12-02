import type { WebSocketLike } from "./sync/updates";

/**
 * sendo の今の状態の通知（WebSocket の /api/v1/admin/status/updates）の接続と、閉じるコードごとの動き
 * （docs/decisions/system.md の 3。決まりは sendo の docs/decisions/system-status.md の 15 と sync.md の 9、
 * OpenAPI の /admin/status/updates の説明が正）。System の画面のページが持つ。同期の通知（ワーカーの
 * SyncUpdates）とは別の接続にし、混ぜない。
 *
 * いつつなぐか（画面を出していて、見えている間）と、知らせで読み直す求めのまとめ方は、画面が決める。ここは
 * 次だけを受け持つ。
 *
 * - 接続が開いたときと、{"type":"status_changed"} を受けたときに onChanged を呼ぶ
 * - 1001（sendo が止まる、入れ替わる）：数秒待ってつなぎ直す
 * - 1008（セッションが切れたか、管理者でなくなった）：すぐにはつなぎ直さず、checkSession で確かめを頼む。
 *   画面が sessionChecked で結果を返すまでつながない。読めた（または一時的に読めなかった）なら、間を延ばし
 *   ながらつなぎ直す。401 なら restart まで止まる（403 と 404 は、画面が stop で止める）
 * - 1013（接続の数の上限）：1 分以上待ってつなぎ直す
 * - そのほか（1006 など。101 を返す前に断られたときも、ブラウザーからは 1006 に見える）：2 秒から倍々に、
 *   最大 5 分の間でつなぎ直す。間を初めに戻すのは、60 秒以上つながっていた接続が切れたときだけ
 * - pause（裏に回った）で接続を閉じ、つなぎ直しの待ちを止める。延ばした間と待ちの終わる時刻は覚え、
 *   resume（前に戻った）で、終わる時刻を過ぎていればすぐ、過ぎていなければその時刻につなぐ
 * - 古い sendo（入口がない）は 1006 と同じに扱い、対応しているかを別の API で問い合わせない
 * - こちらからはメッセージを送らない
 */

export interface AdminStatusUpdatesOptions {
  /** 通知の入口につなぐ。投げたら、つながらなかったものとして扱う */
  connect: () => WebSocketLike;
  /** 接続が開いたときと、今の状態が変わったと知らされたとき。画面が今の状態と Recent issues を読み直す */
  onChanged: () => void;
  /** 1008 のあと、セッションを確かめるために今の状態を 1 回読み直してもらう。結果は sessionChecked で返す */
  checkSession: () => void;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /** 0 以上 1 未満。つなぎ直す時刻をずらす */
  random?: () => number;
}

/** 1006 などのあとの、つなぎ直すまでの最初の間（倍々に延ばす） */
export const ADMIN_UPDATES_FIRST_DELAY_MS = 2_000;
/** 1006 などのあとの、つなぎ直すまでの最大の間 */
export const ADMIN_UPDATES_MAX_DELAY_MS = 300_000;
/** 1001（sendo が止まる、入れ替わる）のあと、つなぎ直すまでの間 */
export const ADMIN_UPDATES_GOING_AWAY_DELAY_MS = 3_000;
/** 1013（接続の数の上限）のあと、つなぎ直すまでの最短の間 */
export const ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS = 60_000;
/** この時間より長く開いていた接続が切れたら、つなぎ直しの間を最初に戻す（同期の通知と同じ） */
export const ADMIN_UPDATES_STABLE_CONNECTION_MS = 60_000;

const NORMAL_CLOSURE = 1000;
const GOING_AWAY = 1001;
const POLICY_VIOLATION = 1008;
const TRY_AGAIN_LATER = 1013;

export class AdminStatusUpdates {
  readonly #connect: () => WebSocketLike;
  readonly #onChanged: () => void;
  readonly #checkSession: () => void;
  readonly #now: () => number;
  readonly #setTimeout: (fn: () => void, ms: number) => unknown;
  readonly #clearTimeout: (handle: unknown) => void;
  readonly #random: () => number;

  #socket: WebSocketLike | null = null;
  /** 今の接続が開いた時刻（開く前は null） */
  #openedAt: number | null = null;
  #timer: unknown = null;
  /** つなぎ直しの待ちの終わる時刻。裏に回っても覚えておく */
  #reconnectAt: number | null = null;
  /** 続けてつながらなかった回数（延ばす間を決める） */
  #failures = 0;
  /** 見えていて、つないでよい（resume から pause まで） */
  #active = false;
  /** 1008 のあと、画面の確かめの結果を待っている */
  #checking = false;
  /** 1008 のあとの確かめで 401 を受けて止めた（restart で再開する） */
  #halted = false;
  /** もうつながない（画面を離れた、403 か 404 で読み直しを止めた） */
  #stopped = false;

  constructor(options: AdminStatusUpdatesOptions) {
    this.#connect = options.connect;
    this.#onChanged = options.onChanged;
    this.#checkSession = options.checkSession;
    this.#now = options.now ?? Date.now;
    this.#setTimeout = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.#clearTimeout =
      options.clearTimeout ??
      ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#random = options.random ?? Math.random;
  }

  /** つないでいるか（開いているか） */
  get connected(): boolean {
    return this.#socket !== null && this.#openedAt !== null;
  }

  /**
   * 見えている間だけつなぐ。待ちの終わる時刻を過ぎていればすぐ、過ぎていなければその時刻につなぐ。1008 の
   * 確かめを待っている間と、401 で止めている間はつながない
   */
  resume(): void {
    if (this.#stopped || this.#active) return;
    this.#active = true;
    if (this.#halted || this.#checking || this.#socket !== null) return;
    const reconnectAt = this.#reconnectAt;
    if (reconnectAt !== null && reconnectAt > this.#now()) {
      this.#schedule(reconnectAt - this.#now());
      return;
    }
    this.#reconnectAt = null;
    this.#open();
  }

  /** 裏に回った。接続を閉じ、つなぎ直しの待ちを止める（延ばした間と待ちの終わる時刻は覚えておく） */
  pause(): void {
    this.#active = false;
    this.#cancelTimer();
    this.#drop();
  }

  /**
   * 1008 のあとの確かめの結果。unauthorized（401）なら、restart まで止める。そうでなければ（読めた、または
   * オフラインや sendo の一時的な失敗で読めなかった）、間を延ばしながらつなぎ直す
   */
  sessionChecked(result: "ok" | "unauthorized"): void {
    if (!this.#checking || this.#stopped) return;
    this.#checking = false;
    if (result === "unauthorized") {
      this.#halted = true;
      return;
    }
    this.#reconnectLater(this.#backoff(), ADMIN_UPDATES_MAX_DELAY_MS);
  }

  /**
   * 401 で止めたあと、読めた（区画の Retry）。待ちと延ばした間を捨て、すぐつなぎ直す（見えていれば）
   */
  restart(): void {
    if (this.#stopped) return;
    this.#halted = false;
    this.#checking = false;
    this.#failures = 0;
    this.#reconnectAt = null;
    this.#cancelTimer();
    this.#drop();
    if (this.#active) this.#open();
  }

  /** もうつながない（画面を離れた、403 か 404 で読み直しを止めた） */
  stop(): void {
    this.#stopped = true;
    this.#active = false;
    this.#checking = false;
    this.#cancelTimer();
    this.#drop();
  }

  #open(): void {
    if (this.#stopped || !this.#active || this.#halted || this.#checking) return;
    if (this.#socket !== null) return;
    let socket: WebSocketLike;
    try {
      socket = this.#connect();
    } catch (error) {
      console.warn("今の状態の通知につなげなかった", error);
      this.#reconnectLater(this.#backoff(), ADMIN_UPDATES_MAX_DELAY_MS);
      return;
    }
    this.#socket = socket;
    this.#openedAt = null;
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      this.#openedAt = this.#now();
      // 閉じていた間の変化を拾う
      this.#onChanged();
    };
    socket.onmessage = (event) => {
      if (this.#socket !== socket) return;
      if (isStatusChanged(event.data)) this.#onChanged();
    };
    // 失敗の中身は close のコードで分ける（error のあとには、かならず close が来る）
    socket.onerror = () => {};
    socket.onclose = (event) => {
      if (this.#socket !== socket) return;
      this.#closed(event.code);
    };
  }

  #closed(code: number): void {
    this.#forget();
    if (this.#stopped) return;
    switch (code) {
      case GOING_AWAY:
        this.#reconnectLater(ADMIN_UPDATES_GOING_AWAY_DELAY_MS);
        return;
      case POLICY_VIOLATION:
        this.#cancelTimer();
        this.#reconnectAt = null;
        this.#checking = true;
        this.#checkSession();
        return;
      case TRY_AGAIN_LATER:
        this.#reconnectLater(Math.max(ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS, this.#backoff()));
        return;
      default:
        this.#reconnectLater(this.#backoff(), ADMIN_UPDATES_MAX_DELAY_MS);
    }
  }

  /** 失敗が続くほど倍々に延ばした間（最大 5 分）。呼ぶたびに失敗を数える */
  #backoff(): number {
    const delay = Math.min(
      ADMIN_UPDATES_FIRST_DELAY_MS * 2 ** Math.min(this.#failures, 30),
      ADMIN_UPDATES_MAX_DELAY_MS,
    );
    this.#failures += 1;
    return delay;
  }

  #reconnectLater(delayMs: number, maxMs = Number.POSITIVE_INFINITY): void {
    this.#cancelTimer();
    // 一斉につなぎ直さないように、少し（最大 25%）ずらす
    const jittered = Math.min(Math.round(delayMs * (1 + this.#random() * 0.25)), maxMs);
    this.#reconnectAt = this.#now() + jittered;
    if (this.#active) this.#schedule(jittered);
  }

  #schedule(delayMs: number): void {
    this.#cancelTimer();
    this.#timer = this.#setTimeout(() => {
      this.#timer = null;
      this.#reconnectAt = null;
      this.#open();
    }, delayMs);
  }

  #cancelTimer(): void {
    if (this.#timer === null) return;
    this.#clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** 今の接続を忘れる。60 秒以上開いていたら、延ばした間を初めに戻す */
  #forget(): void {
    const openedAt = this.#openedAt;
    this.#socket = null;
    this.#openedAt = null;
    if (openedAt !== null && this.#now() - openedAt >= ADMIN_UPDATES_STABLE_CONNECTION_MS) {
      this.#failures = 0;
    }
  }

  /** 今の接続を、つなぎ直さずに閉じる */
  #drop(): void {
    const socket = this.#socket;
    this.#forget();
    if (socket === null) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close(NORMAL_CLOSURE);
    } catch {
      // 開く前に閉じても、閉じたことにする
    }
  }
}

/** sendo の {"type":"status_changed"} か。知らない形は無視する（あとで種類が増えても止めない） */
function isStatusChanged(data: unknown): boolean {
  if (typeof data !== "string") return false;
  try {
    const message: unknown = JSON.parse(data);
    return (
      typeof message === "object" &&
      message !== null &&
      (message as { type?: unknown }).type === "status_changed"
    );
  } catch {
    return false;
  }
}

/** sendo の API の入口（例："/api/v1"）から、今の状態の通知の入口の URL（ws: ／ wss:）を作る */
export function adminStatusUpdatesUrl(baseUrl: string, location: string): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/admin/status/updates`, location);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}
