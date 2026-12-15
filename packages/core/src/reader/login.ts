/**
 * ログイン（docs/decisions/local-first.md の 6）。手元のユーザーを開いたときに読み（readStoredUser。./open.ts）、
 * sendo のセッションのユーザーを確かめて替え、ログアウトでは手元のデータをまとめて消す。ReaderCore が 1 つだけ作り、窓口から呼ぶ。sendo に
 * 送る前の確かめ（confirmUser）は、入れ物（./context.ts の CoreContext）を通して、分けた先からも使う。
 *
 * 入れ物の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読み、替えるのも ctx の口（setUser、
 * beginSession）を通す。手元の DB を消したら、DB の外に置いたその人のデータも消してもらう（onDataCleared）。
 */
import { ApiError } from "../api/client";
import { clearArticleViews } from "../db/article-views";
import { clearBells } from "../db/bells";
import type { Executor } from "../db/database";
import { clearSavedPages } from "../db/saved-pages";
import { deleteSetting, getSetting, setSetting } from "../db/settings";
import { clearTags } from "../db/tags";
import { TABLES, type Table, type User } from "../models";
import { CONTENT_STORAGE_LIMIT_KEY } from "./content";
import { type CoreContext, throwIfSessionEnded } from "./context";

/** ログインしたユーザー（JSON）を置く設定の鍵 */
const USER_KEY = "auth.user";

/**
 * ログアウトを sendo に送れていない印。送れるまでは、残ったセッションのクッキーで、自動では
 * ログインし直さない（docs/decisions/local-first.md の 6）
 */
const LOGOUT_PENDING_KEY = "auth.logoutPending";

/**
 * この端末の通知の登録（ブラウザーの登録）の解除待ちの印（docs/decisions/notifications.md の 4）。
 * ログアウトとユーザーの切り替えで、手元の DB を消すのと同じトランザクションで置き、手元の DB を
 * 消しても残す。画面が、登録がないと確かめてから消す。置いたことだけを入れる
 */
const PUSH_UNSUBSCRIBE_PENDING_KEY = "push.unsubscribePending";

const ALL_TABLES: ReadonlySet<Table> = new Set<Table>(TABLES);

/**
 * 手元の DB をまとめて消したわけ。signOut はログアウト、switchUser は手元にいたユーザーを別のユーザーに
 * 替えた、adopt は手元にユーザーがいないときに、来たユーザーを入れる前に消した
 */
export type DataClearReason = "signOut" | "switchUser" | "adopt";

export class ReaderLogin {
  readonly #ctx: CoreContext;
  readonly #onDataCleared: ((reason: DataClearReason) => Promise<void>) | undefined;
  /**
   * 名乗ったユーザーと違うと断られたあとの確かめ直し（/me）。走っている間に別の断りが届いても、これを待ち、
   * もう 1 つは聞かない（docs/decisions/local-first.md の 6）
   */
  #reconfirming: Promise<unknown> | null = null;

  constructor(
    ctx: CoreContext,
    onDataCleared: ((reason: DataClearReason) => Promise<void>) | undefined,
  ) {
    this.#ctx = ctx;
    this.#onDataCleared = onDataCleared;
  }

  /** 手元にログインしたユーザーがいる（オフラインでも、手元で読み書きできる） */
  isSignedIn(): boolean {
    return this.#ctx.user !== null;
  }

  /** 手元に置いた、ログインしたユーザーの ID（sendo に送るときに名乗る。docs/decisions/local-first.md の 6） */
  currentUserId(): string | null {
    return this.#ctx.user?.id ?? null;
  }

  /** 手元に置いた、ログインしたユーザー */
  currentUser(): User | null {
    return this.#ctx.user === null ? null : { ...this.#ctx.user };
  }

  /**
   * 起動したときに呼ぶ。手元にユーザーがいれば、ネットワークを待たずに true を返す（sendo の
   * セッションは、送る前に確かめる）。いなければ sendo のセッションを見て、ログインしていれば
   * そのユーザーで使い始める（Google のログインから戻ってきたとき）。していなければ false。
   *
   * ログアウトを sendo に送れていなければ、残ったクッキーでログインし直さず、false を返す。
   * 確かめている間にログアウトしたり、ほかのタブが先に使い始めたりしたら、そのときの様子を返す。
   * sendo に届かなければ ApiError（network）を投げる。
   */
  async restoreSession(): Promise<boolean> {
    // 待つ前に、今のログインの合図を取る（待っている間に始まったログアウトで中断されるように）
    const signal = this.#ctx.session;
    if (this.#ctx.user !== null) return true;
    if ((await getSetting(this.#ctx.db, LOGOUT_PENDING_KEY)) !== null) return false;
    try {
      await this.#adopt(await this.#ctx.api.me(signal), signal);
      return true;
    } catch (error) {
      if (signal.aborted) return this.#ctx.user !== null;
      if (error instanceof ApiError && error.kind === "unauthorized") return false;
      throw error;
    }
  }

  /**
   * ログインの画面（sendo の /auth/google/login）へ移る前に呼ぶ。ログアウトを sendo に送れて
   * いなければ、ここで送る。送れなければ ApiError を投げ、ログインに進ませない（ログインし終える
   * 前に、残った前のセッションで使い始めないように）。
   */
  async prepareSignIn(): Promise<void> {
    const signal = this.#ctx.session;
    if ((await getSetting(this.#ctx.db, LOGOUT_PENDING_KEY)) === null) return;
    await this.#sendLogout(signal);
  }

  /**
   * 手元のデータ（同期で届いた行、まだ送っていない操作、ログインしたユーザー）をまとめて消し、
   * sendo にログアウトを送る印を置く。ネットワークを待たない（送っている途中の同期も、待たずに
   * 中断する）。sendo へは sendPendingSignOut で送る（Web では、スケジューラーがすぐに送り、
   * 届かなければ送り直す）。送り終えるまでは、残ったクッキーで自動ではログインしない。
   */
  async signOut(): Promise<void> {
    this.#ctx.beginSession();
    this.#ctx.setUser(null);
    await this.#ctx.db.transaction(async (tx) => {
      await clearAll(tx);
      await setSetting(tx, LOGOUT_PENDING_KEY, "1");
      await setSetting(tx, PUSH_UNSUBSCRIBE_PENDING_KEY, "1");
      this.#ctx.setUser(null);
    });
    await this.#afterDataCleared("signOut");
    this.#ctx.emit(ALL_TABLES);
  }

  /**
   * 送れていないログアウトがあれば、sendo に送る。送れたか、送るものがなければ true。
   * 届かなければ false（印は残し、あとで送り直す）。
   */
  async sendPendingSignOut(): Promise<boolean> {
    const signal = this.#ctx.session;
    if ((await getSetting(this.#ctx.db, LOGOUT_PENDING_KEY)) === null) return true;
    try {
      await this.#sendLogout(signal);
      return true;
    } catch {
      return false;
    }
  }

  async #sendLogout(signal: AbortSignal): Promise<void> {
    await this.#ctx.api.logout(signal);
    await this.#ctx.db.transaction(async (tx) => {
      // 送っている間にログインし直していたら（ログアウトの印は、もう消えている）、何もしない
      signal.throwIfAborted();
      await deleteSetting(tx, LOGOUT_PENDING_KEY);
    });
  }

  /**
   * sendo に送る前に、セッションのユーザーが手元のユーザーと同じかを確かめる。ログインして
   * いなければ ApiError（unauthorized）を投げる（手元のデータと操作は残す）。違うユーザーなら、
   * 手元を消してそのユーザーに替える。続けて使う、今のログインの中断の合図を返す。
   * 入れ物の confirmUser の中身（ReaderCore が作るときに渡す）。
   */
  async confirmUser(signal: AbortSignal): Promise<AbortSignal> {
    return this.#adopt(await this.#ctx.api.me(signal), signal);
  }

  /**
   * 名乗ったユーザー（userId）と違うと sendo に断られた（user_mismatch）あとに、/me で確かめ直す
   * （docs/decisions/local-first.md の 6）。確かめ直しのあとの手元のユーザーが userId でなければ（手元を消して
   * 新しいユーザーに替えた、ログアウトした）true、同じなら false を返す。
   *
   * - 手元のユーザーが、もう userId でない（すでに替えたあとに、替わる前の断りが遅れて届いた、手元にユーザーが
   *   ない）なら、確かめ直さずに true を返す（ログアウトのあとに、残ったクッキーで自動ではログインしない）
   * - 確かめ直しは 1 つにまとめる。走っている間に呼ばれたら、それを待つ
   * - /me の答えは、答えが届いた時の手元のユーザーと比べる（confirmUser）。違えば手元を消してそのユーザーに替え、
   *   同じなら手元を残す（残した操作は、次に同期する時機に送る）
   * - 確かめ直しが届かない、401、版の断りなら、その失敗で投げる（同期の前の /me と同じ）。ただし、その間に
   *   手元のユーザーが替わっていれば true を返す
   */
  async reconfirmUser(userId: string): Promise<boolean> {
    if (this.#ctx.user?.id !== userId) return true;
    if (this.#reconfirming === null) {
      const running = this.confirmUser(this.#ctx.session).finally(() => {
        if (this.#reconfirming === running) this.#reconfirming = null;
      });
      this.#reconfirming = running;
    }
    try {
      await this.#reconfirming;
    } catch (error) {
      if (this.#ctx.user?.id !== userId) return true;
      throw error;
    }
    return this.#ctx.user?.id !== userId;
  }

  /**
   * sendo のセッションのユーザーを、手元のユーザーにする。同じユーザーなら（メールが変わって
   * いれば置き直すだけで）手元を残し、signal をそのまま返す。違えば（手元にいなかったときも）、
   * 前のユーザーの手元のデータと操作を消して最初から同期し直すようにし、新しいログインの中断の
   * 合図を返す。その前にログアウトやログインのし直しがあれば、何もせずに投げる。
   */
  async #adopt(user: User, signal: AbortSignal): Promise<AbortSignal> {
    let current = signal;
    let switched: DataClearReason | null = null;
    await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(signal);
      if (this.#ctx.user?.id === user.id) {
        if (this.#ctx.user.email !== user.email) {
          await setSetting(tx, USER_KEY, JSON.stringify(user));
          this.#ctx.setUser(user);
        }
        return;
      }
      // 前のユーザーのために走っている処理（同期、通信が要る操作、書き込み）を中断し、
      // 応答を、消したあとの手元に書き戻させない
      current = this.#ctx.beginSession();
      switched = this.#ctx.user === null ? "adopt" : "switchUser";
      await clearAll(tx);
      // 手元にいたユーザーを替えるときは、この端末の通知の登録の解除待ちの印を置く
      if (switched === "switchUser") await setSetting(tx, PUSH_UNSUBSCRIBE_PENDING_KEY, "1");
      await setSetting(tx, USER_KEY, JSON.stringify(user));
      // DB の呼び出しは 1 列に並ぶので、手元のユーザーもトランザクションの中で替える
      // （あとに並んだログアウトが、確実に消す）
      this.#ctx.setUser(user);
    });
    if (switched !== null) {
      await this.#afterDataCleared(switched);
      this.#ctx.emit(ALL_TABLES);
    }
    return current;
  }

  /**
   * この端末の通知の登録の解除待ちの印があるか（docs/decisions/notifications.md の 3・4）。ログアウトと
   * ユーザーの切り替えで置き、画面が登録を外し終えるまで残る
   */
  async isPushUnsubscribePending(): Promise<boolean> {
    return (await getSetting(this.#ctx.db, PUSH_UNSUBSCRIBE_PENDING_KEY)) !== null;
  }

  /** 解除待ちの印を消す。画面が、登録を作る・外すロックの中で、登録がないと確かめてから呼ぶ */
  async clearPushUnsubscribePending(): Promise<void> {
    await deleteSetting(this.#ctx.db, PUSH_UNSUBSCRIBE_PENDING_KEY);
  }

  /** 手元の DB を消したあとに、DB の外に置いたその人のデータも消してもらう */
  async #afterDataCleared(reason: DataClearReason): Promise<void> {
    try {
      await this.#onDataCleared?.(reason);
    } catch {
      // 消せなくても、ログアウトやユーザーの切り替えは進める（手元の DB は、もう消してある）
    }
  }
}

/**
 * 手元のデータ（同期で届いた行、まだ送っていない操作、カーソル、ログインしたユーザーなどの設定）を
 * すべて消す。端末ごとの設定（本文を置く量の上限）だけは残す
 */
async function clearAll(tx: Executor): Promise<void> {
  await tx.run("delete from pending_ops");
  // 手元に置いた本文も、記事と一緒に消える（スキーマのトリガー）
  await tx.run("delete from articles");
  await tx.run("delete from feeds");
  await tx.run("delete from folders");
  await tx.run("delete from workspaces");
  await tx.run("delete from synced_settings");
  await clearSavedPages(tx);
  await clearBells(tx);
  await clearTags(tx);
  await clearArticleViews(tx);
  // 本文を置く量の上限は、端末ごとの設定なので残す。通知の登録の解除待ちの印も、画面が登録を
  // 外し終えるまで残す（来たユーザーを入れる前に消すときも）
  await tx.run("delete from settings where key not in (?, ?)", [
    CONTENT_STORAGE_LIMIT_KEY,
    PUSH_UNSUBSCRIBE_PENDING_KEY,
  ]);
}

/** 開いたときに、手元に置いたユーザーを読む（./open.ts） */
export async function readStoredUser(db: Executor): Promise<User | null> {
  return parseUser(await getSetting(db, USER_KEY));
}

/** 手元に置いたユーザーを読む。形が違えば（壊れていれば）、ログインしていないことにする */
function parseUser(value: string | null): User | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as { id?: unknown; email?: unknown } | null;
    return typeof parsed?.id === "string" && parsed.id !== "" && typeof parsed.email === "string"
      ? { id: parsed.id, email: parsed.email }
      : null;
  } catch {
    return null;
  }
}
