import {
  ACCOUNT_CHANGED,
  ApiError,
  type ApiErrorKind,
  type ApiVersionRefusal,
  apiVersionRefusal,
} from "../api/errors";
import type { User } from "../models";
import type { ReaderCore } from "../reader";
import { rejectionNoticeOf } from "./ops";

/** 同期の様子。画面の「オフライン」「未送信 N 件」などの表示に使う */
export interface SyncStatus {
  signedIn: boolean;
  /** 手元に置いた、ログインしたユーザー */
  user: User | null;
  syncing: boolean;
  /** 最後に同期できた時刻 */
  lastSyncedAt: number | null;
  /** 最後の同期の失敗の種類（成功したら null） */
  error: ApiErrorKind | null;
  /**
   * sendo に版が合わないと断られて、操作キューと同期を止めている向き（止めていなければ null。
   * docs/decisions/local-first.md の 7）。次に同期が通るか、ログアウトするまで残す（その間に届かなく
   * なっても、版がそろったかは分からないので消さない）
   */
  apiVersion: ApiVersionRefusal | null;
  /** 同期で確定していない操作の数 */
  pending: number;
  /** ログアウトを sendo に送れていない（送り直している） */
  logoutPending: boolean;
  /** Sendo が受け付けなかった保存操作の理由 */
  savedPageError: "limit" | "rejected" | null;
  workspaceError?:
    | "not_empty"
    | "exists"
    | "is_default"
    | "default_target_missing"
    | "rejected"
    | null;
}

export interface SchedulerOptions {
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  onStatus?: (status: SyncStatus) => void;
}

/** 何もなくても同期する間隔 */
export const PERIODIC_SYNC_MS = 5 * 60 * 1000;
/** 書き込みのあと、まとめて送るまで待つ時間 */
export const WRITE_DEBOUNCE_MS = 500;
/**
 * sendo の通知を受けてから同期するまで待つ時間。続けて届いた知らせや、自分の書き込みのあとの同期と
 * まとめる。sendo が利用者ごとに 1 秒まとめて送るので、長く待たない（docs/decisions/local-first.md の 3）
 */
export const NOTIFY_DEBOUNCE_MS = 300;
/** 届かなかったときに、次に試すまでの時間（失敗が続くほど延ばす） */
export const RETRY_DELAYS_MS = [5_000, 15_000, 60_000, PERIODIC_SYNC_MS] as const;

/**
 * いつ同期するかを決める（プラットフォームによらない）。
 *
 * - 起動したら、すぐ同期する
 * - 書き込んだら、少し待ってから送る（続けて操作したときに、まとめて送れるように）
 * - 何もなくても、一定の間隔で同期する
 * - sendo の通知（sync/updates.ts）を受けたら、少し待ってから同期する
 * - 届かなかったら、間隔を延ばしながらやり直す。オンラインに戻ったら、すぐ試す
 * - 版が合わないと断られたら（docs/decisions/local-first.md の 7）、止めた向きを様子に出し、書き込んだ
 *   あとには送らない。待っても版は合わないので、短い間隔ではやり直さず、一定の間隔（PERIODIC_SYNC_MS）と、
 *   ほかの同期の時機（起動、オンラインに戻ったとき、sendo の通知など）に試す。通れば止めた向きを消す
 * - 名乗ったユーザーと違うと断られ、確かめ直したら同じユーザーだったら（user_mismatch。docs/decisions/local-first.md
 *   の 6。断られたあとで元のユーザーに戻った、など）、同期の失敗として出し、残した操作は次の時機（届かなかった
 *   ときと同じ間隔）に送る。同じユーザーなのに続けて断られたら（名乗る値の不具合など）、版の断りと同じく止める
 *   （書き込んだあとには送らず、一定の間隔とほかの同期の時機に試す）。通るか、ログアウトするか、ユーザーが
 *   替わるまで止めておく。確かめ直したら別のユーザーだったときは、同期の中で新しい
 *   ユーザーで同期し直す（reader/sync.ts）。それでもまた替わったら、間隔を延ばしながらやり直す
 * - セッションが切れたら止め、ログインし直すまで待つ
 * - ログインしていなければ、送れていないログアウトだけを送る。届かなければ、間隔を延ばしながら
 *   送り直す
 */
export class SyncScheduler {
  readonly #core: ReaderCore;
  readonly #now: () => number;
  readonly #setTimeout: (fn: () => void, ms: number) => unknown;
  readonly #clearTimeout: (handle: unknown) => void;
  readonly #onStatus: (status: SyncStatus) => void;
  readonly #offReject: () => void;
  readonly #offRefusal: () => void;

  /** 次の同期の予定。write は、書き込みのあとの送信（requestSoon）だけのための予定か */
  #timer: { handle: unknown; at: number; write: boolean } | null = null;
  #running: Promise<void> | null = null;
  /** 走っている間に、もう一度同期してほしいと頼まれた */
  #again = false;
  /** 走っている間に頼まれたのが、書き込みのあとの送信だけか */
  #againWriteOnly = false;
  #failures = 0;
  #stopped = false;
  /**
   * 名乗ったユーザーと違うと断られ、確かめ直しても同じユーザーだった、続けての回数と、そのユーザー
   * （docs/decisions/local-first.md の 6）。2 回続いたら止める。次に同期が通るか、ほかの失敗が挟まるか、
   * ログアウトするか、ユーザーが替わったら数え直す
   */
  #userMismatch: { userId: string; count: number } | null = null;
  #status: SyncStatus;

  constructor(core: ReaderCore, options: SchedulerOptions = {}) {
    this.#core = core;
    this.#now = options.now ?? Date.now;
    this.#setTimeout = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.#clearTimeout =
      options.clearTimeout ??
      ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#onStatus = options.onStatus ?? (() => {});
    this.#status = {
      signedIn: core.isSignedIn(),
      user: core.currentUser(),
      syncing: false,
      lastSyncedAt: null,
      error: null,
      apiVersion: null,
      pending: 0,
      logoutPending: false,
      savedPageError: null,
    };
    // 同期の外で送ったもの（タグの補い、本文の先読み、記事を開いたときの本文）が版で断られたら、同期と同じく
    // 止める（docs/decisions/local-first.md の 7）
    this.#offRefusal = core.onApiVersionRefusal((refusal) => {
      if (!core.isSignedIn()) return;
      this.#update({ error: "api_version", apiVersion: refusal });
      this.#waitAfterRefusal();
    });
    // どの失敗として出すかは、操作の表（operations/ の rejectionNotice）で決める
    this.#offReject = core.onReject(({ op, error }) => {
      const notice = rejectionNoticeOf(op);
      if (notice === "workspace") {
        let workspaceError: SyncStatus["workspaceError"] = "rejected";
        if (error.code === "workspace_not_empty") workspaceError = "not_empty";
        if (error.code === "workspace_exists") workspaceError = "exists";
        if (error.code === "workspace_is_default") workspaceError = "is_default";
        if (op.kind === "setDefaultWorkspace" && error.kind === "not_found") {
          workspaceError = "default_target_missing";
        }
        this.#update({ user: core.currentUser(), workspaceError });
        return;
      }
      if (notice !== "savedPage") return;
      const savedPageError = error.code === "saved_limit_reached" ? "limit" : "rejected";
      this.#update({ user: core.currentUser(), savedPageError });
    });
  }

  get status(): SyncStatus {
    return { ...this.#status };
  }

  /** すぐ同期する（起動したとき、オンラインに戻ったとき、ログインしたとき、画面で頼まれたとき） */
  requestNow(): void {
    this.#failures = 0;
    this.#schedule(0);
  }

  /**
   * 少し待ってから同期する（書き込んだあと）。版が合わないか、名乗ったユーザーと違うと断られて止めている間は
   * 送らず、次の同期の時機を待つ（積んだ操作の数だけ出し直す）
   */
  requestSoon(savedPageChanged = false, workspaceChanged = false): void {
    if (savedPageChanged) this.#update({ savedPageError: null });
    if (workspaceChanged && this.#status.workspaceError != null)
      this.#update({ workspaceError: null });
    if (this.#status.apiVersion === null && !this.#haltedByUserMismatch()) {
      this.#schedule(WRITE_DEBOUNCE_MS, true);
    }
    void this.#refreshPending();
  }

  /** sendo の通知を受けたとき。少し待ってから同期する（続けて届いた知らせとまとめる） */
  requestNotified(): void {
    this.#schedule(NOTIFY_DEBOUNCE_MS);
  }

  /**
   * 今すぐ同期し、終わるまで待つ（画面で「今すぐ同期」を押したとき）。走っている同期があれば
   * その終わりを待ってから、もう一度最初から回す（走っている同期は、そのあとに積んだ操作を
   * 送らないことがあるため）。
   */
  async syncNow(): Promise<void> {
    this.#failures = 0;
    if (this.#running !== null) await this.#running.catch(() => undefined);
    this.#cancelTimer();
    this.#again = false;
    await this.#run();
  }

  stop(): void {
    this.#stopped = true;
    this.#cancelTimer();
    this.#offReject();
    this.#offRefusal();
  }

  #schedule(delayMs: number, write = false): void {
    if (this.#stopped) return;
    const at = this.#now() + delayMs;
    // すでに、それより早く予定していれば変えない（書き込みのほかにも頼まれたことは覚える）
    if (this.#timer !== null && this.#timer.at <= at) {
      if (!write) this.#timer.write = false;
      return;
    }
    this.#cancelTimer();
    const handle = this.#setTimeout(() => {
      const fromWrite = this.#timer?.write ?? false;
      this.#timer = null;
      void this.#run(fromWrite);
    }, delayMs);
    this.#timer = { handle, at, write };
  }

  #cancelTimer(): void {
    if (this.#timer === null) return;
    this.#clearTimeout(this.#timer.handle);
    this.#timer = null;
  }

  #run(fromWrite = false): Promise<void> {
    if (this.#running !== null) {
      // 走っている同期は、そのあとに積んだ操作を送らないことがある。終わったらもう一度回す
      this.#againWriteOnly = this.#again ? this.#againWriteOnly && fromWrite : fromWrite;
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#runOnce().finally(() => {
      this.#running = null;
      if (this.#again) {
        this.#again = false;
        this.#schedule(0);
      }
    });
    return this.#running;
  }

  async #runOnce(): Promise<void> {
    if (!this.#core.isSignedIn()) {
      this.#userMismatch = null;
      this.#update({
        signedIn: false,
        user: null,
        syncing: false,
        error: null,
        // ログアウトで手元を消したので、止めた向きも消す（ログアウトの送り直しは、下で続ける）
        apiVersion: null,
        savedPageError: null,
      });
      // ログアウトを sendo に送れていなければ送る。届かなければ、間隔を延ばしながら送り直す
      // （docs/decisions/local-first.md の 6。オンラインに戻ったときは、すぐ試す）
      const sent = await this.#core.sendPendingSignOut();
      this.#update({ logoutPending: !sent });
      if (sent) {
        this.#failures = 0;
      } else {
        this.#retryLater();
      }
      // ログアウトで消えた操作の数も、画面から消す
      await this.#refreshPending();
      return;
    }
    this.#update({
      signedIn: true,
      user: this.#core.currentUser(),
      syncing: true,
      logoutPending: false,
    });
    try {
      await this.#core.sync();
      this.#failures = 0;
      this.#userMismatch = null;
      this.#update({ syncing: false, lastSyncedAt: this.#now(), error: null, apiVersion: null });
      this.#schedule(PERIODIC_SYNC_MS);
    } catch (error) {
      const accountChanged =
        error instanceof ApiError && error.code === ACCOUNT_CHANGED && this.#core.isSignedIn();
      // 確かめ直すたびに別のユーザーだった（同期し直す間にも替わった）なら、ログインし直しを促さない
      const kind = accountChanged ? "user_mismatch" : error instanceof ApiError ? error.kind : null;
      const refusal = apiVersionRefusal(error);
      const mismatch = kind === "user_mismatch" && !accountChanged;
      // 続けて断られたかを数える（ほかの失敗が挟まったら数え直す）
      if (mismatch) this.#countUserMismatch();
      else this.#userMismatch = null;
      const halted = mismatch && this.#haltedByUserMismatch();
      this.#update({
        syncing: false,
        error: kind ?? "server",
        ...(refusal !== null && { apiVersion: refusal }),
      });
      if (refusal !== null || halted) {
        this.#waitAfterRefusal();
      } else if (kind === "unauthorized") {
        // セッションが切れた。ログインし直すまで止める（requestNow で再開する）
        this.#cancelTimer();
      } else {
        if (kind === null) console.error("同期で予期しない失敗", error);
        this.#retryLater();
      }
    } finally {
      await this.#refreshPending();
    }
  }

  /**
   * 版が合わないか、名乗ったユーザーと違うと断られたあと。待っても版は合わないので、間隔を延ばしながらのやり直しはせず、一定の間隔で
   * 試す。断られる前に入った、書き込みのあとの送信だけのための予定も取り消す。ほかの同期の時機（通知の接続が
   * つながった、オンラインに戻ったなど）に頼まれた予定は残す（sendo を上げてつなぎ直したら、すぐ続きを送る）
   */
  #waitAfterRefusal(): void {
    this.#failures = 0;
    if (this.#again && this.#againWriteOnly) this.#again = false;
    if (this.#timer?.write === true) this.#cancelTimer();
    this.#schedule(PERIODIC_SYNC_MS);
  }

  /** 同じユーザーなのに名乗りで断られた回数を数える（ユーザーが替わっていれば数え直す） */
  #countUserMismatch(): void {
    const userId = this.#core.currentUser()?.id ?? null;
    if (userId === null) return;
    this.#userMismatch =
      this.#userMismatch?.userId === userId
        ? { userId, count: this.#userMismatch.count + 1 }
        : { userId, count: 1 };
  }

  /** 同じユーザーなのに続けて名乗りで断られて、止めているか（ユーザーが替わっていれば止めない） */
  #haltedByUserMismatch(): boolean {
    return (
      this.#userMismatch !== null &&
      this.#userMismatch.count >= 2 &&
      this.#userMismatch.userId === this.#core.currentUser()?.id
    );
  }

  /** 失敗が続くほど間隔を延ばして、やり直しを予定する */
  #retryLater(): void {
    const delay = RETRY_DELAYS_MS[Math.min(this.#failures, RETRY_DELAYS_MS.length - 1)];
    this.#failures += 1;
    this.#schedule(delay ?? PERIODIC_SYNC_MS);
  }

  async #refreshPending(): Promise<void> {
    try {
      this.#update({
        pending: await this.#core.countPending(),
        signedIn: this.#core.isSignedIn(),
        user: this.#core.currentUser(),
      });
    } catch {
      // 数えられなくても同期は続ける
    }
  }

  #update(patch: Partial<SyncStatus>): void {
    const next = { ...this.#status, ...patch };
    if (next.user?.id !== this.#status.user?.id) {
      if (patch.savedPageError === undefined) next.savedPageError = null;
      if (patch.workspaceError === undefined) delete next.workspaceError;
    }
    const changed = (Object.keys({ ...this.#status, ...next }) as (keyof SyncStatus)[]).some(
      (key) =>
        key === "user" ? !sameUser(next.user, this.#status.user) : next[key] !== this.#status[key],
    );
    this.#status = next;
    if (changed) this.#onStatus({ ...next });
  }
}

function sameUser(a: User | null, b: User | null): boolean {
  return a === null || b === null ? a === b : a.id === b.id && a.email === b.email;
}
