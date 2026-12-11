/**
 * CoreContext：ReaderCore と、ReaderCore から分けた先（packages/core/src/reader/ の下のファイル）が共有する入れ物。
 * ReaderCore が 1 つだけ作り、分けた先に渡す。
 *
 * 入れ物に置くもの（ここにだけ置き、ほかのクラスに写さない）：
 * - 手元の DB（db）、sendo の API（api）、時計（now）
 * - ログインしている人（user）と、今のログインの中断の合図（session）。ログアウトやログインのし直しで
 *   beginSession が合図を中断し、新しい合図に替える
 * - sendo とのやり取りを 1 本に並べる列（exclusive）と、通信が要る操作の区切り（openBarrier、closeBarrier、
 *   pushLimit）、通信が要る操作が応答を受けて積んだ操作の印（isOnlineOp）、最後に積んだ操作の番号（lastOpId）。
 *   区切りと印は入れ物の中にだけ持ち、分けた先はこの口を通して読み書きする
 * - 操作を手元に反映して積む口（enqueue。すべての書き込みはここを通す）
 * - 変更の通知（onChange、emit）と、操作を断られた知らせ（onReject、emitRejection）
 * - 同期の外で送ったもの（裏で動く処理、記事を開いたときの本文）が、版が合わないと断られた知らせ
 *   （onApiVersionRefusal、noteApiVersionRefusal。docs/decisions/local-first.md の 7）
 *
 * 分けた先が守る決まり：
 * - ユーザーやセッションを自分のフィールドに覚えない（User、AbortController、AbortSignal を持つフィールドを
 *   作らない）。使うたびに ctx.user、ctx.session を読む。ログアウトやユーザーの切り替えのあとに、前の人の
 *   データを書かないため。scripts/check-reader-state.mjs が、この入れ物の外のクラスのフィールドを確かめる
 * - sendo を待つ処理は、待つ前に ctx.session を取っておき、待ったあと手元の DB に書く前に、同じ
 *   トランザクションの中で throwIfSessionEnded で確かめる
 * - ログインごとに覚えた状態（取っている途中の本文、先読みの状態など）は、onSessionEnd に渡した関数で消す
 * - sendo に送る前に、セッションのユーザーを確かめる（confirmUser、confirmSameUser。ログインの処理は
 *   ./login.ts にあり、ReaderCore が作るときに渡す）
 */
import { ApiError, type SendoApi } from "../api/client";
import { type ApiVersionRefusal, apiVersionRefusal } from "../api/errors";
import type { Database, Executor } from "../db/database";
import type { Table, User } from "../models";
import type { Operation } from "../sync/ops";
import type { RejectedOperation } from "../sync/queue";
import { enqueue } from "../sync/queue";

export type ChangeListener = (tables: ReadonlySet<Table>) => void;

export interface CoreContextOptions {
  db: Database;
  api: SendoApi;
  now: () => number;
  /**
   * sendo のセッションのユーザーを確かめる。違うユーザーなら手元を消してそのユーザーに替え、新しいログインの
   * 中断の合図を返す。同じなら signal をそのまま返す（./login.ts の ReaderLogin の confirmUser）
   */
  confirmUser: (signal: AbortSignal) => Promise<AbortSignal>;
}

export class CoreContext {
  readonly db: Database;
  readonly api: SendoApi;
  readonly now: () => number;
  /**
   * 通信が要る操作（購読、OPML の取り込み）を呼んだ時点の、最後の操作の番号。その操作が終わる
   * までは、これより後に積んだ操作を送らず、これ以下の操作にまとめない（呼んだ順を守る）
   */
  readonly #barriers = new Set<{ id: number }>();
  /**
   * 通信が要る操作が、応答を受けて積んだ操作（購読で頼んだフォルダへの移動）。呼んだ順では、
   * その操作の位置にあるので、あとから呼んだ通信が要る操作より前に送ってよい
   */
  readonly #onlineOps = new Set<number>();
  readonly #confirmUser: (signal: AbortSignal) => Promise<AbortSignal>;
  readonly #listeners = new Set<ChangeListener>();
  readonly #rejectionListeners = new Set<(rejection: RejectedOperation) => void>();
  readonly #refusalListeners = new Set<(refusal: ApiVersionRefusal) => void>();
  readonly #sessionEnds = new Set<() => void>();
  /** 手元に置いた、ログインしたユーザー。毎回 DB を読まずに済むように持っておく */
  #user: User | null = null;
  /**
   * 今のログインの中断の合図。ログアウトやログインのし直しで中断し、送っている途中の
   * リクエストを止め、その処理が手元の DB に書き戻さないようにする
   */
  #session = new AbortController();
  #lane: Promise<unknown> = Promise.resolve();
  /** 最後に積んだ操作の番号 */
  #lastOpId = 0;

  constructor(options: CoreContextOptions) {
    this.db = options.db;
    this.api = options.api;
    this.now = options.now;
    this.#confirmUser = options.confirmUser;
  }

  // --- ログインしている人とセッション ---

  /** 手元に置いた、ログインしたユーザー（ログインしていなければ null） */
  get user(): User | null {
    return this.#user;
  }

  /** 手元のユーザーを替える（ログインの処理だけが呼ぶ） */
  setUser(user: User | null): void {
    this.#user = user === null ? null : { ...user };
  }

  /** 今のログインの中断の合図 */
  get session(): AbortSignal {
    return this.#session.signal;
  }

  /**
   * 今のログインで動いている処理を中断し、新しいログインの中断の合図を返す。通信が要る操作が積んだ操作の印と、
   * onSessionEnd で頼まれた、ログインごとの状態も消す
   */
  beginSession(): AbortSignal {
    this.#session.abort();
    this.#session = new AbortController();
    this.#onlineOps.clear();
    for (const end of this.#sessionEnds) end();
    return this.#session.signal;
  }

  /** ログインが終わったとき（beginSession）に、ログインごとに覚えた状態を消す関数を頼む */
  onSessionEnd(end: () => void): void {
    this.#sessionEnds.add(end);
  }

  requireSignedIn(): void {
    if (this.#user === null) throw new ApiError("unauthorized", "ログインしていない");
  }

  /** sendo のセッションのユーザーを確かめ、続けて使う、今のログインの中断の合図を返す（CoreContextOptions） */
  confirmUser(signal: AbortSignal): Promise<AbortSignal> {
    return this.#confirmUser(signal);
  }

  /**
   * sendo のセッションのユーザーが、手元のユーザーと同じかを確かめる（docs/decisions/local-first.md
   * の 6）。違えば、手元を消してそのユーザーに替え、ApiError（unauthorized）を投げる（頼まれた
   * 読み出しは、前のユーザーのためのもの）
   */
  async confirmSameUser(session: AbortSignal): Promise<void> {
    if ((await this.#confirmUser(session)) !== session) {
      throw new ApiError("unauthorized", "別のユーザーでログインしていたので、取らなかった");
    }
  }

  // --- 書き込みの列と区切り ---

  /**
   * sendo とのやり取り（同期、購読、OPML の取り込み）を 1 つずつ順に行う。購読の応答を待って
   * いる間に同期が走ると、その間にした操作（購読の停止など）を送り終えてから古い応答を書き込み、
   * 操作を取り消してしまうため。
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#lane.then(fn, fn);
    this.#lane = run.catch(() => undefined);
    return run;
  }

  /** 最後に積んだ操作の番号 */
  get lastOpId(): number {
    return this.#lastOpId;
  }

  /** 開いたときに、手元の操作キューの最後の番号を覚える */
  resumeOperations(lastOpId: number): void {
    this.#lastOpId = Math.max(this.#lastOpId, lastOpId);
  }

  /**
   * 通信が要る操作の区切りを、最後に積んだ操作の番号で置く。操作が終わったら closeBarrier で外す。呼んだ側は、
   * 呼ぶ前に始めた書き込みを含むように、返した区切りの id を上げてよい（下げない）
   */
  openBarrier(): { id: number } {
    const barrier = { id: this.#lastOpId };
    this.#barriers.add(barrier);
    return barrier;
  }

  /** openBarrier で置いた区切りを外す */
  closeBarrier(barrier: { id: number }): void {
    this.#barriers.delete(barrier);
  }

  /** 通信が要る操作が応答を受けて積んだ操作か（区切りより後でも、先に送ってよい） */
  isOnlineOp(id: number): boolean {
    return this.#onlineOps.has(id);
  }

  /** 送ってよい最後の番号（通信が要る操作が走っていなければ null） */
  pushLimit(): number | null {
    const ids = [...this.#barriers].map((barrier) => barrier.id);
    return ids.length === 0 ? null : Math.min(...ids);
  }

  /** 積むときに、まとめてはいけない番号（通信が要る操作より前に送る操作） */
  #mergeAbove(): number {
    // 通信が要る操作が積んだ操作にも、あとの操作をまとめない（その操作の位置で送るため）
    const ids = [...[...this.#barriers].map((barrier) => barrier.id), ...this.#onlineOps];
    return ids.length === 0 ? 0 : Math.max(...ids);
  }

  /**
   * 操作を手元に反映して積む（すべての書き込みはここを通す）。fromOnline は、通信が要る操作が
   * 応答を受けて積むもの
   */
  async enqueue(tx: Executor, op: Operation, fromOnline = false): Promise<void> {
    const id = await enqueue(tx, op, this.now(), { mergeAbove: this.#mergeAbove() });
    this.#lastOpId = Math.max(this.#lastOpId, id);
    if (fromOnline) this.#onlineOps.add(id);
  }

  // --- 変更の通知 ---

  /** 手元の表が変わったら呼ぶ。やめるときは返した関数を呼ぶ */
  onChange(listener: ChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** sendo が操作を断り、手元の反映を戻したときに呼ぶ。 */
  onReject(listener: (rejection: RejectedOperation) => void): () => void {
    this.#rejectionListeners.add(listener);
    return () => this.#rejectionListeners.delete(listener);
  }

  /** 同期の外で送ったものが、版が合わないと断られたときに呼ぶ。やめるときは返した関数を呼ぶ */
  onApiVersionRefusal(listener: (refusal: ApiVersionRefusal) => void): () => void {
    this.#refusalListeners.add(listener);
    return () => this.#refusalListeners.delete(listener);
  }

  /**
   * 代表のワーカーが同期の外で送ったもの（タグの補い、本文の先読み、記事を開いたときの本文）の失敗が、版が
   * 合わない断りなら知らせる（同期と同じく止める。docs/decisions/local-first.md の 7）。ほかの失敗では何も
   * しない。sendo に届かないとできない操作（1）の失敗では呼ばない（その操作の失敗として返すだけ）
   */
  noteApiVersionRefusal(error: unknown): void {
    const refusal = apiVersionRefusal(error);
    if (refusal === null) return;
    for (const listener of this.#refusalListeners) {
      try {
        listener(refusal);
      } catch (failure) {
        console.error("版が合わない断りの通知で失敗した", failure);
      }
    }
  }

  emit(tables: ReadonlySet<Table>): void {
    for (const listener of this.#listeners) {
      try {
        listener(tables);
      } catch (error) {
        console.error("変更の通知で失敗した", error);
      }
    }
  }

  emitRejection(rejection: RejectedOperation): void {
    for (const listener of this.#rejectionListeners) {
      try {
        listener(rejection);
      } catch (error) {
        console.error("操作の拒否の通知で失敗した", error);
      }
    }
  }
}

/** 書き込みを始めたときのログインが、もう終わっていたら投げる */
export function throwIfSessionEnded(session: AbortSignal): void {
  if (session.aborted) throw new ApiError("unauthorized", "ログインし直したので書き込まなかった");
}
