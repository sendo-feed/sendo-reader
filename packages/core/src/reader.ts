/**
 * ReaderCore：ログイン、同期、手元の DB の読み出し、変更の通知をまとめる core の窓口。画面（Web では
 * ワーカーの中の窓口、src/web/）は、これを通して読み書きし、DB や sendo の API に直接触れない。
 * 例外は、sendo にしかないものを扱う画面（アカウント、System など）で、core の API の窓口（createAccountApi、
 * createAdminApi）で sendo に聞く。記事の PDF も、画面のスレッドの窓口（createArticlePdfApi）で取る
 * （docs/decisions/pdf.md の 3）。
 *
 * 処理は関心ごとに packages/core/src/reader/ の下に分けていく（記事の本文は reader/content.ts、翻訳を頼むのは
 * reader/translation.ts、記事のタグを補うのは reader/tag-backfill.ts）。分けた処理の ReaderCore のメソッドは、
 * 分けた先に任せる窓口だけにし、名前・引数・答えを変えない（ワーカーが名前で呼ぶ。READER_METHODS）。メソッドの
 * 説明は分けた先に書く。分けた先と共有するもの（ログインしている人とセッション、書き込みの列、変更の通知など）は
 * 入れ物（reader/context.ts の CoreContext）にだけ置く。決まりはそのファイルの先頭のコメント
 */
import { disconnectDiscord, getDiscord, unsubscribeDiscord } from "./account";
import { type LinkKind, linkEventId, normalizeLinkUrl } from "./activity-links";
import {
  type ReadingSummary,
  type ReadingSummaryQuery,
  readReadingSummary,
} from "./activity-summary";
import { ApiError, createSendoApi } from "./api/client";
import { BELL_WORDS_PROBLEMS, type BellWords, parseBellWords } from "./bell-words";
import {
  type BellChange,
  bellRemoval,
  bellTarget,
  feedBellChange,
  feedBellWordsChange,
  wordBellChange,
} from "./bells";
import type { ContentStorage } from "./content/storage";
import {
  type ArticleViewMemo,
  beginArticleView,
  clearArticleViews,
  pruneArticleViews,
  updateArticleView,
} from "./db/article-views";
import { clearBells, listBells } from "./db/bells";
import type { ContentSource } from "./db/content";
import type { Database, Executor } from "./db/database";
import { getStoredFeedFetchTimes, putStoredFeedFetchTimes } from "./db/feed-fetch-times";
import { autoTaggingAvailable } from "./db/feeds";
import {
  type ArticleQuery,
  type ArticleScope,
  countReadSince,
  countTagArticles,
  countUnread,
  getArticle,
  getArticles,
  listArticles,
  listFeeds,
  listFolders,
  listLatestArticleDates,
} from "./db/queries";
import { clearSavedPages, countSavedPages, getSavedPage, listSavedPages } from "./db/saved-pages";
import { migrate } from "./db/schema";
import { deleteSetting, getSetting, setSetting } from "./db/settings";
import { CURSOR_KEY } from "./db/synced";
import {
  getSettingsSeed,
  hasSyncedSetting,
  listSyncedSettings,
  setSettingsSeed,
} from "./db/synced-settings";
import { clearTags, listArticleTagViews, listTags } from "./db/tags";
import {
  defaultWorkspaceOnSubscribe,
  effectiveWorkspaceDefault,
  listWorkspaces,
  workspaceSubscriptions,
  workspacesAvailable,
} from "./db/workspaces";
import {
  type Article,
  type ArticleContent,
  type ArticleTagView,
  type Bell,
  DEVICE_TYPES,
  type DeviceType,
  type Feed,
  type FeedFetchTimes,
  type Folder,
  type LocalArticleContent,
  type SavedPage,
  type SettingItem,
  type SettingsChange,
  TABLES,
  type Table,
  type Tag,
  type TagCount,
  type TranslatedContent,
  type UnreadCounts,
  type User,
  type Workspace,
} from "./models";
import {
  ACCOUNT_CHANGED,
  type CreatedTag,
  createTag,
  deleteTag,
  discoverFeeds,
  type FeedCandidate,
  fetchFeedTimes,
  fetchTagCandidates,
  importOpml,
  type OpmlImportResult,
  previewSubscription,
  rejectTagCandidate,
  type SubscriptionPreview,
  subscribe,
  type TagCandidate,
  type TagCandidateAction,
  type TagCandidateResult,
} from "./online";
import {
  ArticleContents,
  CONTENT_STORAGE_LIMIT_KEY,
  LAST_OPENED_KEY,
  type OpenedList,
} from "./reader/content";
import { type ChangeListener, CoreContext, throwIfSessionEnded } from "./reader/context";
import { TagBackfill } from "./reader/tag-backfill";
import { ArticleTranslations } from "./reader/translation";
import {
  normalizeSavedUrl,
  SAVED_ID_PATTERN,
  SAVED_PAGE_LIMIT,
  SAVED_TITLE_LIMIT,
  savedPageId,
} from "./saved";
import { feedListPath, folderListPath, listSettingName, normalizeSettingsChange } from "./settings";
import {
  type ArticleTagState,
  FOLDER_ID_PATTERN,
  getFolderIdRemaps,
  type MarkReadScope,
  type Operation,
  scopeCondition,
  type WorkspaceOperation,
} from "./sync/ops";
import {
  confirmAutoTagging,
  confirmFetchState,
  getCompleteCursor,
  type PullResult,
  pull,
} from "./sync/pull";
import {
  countPending,
  hasPendingKinds,
  lastPendingId,
  type PushResult,
  push,
  type RejectedOperation,
} from "./sync/queue";
import { isTagInputProblem, parseTagInput } from "./tag-input";
import { readUserHealth, type UserHealth, type UserHealthQuery } from "./user-health";

export { DEFAULT_PREFETCH_CONTENTS, type OpenedList } from "./reader/content";
export type { ChangeListener } from "./reader/context";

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

/** 閲覧を始めたときに返す、閲覧の覚え（docs/decisions/activity.md の 4）と、そのときのユーザー */
export interface ArticleViewStart extends ArticleViewMemo {
  userId: string;
}

/**
 * 画面が積む閲覧の値。読んでいた時間は「覚えの値＋画面で数えた分」、どこまで読んだかは「覚えの値と
 * 測った値の大きいほう」。touchedAt は覚えの更新した時刻（ふつうは今。操作のない 10 分で終えたときは
 * 最後の操作の時刻）
 */
export interface ArticleViewValues {
  userId: string;
  articleId: string;
  eventId: string;
  startedAt: number;
  activeMs: number;
  depth: number;
  touchedAt: number;
}

/** 元の記事を開いたこと、本文のリンクを押したこと（docs/decisions/activity.md の 6） */
export interface LinkOpenInput {
  articleId: string;
  kind: LinkKind;
  /** 開いた先の URL（整える前） */
  url: string;
  /** 閲覧の中で開いたなら、その閲覧のイベント ID。閲覧がなければ null */
  viewEventId: string | null;
  /** 閲覧を始めたときのユーザー。null なら今のユーザー */
  userId: string | null;
}

const ALL_TABLES: ReadonlySet<Table> = new Set<Table>(TABLES);

/**
 * 手元の DB をまとめて消したわけ。signOut はログアウト、switchUser は手元にいたユーザーを別のユーザーに
 * 替えた、adopt は手元にユーザーがいないときに、来たユーザーを入れる前に消した
 */
export type DataClearReason = "signOut" | "switchUser" | "adopt";

export interface ReaderCoreOptions {
  db: Database;
  /** API の入口。画面では "/api/v1" */
  baseUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** 1 つのリクエストを待つ上限（ミリ秒） */
  requestTimeoutMs?: number;
  /**
   * 手元の DB をまとめて消したあと（ログアウトした、ユーザーが替わった）に呼ぶ。DB の外に置いた、
   * その人のデータ（Web では、Service Worker の画像のキャッシュ。docs/decisions/images.md の 4）を
   * 一緒に消す。失敗しても、ログアウトやユーザーの切り替えは止めない
   */
  onDataCleared?: (reason: DataClearReason) => Promise<void>;
  /**
   * 同期のあとに、未読の記事の全文を 1 件ずつ選び直しながら先に取っておく（開いたときに待たず、
   * オフラインでも読めるように）。1 回の同期のあとに頼む数。既定は 0（取らない。開いたときに取る）
   */
  prefetchContents?: number;
}

/** 1 回の同期の結果 */
export interface SyncResult {
  push: PushResult;
  pull: PullResult;
}

/** フォルダ名の長さの上限（sendo と同じ） */
export const MAX_FOLDER_NAME_LENGTH = 200;

/** Sendo の購読更新 API に合わせた表示名の上限（UTF-16） */
export const MAX_FEED_DISPLAY_NAME_LENGTH = 200;

/** 有効なベルの数の上限（sendo の docs/decisions/notifications.md の 3） */
export const MAX_BELLS = 100;

/** まとめて既読にする記事を、範囲の一部に絞る（どれも渡さなければ、範囲のすべて） */
export interface MarkAllReadOptions {
  /** 省略はすべて、空配列は表示対象なし。 */
  workspaceIds?: readonly string[] | undefined;
  /** 画面の表示中の購読を、ワーカーへ頼んだ瞬間に固定する場合に渡す。 */
  subscriptionIds?: readonly string[] | undefined;
  /** 最後に画面へ出した未読数と同じ時点のカーソル。 */
  expectedCursor?: string | null | undefined;
  /** この時刻（ミリ秒）より前に公開された記事だけ */
  publishedBefore?: number;
}

/**
 * sendo-reader の中核。手元の DB の読み書きと、sendo との同期をまとめる。
 *
 * 画面は、このオブジェクトの読み出しだけを使い、ネットワークを待たない。同期は裏で回し、
 * 変わった表を onChange で知らせる。Web では代表のタブのワーカーの中で 1 つだけ作る
 * （docs/decisions/local-first.md）。
 */
export class ReaderCore {
  /** 分けた先と共有する入れ物（ログインしている人とセッション、書き込みの列、変更の通知など） */
  readonly #ctx: CoreContext;
  readonly #content: ArticleContents;
  readonly #translations: ArticleTranslations;
  readonly #tagBackfill: TagBackfill;
  readonly #onDataCleared: ((reason: DataClearReason) => Promise<void>) | undefined;
  #syncing: Promise<SyncResult> | null = null;
  /**
   * 手元で作ったフォルダの ID から、まとめた先（sendo にあった、同じ名前のフォルダ）の ID へ
   * （画面がまとめる前の ID を持ったままでも使えるように）
   */
  readonly #folderIds = new Map<string, string>();
  readonly #feedTimesRefreshes = new Map<string, Promise<FeedFetchTimes | null>>();
  /**
   * 自動のタグを付けるかの値のない購読を、sendo から取り直し終えたセッション（の中断の合図）。セッションに 1 回
   * だけ取り直す（届かなければ、次の同期でやり直す）
   */
  #autoTaggingConfirmed: AbortSignal | null = null;
  /**
   * 取得の状態を受け取っていない購読を、sendo から取り直し終えたセッション（の中断の合図）。セッションに 1 回だけ
   * 取り直す（届かなければ、次の同期でやり直す。docs/decisions/dashboard-issues.md の 5）
   */
  #fetchStateConfirmed: AbortSignal | null = null;

  private constructor(options: ReaderCoreOptions) {
    this.#ctx = new CoreContext({
      db: options.db,
      api: createSendoApi({
        baseUrl: options.baseUrl,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.requestTimeoutMs === undefined ? {} : { timeoutMs: options.requestTimeoutMs }),
      }),
      now: options.now ?? Date.now,
      confirmUser: (signal) => this.#confirmUser(signal),
    });
    this.#onDataCleared = options.onDataCleared;
    this.#content = new ArticleContents(this.#ctx, options.prefetchContents ?? 0);
    this.#translations = new ArticleTranslations(this.#ctx);
    this.#tagBackfill = new TagBackfill(this.#ctx);
    this.#ctx.onSessionEnd(() => {
      this.#syncing = null;
      this.#folderIds.clear();
      this.#feedTimesRefreshes.clear();
    });
  }

  /** DB のマイグレーションを当ててから使い始める */
  static async open(options: ReaderCoreOptions): Promise<ReaderCore> {
    await migrate(options.db);
    const core = new ReaderCore(options);
    core.#ctx.setUser(parseUser(await getSetting(options.db, USER_KEY)));
    core.#ctx.resumeOperations(await lastPendingId(options.db));
    for (const [from, to] of Object.entries(await getFolderIdRemaps(options.db))) {
      core.#folderIds.set(from, to);
    }
    return core;
  }

  // --- ログイン（docs/decisions/local-first.md の 6） ---

  /** 手元にログインしたユーザーがいる（オフラインでも、手元で読み書きできる） */
  isSignedIn(): boolean {
    return this.#ctx.user !== null;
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
   */
  async #confirmUser(signal: AbortSignal): Promise<AbortSignal> {
    return this.#adopt(await this.#ctx.api.me(signal), signal);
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

  // --- 同期 ---

  /**
   * 手元の操作を sendo に送り（操作キュー）、そのあと差分を取り込む。すでに同期中なら、
   * その結果を待つ（同時に 2 つは走らせない）。ログインしていなければ ApiError（unauthorized）。
   * 送る前に、sendo のセッションのユーザーを確かめる。セッションが切れていれば ApiError
   * （unauthorized）を投げ、手元のデータと操作は残す。別のユーザーなら、手元を消してそのユーザーで
   * 最初から同期する。操作を送れなかったら（届かない、など）、取り込まずに ApiError を投げる。
   * 操作は残る。
   */
  sync(): Promise<SyncResult> {
    if (this.#syncing !== null) return this.#syncing;
    const signal = this.#ctx.session;
    const running: Promise<SyncResult> = this.#ctx
      .exclusive(() => this.#runSync(signal))
      .finally(() => {
        if (this.#syncing === running) this.#syncing = null;
      });
    this.#syncing = running;
    // 同期を終えたら、裏で、古い記事の記事のタグを補う（補う印があるときだけ。tags.md の 2）
    running.then(
      () => void this.backfillArticleTags().catch(() => undefined),
      () => undefined,
    );
    // 同期を終えたら、裏で、未読の記事の全文を取っておく（同期の結果は待たせない）
    this.#content.prefetchAfterSync(running);
    return running;
  }

  async #runSync(started: AbortSignal): Promise<SyncResult> {
    this.#ctx.requireSignedIn();
    const syncNumber = this.#translations.syncStarted();
    // 別のユーザーでログインしていたら、手元を消して、そのユーザーで最初から同期する
    const signal = await this.#confirmUser(started);
    const allow = (id: number) => {
      const limit = this.#ctx.pushLimit();
      return limit === null || id <= limit || this.#ctx.onlineOps.has(id);
    };
    const pushed = await this.#push(signal, allow);
    let promoted = false;
    const pulled = await pull(this.#ctx.db, this.#ctx.api, {
      signal,
      onPage: (changed) => this.#ctx.emit(changed),
      onComplete: async (tx) => {
        if (!(await this.#promoteSettingsSeed(tx))) return [];
        promoted = true;
        return ["settings"];
      },
    });
    // 移行待ちの設定を積んだら、続けて送る（次の同期を待たない）
    if (promoted) {
      const again = await this.#push(signal, allow);
      pushed.sent += again.sent;
      pushed.rejected.push(...again.rejected);
      pushed.remapped.push(...again.remapped);
    }
    // 自動のタグを付けるかの値のない購読（手元に残った行）があれば、sendo から取り直す（セッションに 1 回。
    // 届かなくても同期は失敗にせず、次の同期でやり直す）
    if (this.#autoTaggingConfirmed !== signal) {
      try {
        if (await confirmAutoTagging(this.#ctx.db, this.#ctx.api, signal)) {
          this.#ctx.emit(new Set<Table>(["feeds"]));
        }
        this.#autoTaggingConfirmed = signal;
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    // 取得の状態を受け取っていない購読（前の版で置いた購読）があれば、sendo から取り直す（セッションに 1 回。
    // 届かなくても同期は失敗にせず、次の同期でやり直す。docs/decisions/dashboard-issues.md の 5）
    if (this.#fetchStateConfirmed !== signal) {
      try {
        if (await confirmFetchState(this.#ctx.db, this.#ctx.api, signal)) {
          this.#ctx.emit(new Set<Table>(["feeds"]));
        }
        this.#fetchStateConfirmed = signal;
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    // 頼んだあとに始めた同期が終わったら、頼んだ印を外し、訳せなかったかを決める
    await this.#translations.afterSync(syncNumber, signal);
    return { push: pushed, pull: pulled };
  }

  /**
   * 移行待ちの設定（前の版が localStorage に置いていたもの）のうち、手元にない名前だけを、操作
   * キューに積む（docs/decisions/settings.md の 9）。同期を最後まで終えたときに、同じ
   * トランザクションの中で呼ぶので、手元にない名前は、sendo にもない。ある名前は、届いたほうを
   * 採る。済んだら、移行待ちを消す。移行待ちがあったら true
   */
  async #promoteSettingsSeed(tx: Executor): Promise<boolean> {
    const seed = await getSettingsSeed(tx);
    if (seed === null) return false;
    const missing: SettingItem[] = [];
    for (const item of seed.items) {
      if (!(await hasSyncedSetting(tx, seed.deviceType, item.name))) missing.push(item);
    }
    if (missing.length > 0) {
      await this.#ctx.enqueue(tx, {
        kind: "setSettings",
        deviceType: seed.deviceType,
        put: missing,
        remove: [],
      });
    }
    await setSettingsSeed(tx, null);
    return true;
  }

  #push(signal: AbortSignal, allow: (id: number) => boolean): Promise<PushResult> {
    return push(this.#ctx.db, this.#ctx.api, signal, {
      onChange: (tables) => this.#ctx.emit(tables),
      onReject: (rejection) => this.#ctx.emitRejection(rejection),
      onRemap: ({ from, to }) => this.#folderIds.set(from, to),
      allow,
    });
  }

  /** 手元の DB を消したあとに、DB の外に置いたその人のデータも消してもらう */
  async #afterDataCleared(reason: DataClearReason): Promise<void> {
    try {
      await this.#onDataCleared?.(reason);
    } catch {
      // 消せなくても、ログアウトやユーザーの切り替えは進める（手元の DB は、もう消してある）
    }
  }

  /** まだ sendo に送り終えていない操作の数 */
  countPending(): Promise<number> {
    return countPending(this.#ctx.db);
  }

  // --- 書き込み（手元にすぐ反映し、操作キューに積む。送るのは sync()） ---

  /** 購読していないページも、URL から手元に保存してあとで同期する。 */
  async savePage(rawUrl: string, rawTitle?: string): Promise<SavedPage> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const url = normalizeSavedUrl(rawUrl);
    if (url === null)
      throw new ApiError("invalid", "保存には HTTP または HTTPS の URL を入れてください。");
    const title = rawTitle?.trim() || null;
    if (title !== null && title.length > SAVED_TITLE_LIMIT) {
      throw new ApiError("invalid", `タイトルは ${SAVED_TITLE_LIMIT} 文字までです。`);
    }
    const id = await savedPageId(url);
    const page = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const existing = await getSavedPage(tx, id);
      if (existing !== null) return existing;
      if ((await countSavedPages(tx)) >= SAVED_PAGE_LIMIT) {
        throw new ApiError("invalid", `保存できるページは ${SAVED_PAGE_LIMIT} 件までです。`);
      }
      const saved = { id, url, title, savedAt: this.#ctx.now() };
      await this.#ctx.enqueue(tx, { kind: "setSavedPage", id, page: saved });
      return saved;
    });
    this.#ctx.emit(new Set<Table>(["savedPages"]));
    return page;
  }

  unsavePage(id: string): Promise<void> {
    if (!SAVED_ID_PATTERN.test(id)) throw new RangeError("保存ページの ID が正しくありません。");
    return this.#write({ kind: "setSavedPage", id, page: null }, ["savedPages"]);
  }

  /**
   * 記事の閲覧を始める（docs/decisions/activity.md の 1、4）。最後に開いた記事（いま開いている記事）
   * として手元に覚え、その本文を上限のために消さない（docs/decisions/local-first.md の「記事の本文」）。
   * 10 分以内に同じ記事の覚えがあれば、その続きを返す。なければ新しい閲覧を作る。操作は積まない
   */
  async beginArticleView(
    articleId: string,
    eventId: string = crypto.randomUUID(),
  ): Promise<ArticleViewStart> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const user = this.#ctx.user;
    if (user === null) throw new Error("ログインしていない");
    return this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await setSetting(tx, LAST_OPENED_KEY, articleId);
      const memo = await beginArticleView(tx, { articleId, eventId, now: this.#ctx.now() });
      return { userId: user.id, ...memo };
    });
  }

  /**
   * 閲覧の覚えの値と更新した時刻だけを書き、操作は積まない（積む値が増えていないときの 60 秒ごと。
   * docs/decisions/activity.md の 4）。閲覧を始めたときと違うユーザーなら、何もしない
   */
  async touchArticleView(view: ArticleViewValues): Promise<void> {
    await this.#writeArticleView(view, false);
  }

  /**
   * 閲覧の値を、覚えと操作キューの両方に書く（docs/decisions/activity.md の 5）。閲覧を始めたときと
   * 違うユーザーなら、何もしない
   */
  async recordArticleView(view: ArticleViewValues): Promise<void> {
    await this.#writeArticleView(view, true);
  }

  /**
   * 元の記事を開いたこと、本文のリンクを押したことを積む（docs/decisions/activity.md の 6）。
   * URL は整えた文字列にし、http ／ https でないものと 2,048 文字を超えるものは積まない。閲覧の中で
   * 開いたなら（viewEventId がある）、イベント ID は閲覧のイベント ID と URL から決め、同じ組なら
   * 同じ ID にする。閲覧がなければ、押すたびに新しい ID（eventId。代表が入れ替わって送り直すときも
   * 同じ ID になるよう、画面の窓口が作って渡す）にする。userId を渡したら、そのユーザーのときだけ
   * 積む（閲覧を始めたときのユーザー）
   */
  async recordLinkOpen(input: LinkOpenInput, eventId: string = crypto.randomUUID()): Promise<void> {
    const url = normalizeLinkUrl(input.url);
    if (url === null || this.#ctx.user === null) return;
    const userId = input.userId ?? this.#ctx.user.id;
    if (this.#ctx.user.id !== userId) return;
    const id = input.viewEventId === null ? eventId : await linkEventId(input.viewEventId, url);
    const openedAt = new Date(this.#ctx.now()).toISOString();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      if (session.aborted || this.#ctx.user?.id !== userId) return;
      await this.#ctx.enqueue(tx, {
        kind: "recordActivity",
        events: [
          { id, type: "link_opened", articleId: input.articleId, openedAt, kind: input.kind, url },
        ],
      });
    });
  }

  async #writeArticleView(input: ArticleViewValues, enqueue: boolean): Promise<void> {
    if (this.#ctx.user === null || this.#ctx.user.id !== input.userId) return;
    // 画面は単調な時計で数えるので、ミリ秒に端数がある。手元の表は整数だけを受ける
    const whole = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);
    const view: ArticleViewValues = {
      ...input,
      startedAt: whole(input.startedAt),
      activeMs: whole(input.activeMs),
      depth: Math.min(100, whole(input.depth)),
      touchedAt: whole(input.touchedAt),
    };
    const session = this.#ctx.session;
    const userId = view.userId;
    await this.#ctx.db.transaction(async (tx) => {
      // 書き込みが列で待っている間にユーザーが替わったら、前の人の閲覧を書かない
      if (session.aborted || this.#ctx.user?.id !== userId) return;
      await updateArticleView(tx, {
        articleId: view.articleId,
        eventId: view.eventId,
        startedAt: view.startedAt,
        activeMs: view.activeMs,
        depth: view.depth,
        updatedAt: view.touchedAt,
      });
      await pruneArticleViews(tx, this.#ctx.now());
      if (!enqueue) return;
      await this.#ctx.enqueue(tx, {
        kind: "recordActivity",
        events: [
          {
            id: view.eventId,
            type: "article_opened",
            articleId: view.articleId,
            startedAt: new Date(view.startedAt).toISOString(),
            activeSeconds: Math.floor(view.activeMs / 1000),
            depth: view.depth,
          },
        ],
      });
    });
  }

  /** 記事を既読（true）／未読（false）にする */
  setRead(articleId: string, read: boolean): Promise<void> {
    return this.#write({ kind: "setArticleState", articleId, read, at: this.#ctx.now() }, [
      "articles",
    ]);
  }

  /**
   * いくつかの記事を、まとめて既読（true）／未読（false）にする（一覧を動かして通り過ぎた記事
   * など）。1 つのトランザクションで積み、変わったことは 1 回だけ知らせる。sendo へは記事ごとに送る
   */
  async setReadMany(articleIds: readonly string[], read: boolean): Promise<void> {
    if (articleIds.length === 0) return;
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      // 書き込みが DB の列で待っている間にログインし直したら、前のアカウントの操作を積まない
      throwIfSessionEnded(session);
      for (const articleId of new Set(articleIds)) {
        await this.#ctx.enqueue(tx, {
          kind: "setArticleState",
          articleId,
          read,
          at: this.#ctx.now(),
        });
      }
    });
    this.#ctx.emit(new Set<Table>(["articles"]));
  }

  /** 記事にスターを付ける（true）／外す（false） */
  setStarred(articleId: string, starred: boolean): Promise<void> {
    return this.#write({ kind: "setArticleState", articleId, starred, at: this.#ctx.now() }, [
      "articles",
    ]);
  }

  /**
   * まとめて既読にする。押した時点で手元で未読だった記事だけを既読にし、sendo にも同期済みの
   * 範囲（最後まで同期し終えたカーソル）までだけを頼む（sync.md の 6）。カーソルの範囲に入らない
   * 記事（そのあとに届いた、そのあとに手元で既読・未読を変えた）は、ID で頼む。未読がなければ
   * 何もしない。
   *
   * 既読にした記事の ID を返す（取り消すときは、setReadMany で未読に戻す）。options で、範囲の
   * 一部に絞れる（「1 日より古いもの」）。
   */
  async markAllRead(scope: MarkReadScope, options: MarkAllReadOptions = {}): Promise<string[]> {
    this.#ctx.requireSignedIn();
    if (options.workspaceIds !== undefined || options.subscriptionIds !== undefined)
      return this.#markWorkspaceRead(scope, options);
    const session = this.#ctx.session;
    const narrowed: string[] = [];
    const bounds: (number | string)[] = [];
    if (options.publishedBefore !== undefined) {
      narrowed.push("published_at < ?");
      bounds.push(options.publishedBefore);
    }
    const op = await this.#ctx.db.transaction(async (tx) => {
      // 書き込みが DB の列で待っている間にログインし直したら、前のアカウントの操作を積まない
      throwIfSessionEnded(session);
      // 範囲の一部だけのときは、カーソルでは頼めない（カーソルは範囲のすべてを既読にする）。
      // すべて ID で頼む
      const cursor = narrowed.length === 0 ? await getCompleteCursor(tx) : null;
      const [condition, params] = scopeCondition(scope);
      const unread = await tx.all<{ id: string; read_synced: number }>(
        `select id, read_synced from articles
         where ${["read_at is null", condition, ...narrowed].join(" and ")}`,
        [...params, ...bounds],
      );
      if (unread.length === 0) return null;
      const op: Operation = {
        kind: "markRead",
        scope,
        articleIds: unread.map((row) => row.id),
        cursor,
        extraIds: unread
          .filter((row) => cursor === null || row.read_synced === 0)
          .map((row) => row.id),
        at: this.#ctx.now(),
      };
      await this.#ctx.enqueue(tx, op);
      return op;
    });
    if (op === null) return [];
    this.#ctx.emit(new Set<Table>(["articles"]));
    return op.articleIds;
  }

  async #markWorkspaceRead(
    scope: MarkReadScope,
    { workspaceIds = [], subscriptionIds, publishedBefore, expectedCursor }: MarkAllReadOptions,
  ): Promise<string[]> {
    if (workspaceIds.length === 0 || subscriptionIds?.length === 0) return [];
    const session = this.#ctx.session;
    const ids = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const subscriptions =
        subscriptionIds === undefined
          ? await workspaceSubscriptions(tx, workspaceIds, "all" in scope ? {} : scope)
          : await tx.all<{ id: string; subscription_id: string }>(
              `select id, subscription_id from feeds
             where subscription_id in (select value from json_each(?)) order by subscription_id`,
              [JSON.stringify(subscriptionIds)],
            );
      if (subscriptions.length === 0) return [];
      // 一斉操作は完了したカーソルまで。時間で絞るときは選んだ記事 ID を直接使う。
      const completeCursor = await getCompleteCursor(tx);
      if (
        expectedCursor !== undefined &&
        (expectedCursor !== completeCursor || completeCursor !== (await getSetting(tx, CURSOR_KEY)))
      ) {
        throw new ApiError(
          "invalid",
          "同期が進みました。表示の更新後にやり直してください",
          400,
          "workspace_sync_changed",
        );
      }
      const cursor = publishedBefore === undefined ? completeCursor : null;
      if (publishedBefore === undefined && cursor === null) {
        throw new ApiError(
          "invalid",
          "同期が完了してから既読にしてください",
          400,
          "sync_incomplete",
        );
      }
      const unread = await tx.all<{ id: string }>(
        `select id from articles where read_at is null
           and feed_id in (select value from json_each(?1))
           and ((?2 is null and read_synced = 1) or published_at < ?2)`,
        [JSON.stringify(subscriptions.map(({ id }) => id)), publishedBefore ?? null],
      );
      if (unread.length === 0) return [];
      const articleIds = unread.map(({ id }) => id);
      await this.#ctx.enqueue(tx, {
        kind: "markWorkspaceRead",
        subscriptionIds: subscriptions.map(({ subscription_id }) => subscription_id),
        articleIds,
        cursor,
        at: this.#ctx.now(),
      });
      return articleIds;
    });
    if (ids.length > 0) this.#ctx.emit(new Set<Table>(["articles"]));
    return ids;
  }

  /**
   * フォルダを作り、その ID を返す。ID は小文字の UUID で、sendo にもこの ID で作る（送る前も
   * 送ったあとも同じ ID で使える）。ID は呼ぶ側で決めてもよい（送り直しても二重に作らないように）。
   * sendo に同じ名前の別のフォルダがあれば、送ったときにそれにまとめる。
   */
  async createFolder(name: string, folderId: string = crypto.randomUUID()): Promise<string> {
    if (!FOLDER_ID_PATTERN.test(folderId)) {
      throw new RangeError("フォルダの ID は小文字の UUID にする");
    }
    await this.#write(
      { kind: "createFolder", folderId, name: normalizeFolderName(name), at: this.#ctx.now() },
      ["folders"],
    );
    return folderId;
  }

  renameFolder(folderId: string, name: string): Promise<void> {
    const id = this.#folderIds.get(folderId) ?? folderId;
    return this.#write({ kind: "renameFolder", folderId: id, name: normalizeFolderName(name) }, [
      "folders",
    ]);
  }

  /**
   * フォルダを消す。入っていたフィードはフォルダなしに戻す（フィードは消さない）。そのフォルダの
   * 一覧の設定も消す
   */
  deleteFolder(folderId: string): Promise<void> {
    const id = this.#folderIds.get(folderId) ?? folderId;
    return this.#writeWithListSettings(
      { kind: "deleteFolder", folderId: id },
      [...new Set([folderId, id])].map(folderListPath),
      ["folders", "feeds"],
    );
  }

  async createWorkspace(name: string, id: string = crypto.randomUUID()): Promise<string> {
    if (!FOLDER_ID_PATTERN.test(id)) {
      throw new RangeError("ワークスペースの ID は小文字の UUID にする");
    }
    const normalized = normalizeWorkspaceName(name);
    await this.#writeWorkspace(() => ({
      kind: "createWorkspace",
      workspaceId: id,
      name: normalized,
      at: this.#ctx.now(),
    }));
    return id;
  }

  renameWorkspace(id: string, name: string): Promise<void> {
    const normalized = normalizeWorkspaceName(name);
    return this.#writeWorkspace(() => ({
      kind: "renameWorkspace",
      workspaceId: id,
      name: normalized,
    }));
  }

  setDefaultWorkspace(id: string): Promise<void> {
    return this.#writeWorkspace(async (tx) => {
      await requireLocalWorkspace(tx, id);
      return { kind: "setDefaultWorkspace", workspaceId: id };
    });
  }

  deleteWorkspace(id: string): Promise<void> {
    return this.#writeWorkspace(async (tx) => {
      const defaultId = await effectiveWorkspaceDefault(tx);
      if (id === defaultId) {
        throw new ApiError(
          "invalid",
          "先に別のワークスペースをデフォルトにしてください",
          409,
          "workspace_is_default",
        );
      }
      const [member] = await tx.all("select 1 from feeds where workspace_id = ? limit 1", [id]);
      if (member !== undefined) {
        throw new ApiError(
          "invalid",
          "購読を先に移動するか解除してください",
          409,
          "workspace_not_empty",
        );
      }
      return { kind: "deleteWorkspace", workspaceId: id };
    });
  }

  moveFeedToWorkspace(
    feedId: string,
    subscriptionId: string,
    workspaceId: string | null,
  ): Promise<void> {
    return this.#writeWorkspace(async (tx) => {
      const [feed] = await tx.all("select 1 from feeds where id = ? and subscription_id = ?", [
        feedId,
        subscriptionId,
      ]);
      if (feed === undefined) {
        throw new ApiError("not_found", "購読が変わったため、現在の購読を選び直してください");
      }
      if (workspaceId !== null) await requireLocalWorkspace(tx, workspaceId);
      return {
        kind: "moveFeedToWorkspace",
        feedId,
        subscriptionId,
        workspaceId,
      };
    });
  }

  async #writeWorkspace(
    build: (tx: Executor) => WorkspaceOperation | Promise<WorkspaceOperation>,
  ): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const op = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const op = await build(tx);
      await this.#ctx.enqueue(tx, op);
      return op;
    });
    this.#ctx.emit(new Set<Table>(op.kind === "moveFeedToWorkspace" ? ["feeds"] : ["workspaces"]));
  }

  /** フィードを別のフォルダに移す。null ならフォルダなし */
  moveFeed(feedId: string, folderId: string | null): Promise<void> {
    const resolved = folderId === null ? null : (this.#folderIds.get(folderId) ?? folderId);
    return this.#write({ kind: "moveFeed", feedId, folderId: resolved }, ["feeds"]);
  }

  /** 購読の表示名を変える。null なら配信元の名前に戻す */
  async renameFeed(feedId: string, displayName: string | null): Promise<void> {
    const name = displayName === null ? null : displayName.trim();
    if (name !== null && (name.length === 0 || name.length > MAX_FEED_DISPLAY_NAME_LENGTH)) {
      throw new RangeError("表示名は1〜200文字で入力してください。");
    }
    await this.#write({ kind: "renameFeed", feedId, displayName: name }, ["feeds"]);
  }

  /**
   * 購読に自動のタグを付けるか（true）／付けないか（false）を切り替える
   * （sendo の docs/decisions/auto-tagging.md の 9）。記事のタグは手元では変えない（sendo が変え、同期で届く）
   */
  async setFeedAutoTagging(feedId: string, autoTagging: boolean): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await this.#ctx.enqueue(tx, { kind: "setFeedAutoTagging", feedId, autoTagging });
    });
    this.#ctx.emit(new Set<Table>(["feeds"]));
  }

  /**
   * 購読のベルを付ける（true）／外す（false）。決まりは bells.ts の feedBellChange。すでにその状態
   * なら何もしない（代表のタブが替わって同じ頼みを送り直しても、2 回付けない）
   */
  setFeedBell(feedId: string, on: boolean): Promise<void> {
    return this.#changeBells((visible) => feedBellChange(visible, feedId, on));
  }

  /**
   * 購読のベルを、購読 AND 言葉のベルにする。言葉が空なら、購読だけのベルにする（bells.ts の
   * feedBellWordsChange）。外す操作と付ける操作を、同じトランザクションで積む
   *
   * @throws ApiError（invalid） 言葉が sendo の上限を超える（送る前に断る）
   */
  async setFeedBellWords(feedId: string, input: string): Promise<void> {
    const parsed = parseBellWords(input);
    const words = parsed === "empty" ? null : toBellWords(parsed);
    return this.#changeBells((visible) => feedBellWordsChange(visible, feedId, words));
  }

  /**
   * 言葉だけのベルを付ける（true）／外す（false）。言葉の並びや大文字と小文字が違っても、照合用の
   * 言葉が同じなら同じベル（bells.ts の wordBellChange）
   *
   * @throws ApiError（invalid） 言葉が空か、sendo の上限を超える（送る前に断る）
   */
  async setWordBell(input: string, on: boolean): Promise<void> {
    const words = toBellWords(parseBellWords(input));
    return this.#changeBells((visible) => wordBellChange(visible, words, on));
  }

  /** 手元に見えるベルを 1 つ外す。もう見えなければ何もしない */
  removeBell(bellId: string): Promise<void> {
    return this.#changeBells((visible) => bellRemoval(visible, bellId));
  }

  /** 手元に見えるベルへの変更を決めて、外す操作と付ける操作を同じトランザクションで積む */
  async #changeBells(plan: (visible: Bell[]) => BellChange): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const changed = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const visible = await listBells(tx);
      const { remove, add } = plan(visible);
      if (add !== undefined && visible.length - remove.length >= MAX_BELLS) {
        throw new ApiError("invalid", `ベルは ${MAX_BELLS} 個まで付けられます。`);
      }
      const at = this.#ctx.now();
      for (const bell of remove) {
        await this.#ctx.enqueue(tx, {
          kind: "setBell",
          ...bellTarget(bell),
          bellId: bell.id,
          on: false,
          at,
        });
      }
      if (add !== undefined) {
        await this.#ctx.enqueue(tx, {
          kind: "setBell",
          ...add,
          bellId: crypto.randomUUID(),
          on: true,
          at,
        });
      }
      return remove.length > 0 || add !== undefined;
    });
    if (changed) this.#ctx.emit(new Set<Table>(["bells"]));
  }

  /** 購読をやめる。記事はスターを付けたものだけが残る。そのフィードの一覧の設定も消す */
  unsubscribe(feedId: string): Promise<void> {
    return this.#writeWithListSettings(
      { kind: "unsubscribe", feedId },
      [feedListPath(feedId)],
      ["feeds", "articles", "bells"],
    );
  }

  /**
   * 操作と、なくなる一覧の設定の削除を、同じトランザクションで積む。
   */
  async #writeWithListSettings(op: Operation, paths: string[], tables: Table[]): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const removed = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await this.#ctx.enqueue(tx, op);
      return this.#enqueueListSettingsRemoval(tx, paths);
    });
    this.#ctx.emit(new Set<Table>(removed ? [...tables, "settings"] : tables));
  }

  /**
   * なくなる一覧の設定を、両方の端末の種類で消す（docs/decisions/settings.md の 3）。
   * ほかの端末が置いた設定がまだ同期で届いていないことがあるので、手元になくても送る。
   */
  async #enqueueListSettingsRemoval(
    tx: Executor,
    paths: string[],
    online = false,
  ): Promise<boolean> {
    const remove = [...new Set(paths.flatMap((path) => listSettingName(path) ?? []))];
    if (remove.length === 0) return false;
    for (const deviceType of DEVICE_TYPES) {
      await this.#dropFromSettingsSeed(tx, deviceType, remove);
      await this.#ctx.enqueue(tx, { kind: "setSettings", deviceType, put: [], remove }, online);
    }
    return true;
  }

  // --- 設定（docs/decisions/settings.md。手元にすぐ反映し、操作キューに積む） ---

  /** その端末の種類の設定の項目（手元の DB だけを読む） */
  listSettings(deviceType: DeviceType): Promise<SettingItem[]> {
    return listSyncedSettings(this.#ctx.db, deviceType);
  }

  /**
   * 設定を置く ／ 消す（既定に戻す）。名前は reader. で始める。名前の形が違う、値が大きすぎる、
   * 同じ名前が 2 度あるときは RangeError
   */
  async changeSettings(deviceType: DeviceType, change: SettingsChange): Promise<void> {
    requireDeviceType(deviceType);
    const { put, remove } = normalizeSettingsChange(change);
    if (put.length === 0 && remove.length === 0) return;
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      // 変えた項目は、移行待ちからも外す（消した項目が、移行待ちの値で戻らないように）
      await this.#dropFromSettingsSeed(tx, deviceType, [
        ...put.map((item) => item.name),
        ...remove,
      ]);
      await this.#ctx.enqueue(tx, { kind: "setSettings", deviceType, put, remove });
    });
    this.#ctx.emit(new Set<Table>(["settings"]));
  }

  /**
   * 前の版が localStorage に置いていた設定を、移行待ちとして手元に置く（docs/decisions/settings.md
   * の 9）。次に同期を最後まで終えたときに、sendo にない項目だけを送る。それまでは、手元にその
   * 名前の項目がない間、設定として使う。同じものを何度渡してもよい
   */
  async seedSettings(deviceType: DeviceType, items: SettingItem[]): Promise<void> {
    requireDeviceType(deviceType);
    const { put } = normalizeSettingsChange({ put: items });
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await setSettingsSeed(tx, put.length === 0 ? null : { deviceType, items: put });
    });
    this.#ctx.emit(new Set<Table>(["settings"]));
  }

  async #dropFromSettingsSeed(
    tx: Executor,
    deviceType: DeviceType,
    names: readonly string[],
  ): Promise<void> {
    const seed = await getSettingsSeed(tx);
    if (seed === null || seed.deviceType !== deviceType) return;
    const dropped = new Set(names);
    const items = seed.items.filter((item) => !dropped.has(item.name));
    if (items.length !== seed.items.length) await setSettingsSeed(tx, { deviceType, items });
  }

  // --- 通信が要る操作（画面では待っている間の表示を出す） ---

  /** 購読詳細に出す取得時刻を更新する。同じフィードの更新が並んだら、応答を共有する */
  async refreshFeedFetchTimes(feedId: string): Promise<FeedFetchTimes | null> {
    this.#ctx.requireSignedIn();
    const existing = this.#feedTimesRefreshes.get(feedId);
    if (existing !== undefined) return existing;
    const session = this.#ctx.session;
    const running = (async () => {
      await this.#ctx.confirmSameUser(session);
      const times = await fetchFeedTimes(this.#ctx.api, feedId, session);
      if (times === null) return null;
      return this.#ctx.db.transaction(async (tx) => {
        throwIfSessionEnded(session);
        return (await putStoredFeedFetchTimes(tx, feedId, times)) ? times : null;
      });
    })().finally(() => {
      if (this.#feedTimesRefreshes.get(feedId) === running) this.#feedTimesRefreshes.delete(feedId);
    });
    this.#feedTimesRefreshes.set(feedId, running);
    return running;
  }

  /** サイトの URL から、購読できるフィードの候補を探す */
  discoverFeeds(url: string): Promise<FeedCandidate[]> {
    this.#ctx.requireSignedIn();
    return discoverFeeds(this.#ctx.api, url, this.#ctx.session);
  }

  /**
   * 購読する前に、URL を購読したときに入るもの（ふつうのフィードか、一覧のページで見つかる記事）を
   * 調べる。sendo の状態は変えない
   */
  previewSubscription(url: string): Promise<SubscriptionPreview> {
    this.#ctx.requireSignedIn();
    return previewSubscription(this.#ctx.api, url, this.#ctx.session);
  }

  /**
   * フィードを購読し、手元にもすぐ入れる（記事は次の同期で届く）。folderId には、手元で作った
   * ばかりのフォルダも渡せる。まだ sendo に作っていなければ、フォルダなしで購読してから、
   * 操作キューでそのフォルダに移す（フォルダを作る操作のあとに送る）。
   *
   * sitemapPrefixes は、プレビューがサイトマップの区切りの候補を返した URL で、選んだ区切り（1〜5 個）。
   * 渡すとサイトマップの方式のフィードとして購読する。null なら付けない（ふつうのフィードか、カードの方式）。
   *
   * 返すのは手元の状態（応答を待っている間にした操作を重ねたもの）。待っている間に購読を
   * やめていれば null。
   */
  async subscribe(
    url: string,
    folderId: string | null = null,
    workspace: string | null | { useDefault: true } = null,
    sitemapPrefixes: readonly string[] | null = null,
  ): Promise<Feed | null> {
    this.#ctx.requireSignedIn();
    const workspaceId = typeof workspace === "string" ? workspace : null;
    const { feed, workspacesChanged } = await this.#online(
      async (signal) => {
        const wanted = folderId === null ? null : (this.#folderIds.get(folderId) ?? folderId);
        // 呼ぶ前に積んだフォルダの作成は、ここまでに送ってある。sendo にあるフォルダにだけ、
        // そのまま購読する（あとから作った、断られて消えたフォルダには、購読してから移す）
        const ready = wanted !== null && (await this.#isFolderOnSendo(wanted));
        return subscribe(
          this.#ctx.db,
          this.#ctx.api,
          { url, folderId: ready ? wanted : null, workspaceId, sitemapPrefixes },
          signal,
          async (tx, feed) => {
            // sendo はすでに購読していたフィードのフォルダを変えずに返すので、ここで移す。
            // ただし、待っている間にこのフィードを操作していたら（移動、購読の停止）、そちらを採る。
            // 移す先のフォルダを待っている間に消していたら、移さない（フォルダなしのまま）。
            // 待っている間の操作は、この列が空くまで送られないので、必ずキューに残っている
            const [later] = await tx.all<{ id: number }>(
              "select id from pending_ops where key = ? and kind in ('moveFeed', 'unsubscribe') limit 1",
              [feed.id],
            );
            const [target] =
              wanted === null
                ? [{ id: null }]
                : await tx.all<{ id: string }>("select id from folders where id = ?", [wanted]);
            if (feed.folderId !== wanted && later === undefined && target !== undefined) {
              await this.#ctx.enqueue(
                tx,
                { kind: "moveFeed", feedId: feed.id, folderId: wanted },
                true,
              );
            }
          },
        );
      },
      async (tx) => {
        if (workspaceId !== null) await requireLocalWorkspace(tx, workspaceId);
      },
    );
    this.#ctx.emit(new Set<Table>(workspacesChanged ? ["feeds", "workspaces"] : ["feeds"]));
    return feed;
  }

  /** 手元にあり、作る操作をもう送り終えたフォルダか（sendo にもある） */
  async #isFolderOnSendo(folderId: string): Promise<boolean> {
    const rows = await this.#ctx.db.all(
      `select 1 from folders where id = ?1 and not exists (
         select 1 from pending_ops where kind = 'createFolder' and key = ?1
       )`,
      [folderId],
    );
    return rows.length > 0;
  }

  /** OPML を取り込む。sendo が順に登録し、フィードと記事は次からの同期で届く */
  importOpml(xml: string): Promise<OpmlImportResult> {
    this.#ctx.requireSignedIn();
    return this.#online((signal) => importOpml(this.#ctx.api, xml, signal));
  }

  /** Discord の購読をやめる。記事の削除は、スター付きも含めて次の差分同期で届く。 */
  unsubscribeDiscord(userId: string, feedId: string): Promise<void> {
    return this.#removeDiscordSubscriptions(userId, async (signal) => {
      await unsubscribeDiscord(this.#ctx.api, feedId, signal);
      return [feedId];
    });
  }

  /** Discord との接続を解除する。解除する一覧は、送る前に sendo で確かめる。 */
  disconnectDiscord(userId: string): Promise<void> {
    return this.#removeDiscordSubscriptions(userId, async (signal) => {
      const { subscriptions } = await getDiscord(this.#ctx.api, signal);
      await this.#ctx.confirmSameUser(signal);
      await disconnectDiscord(this.#ctx.api, signal);
      return subscriptions.map(({ feedId }) => feedId);
    });
  }

  async #removeDiscordSubscriptions(
    userId: string,
    remove: (signal: AbortSignal) => Promise<string[]>,
  ): Promise<void> {
    if (this.#ctx.user?.id !== userId) {
      throw new ApiError("unauthorized", "別のユーザーでログインしていたので、送らなかった");
    }
    const removed = await this.#online(async (signal) => {
      const feedIds = await remove(signal);
      return this.#ctx.db.transaction(async (tx) => {
        throwIfSessionEnded(signal);
        return this.#enqueueListSettingsRemoval(tx, feedIds.map(feedListPath), true);
      });
    });
    if (removed) this.#ctx.emit(new Set<Table>(["settings"]));
  }

  /**
   * 通信が要る操作を、呼んだ順を守って行う。呼んだ時点までに積んだ操作を先に送り、そのあとに
   * 積んだ操作は、この操作が終わるまで送らない（応答を書き込むときに、上に重ね直す）。
   * sendo とのやり取りの列の中で行う。
   */
  async #online<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    prepare?: (tx: Executor) => Promise<void>,
  ): Promise<T> {
    const signal = this.#ctx.session;
    const barrier = { id: this.#ctx.lastOpId };
    this.#ctx.barriers.add(barrier);
    // 呼ぶ前に始めた書き込みは、まだ積み終えていなくても、DB の列ではこれより前に並んでいる。
    // 列の中で、それらを含む最後の番号まで境界を上げる（あとから呼んだ書き込みより前に済む）
    const ready = this.#ctx.db.transaction(async (tx) => {
      barrier.id = Math.max(barrier.id, await lastPendingId(tx));
      await prepare?.(tx);
    });
    ready.catch(() => undefined);
    try {
      return await this.#ctx.exclusive(async () => {
        await ready;
        // 別のユーザーでログインしていたら、頼まれた操作（前のユーザーのためのもの）は送らない
        if ((await this.#confirmUser(signal)) !== signal) {
          throw new ApiError("unauthorized", "別のユーザーでログインしていたので、送らなかった");
        }
        // 呼んだ時点までの操作と、先に呼んだ通信が要る操作が積んだ操作を、先に送る
        await this.#push(signal, (id) => id <= barrier.id || this.#ctx.onlineOps.has(id));
        return fn(signal);
      });
    } finally {
      this.#ctx.barriers.delete(barrier);
    }
  }

  async #write(op: Operation, tables: Table[]): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      // 書き込みが DB の列で待っている間にログインし直したら、前のアカウントの操作を積まない
      throwIfSessionEnded(session);
      await this.#ctx.enqueue(tx, op);
    });
    if (tables.length > 0) this.#ctx.emit(new Set(tables));
  }

  // --- 読み出し（手元の DB だけ） ---

  listFolders(): Promise<Folder[]> {
    return listFolders(this.#ctx.db);
  }

  workspaceData() {
    return this.#ctx.db.transaction(async (tx) => {
      const defaultWorkspaceId = await effectiveWorkspaceDefault(tx);
      const [
        workspaces,
        available,
        useDefaultOnSubscribe,
        feeds,
        autoTagging,
        folders,
        cursor,
        completeCursor,
      ] = await Promise.all([
        listWorkspaces(tx, defaultWorkspaceId),
        workspacesAvailable(tx),
        defaultWorkspaceOnSubscribe(tx),
        listFeeds(tx),
        autoTaggingAvailable(tx),
        listFolders(tx),
        getSetting(tx, CURSOR_KEY),
        getCompleteCursor(tx),
      ]);
      return {
        workspaces,
        defaultWorkspaceId,
        defaultWorkspaceOnSubscribe: useDefaultOnSubscribe,
        available,
        feeds,
        /** 購読ごとに、自動のタグを付けないを選べるか */
        autoTaggingAvailable: autoTagging,
        folders,
        complete: cursor !== null && cursor === completeCursor,
      };
    });
  }

  listWorkspaces(): Promise<Workspace[]> {
    return listWorkspaces(this.#ctx.db);
  }

  workspacesAvailable(): Promise<boolean> {
    return workspacesAvailable(this.#ctx.db);
  }

  listFeeds(): Promise<Feed[]> {
    return listFeeds(this.#ctx.db);
  }

  listLatestArticleDates(): Promise<Map<string, number>> {
    return listLatestArticleDates(this.#ctx.db);
  }

  /** 保存済みの取得時刻。まだ時刻を確認していなければ null */
  getFeedFetchTimes(feedId: string): Promise<FeedFetchTimes | null> {
    return getStoredFeedFetchTimes(this.#ctx.db, feedId);
  }

  listSavedPages(hideStarred = false): Promise<SavedPage[]> {
    return listSavedPages(this.#ctx.db, hideStarred);
  }

  /**
   * 記事の画面に出すタグを、今あるタグごとに、タグを作った順に返す（付いているか、手直しがあるか。
   * まだ送っていない手の操作を重ねたもの。docs/decisions/tags.md の 3・5）
   */
  listArticleTags(articleId: string): Promise<ArticleTagView[]> {
    return listArticleTagViews(this.#ctx.db, articleId);
  }

  /** 手元のタグを、作った順に返す（Manage semantic tags の今あるタグ。docs/decisions/tags.md の 8） */
  listTags(): Promise<Tag[]> {
    return listTags(this.#ctx.db);
  }

  /**
   * タグの候補を、記事の数の多い順に sendo から読む（docs/decisions/tags.md の 4・8）。届かなければ
   * ApiError（network）
   */
  listTagCandidates(): Promise<TagCandidate[]> {
    this.#ctx.requireSignedIn();
    return fetchTagCandidates(this.#ctx.api, this.#ctx.session);
  }

  /**
   * Manage semantic tags で押した候補への操作を、渡された順に 1 件ずつ sendo に送り、1 件ごとの結果を
   * 返す（docs/decisions/tags.md の 4）。画面は押した分をタブのメモリーに並べ、そのとき並んでいる分を
   * まとめて渡す。
   *
   * - 1 件ごとに、送る前に sendo のセッションのユーザーを確かめる（docs/decisions/local-first.md の 6）。
   *   まとめて 1 回にすると、送る間に別のタブで別のユーザーでログインしたとき、残りがそのユーザーに
   *   書かれる
   * - userId は、画面が押したときの手元のユーザー。確かめたあとの手元のユーザーが userId でなければ
   *   （送っている途中に別のユーザーに替わった）送らない。手元を消す知らせより先に結果が届いても、
   *   前のユーザーの候補を次のユーザーに書かない
   * - 1 件の失敗（上限、届かない）では、残りを止めない。401 なら、残りは送らずに同じ失敗で返す。
   *   送っている途中に手元の DB を消したら（ログアウト、ユーザーの切り替え）、残りは送らずに
   *   code が account_changed の失敗で返す（画面は一覧に戻さずに捨てる）
   * - 手元には書かず、積んである操作とも関わらないので、同期の列には並ばない（長い同期や、ほかの操作の
   *   失敗に待たされない）。作ったタグと、自動で付いた記事のタグは同期で手元に入る（Web では、タグに
   *   する操作が 1 つでも成功したら、送り終えたあとに同期を 1 回頼む）
   */
  async applyTagCandidates(
    userId: string,
    actions: readonly TagCandidateAction[],
  ): Promise<TagCandidateResult[]> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const results: TagCandidateResult[] = [];
    let stopped: TagCandidateResult | null = null;
    for (const action of actions) {
      if (stopped === null && (session.aborted || this.#ctx.user?.id !== userId)) {
        stopped = toCandidateFailure(sessionEnded());
      }
      if (stopped !== null) {
        results.push(stopped);
        continue;
      }
      try {
        await this.#ctx.confirmSameUser(session);
        if (this.#ctx.user?.id !== userId) throw sessionEnded();
        if (action.kind === "promote") {
          const { tag } = await createTag(this.#ctx.api, { name: action.label }, session);
          results.push({ ok: true, tagId: tag.id });
        } else {
          await rejectTagCandidate(this.#ctx.api, action.key, session);
          results.push({ ok: true });
        }
      } catch (error) {
        const failure = toCandidateFailure(
          session.aborted || this.#ctx.user?.id !== userId ? sessionEnded() : error,
        );
        results.push(failure);
        if (session.aborted || failure.kind === "unauthorized") stopped = failure;
      }
    }
    return results;
  }

  /**
   * Manage semantic tags の作る欄で打った名前と説明で、タグを作る（docs/decisions/tags.md の 4。POST /tags）。
   * 答えを待って 1 件ずつ送り、操作キューには積まない（オフラインで押しても、あとで勝手には作らない）。
   * 候補の並び（applyTagCandidates）とは別に送るので、並びを送っている間に呼んでも、どちらも送る。
   *
   * - 送る前に、名前と説明を手元でも確かめる（画面が確かめてから呼ぶので、念のため）。外れていれば
   *   ApiError（invalid）で投げ、送らない
   * - userId は、画面が押したときの手元のユーザー。送る前に sendo のセッションのユーザーを確かめ
   *   （docs/decisions/local-first.md の 6）、違えば送らずに手元を消してそのユーザーに替える。送る前か送って
   *   いる途中に手元の DB を消した（ログアウト、ユーザーの切り替え）か、手元のユーザーが userId でなければ、
   *   code が account_changed の ApiError（unauthorized）で投げる（画面は結果も入力も捨てる）
   * - 手元には書かない。作ったタグは同期で手元に入る（Web では、作れたら同期を 1 回頼む）
   */
  createNamedTag(userId: string, name: string, description: string): Promise<CreatedTag> {
    const input = parseTagInput(name, description);
    if (isTagInputProblem(input)) {
      return Promise.reject(
        new ApiError(
          "invalid",
          `タグの${input.field === "name" ? "名前" : "説明"}が決まりに合わない`,
        ),
      );
    }
    return this.#readForUser(userId, (session) => createTag(this.#ctx.api, input, session));
  }

  /**
   * Manage semantic tags の Tags の一覧の Return to candidates で、タグを消して候補に戻す（docs/decisions/tags.md
   * の 4。DELETE /tags/{id}）。答えを待って送り、操作キューには積まない（オフラインで押しても、あとで勝手には
   * 消さない）。
   *
   * - userId は、画面が押したときの手元のユーザー。送る前に sendo のセッションのユーザーを確かめ
   *   （docs/decisions/local-first.md の 6）、違えば送らずに手元を消してそのユーザーに替える。送る前か送って
   *   いる途中に手元の DB を消した（ログアウト、ユーザーの切り替え）か、手元のユーザーが userId でなければ、
   *   code が account_changed の ApiError（unauthorized）で投げる（画面は結果を捨てる）。送る前に消したら、
   *   送らない（次のユーザーのタグを消さない）
   * - 204 と 404（ほかの端末ですでに消した）は、戻したものとして返る
   * - 手元には書かない。タグとそのタグの記事のタグは、同期で sendo の消した印を受けて消える（Web では、戻せたら
   *   同期を 1 回頼む）
   */
  returnTagToCandidates(userId: string, tagId: string): Promise<void> {
    return this.#readForUser(userId, (session) => deleteTag(this.#ctx.api, tagId, session));
  }

  /**
   * 読書の記録の期間の集計を sendo から読む（Dashboard の画面。docs/decisions/dashboard.md の 2・5）。切り口ごと
   * の 3 回を 1 つの読み込みにし、手元には置かない。
   *
   * - userId は、画面が読み始めたときの手元のユーザー。手元のユーザーが userId でなければ読まない
   * - 読む前に、sendo のセッションのユーザーを確かめる（docs/decisions/local-first.md の 6）。違えば、手元を
   *   消してそのユーザーに替え（ユーザーの切り替えと同じ）、読まない
   * - 読んでいる途中に手元の DB を消した（ログアウト、ユーザーの切り替え）か、手元のユーザーが替わったら、
   *   答えを返さない
   *
   * どれも code が account_changed の ApiError（unauthorized）で投げる。手元には書かず、積んである操作とも
   * 関わらないので、同期の列には並ばない
   */
  summarizeReading(userId: string, query: ReadingSummaryQuery): Promise<ReadingSummary> {
    return this.#readForUser(userId, (session) =>
      readReadingSummary(this.#ctx.api, query, session),
    );
  }

  /**
   * 利用者の健全性の指標の今の判定を sendo から読む（Dashboard の Issues のタブ。
   * docs/decisions/dashboard-issues.md の 8）。手元には置かない。読む前の確かめと、ユーザーが替わったときの扱いは
   * summarizeReading と同じ（どれも code が account_changed の ApiError（unauthorized）で投げる）
   */
  checkUserHealth(userId: string, query: UserHealthQuery): Promise<UserHealth> {
    return this.#readForUser(userId, (session) => readUserHealth(this.#ctx.api, query, session));
  }

  /**
   * sendo にしかないものを、画面が読み始めたときのユーザー（userId）として読む（Dashboard の画面。
   * docs/decisions/dashboard.md の 2）。手元のユーザーが userId でなければ読まない。読む前に sendo のセッションの
   * ユーザーを確かめ、違えば手元を消してそのユーザーに替える。読んでいる途中に手元の DB を消したか、手元のユーザーが
   * 替わったら、答えを返さない
   */
  async #readForUser<T>(userId: string, read: (session: AbortSignal) => Promise<T>): Promise<T> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const current = () => !session.aborted && this.#ctx.user?.id === userId;
    if (!current()) throw sessionEnded();
    try {
      await this.#ctx.confirmSameUser(session);
    } catch (error) {
      if (!current()) throw sessionEnded();
      throw error;
    }
    if (!current()) throw sessionEnded();
    let result: T;
    try {
      result = await read(session);
    } catch (error) {
      if (!current()) throw sessionEnded();
      throw error;
    }
    if (!current()) throw sessionEnded();
    return result;
  }

  /**
   * 購読の所属を変える操作（ワークスペースへ移す、購読をやめる）が、まだ送り終えずに操作キューにあるか。
   * あるうちは、sendo の所属と手元の範囲がずれているので、Dashboard は読まない（dashboard.md の 3）
   */
  hasPendingScopeChanges(): Promise<boolean> {
    return hasPendingKinds(this.#ctx.db, ["moveFeedToWorkspace", "unsubscribe"]);
  }

  /**
   * ベルを外す操作（setBell の on: false）を、まだ送り終えずに操作キューに残しているベルの ID。Dashboard の Issues は、
   * 外したベルを、外す操作を送り終えたあとに始めた読み直しの答えが届くまで出さない（dashboard-issues.md の 6）
   */
  async listPendingBellRemovals(): Promise<string[]> {
    const rows = await this.#ctx.db.all<{ id: string }>(
      `select distinct json_extract(payload, '$.bellId') as id from pending_ops
       where kind = 'setBell' and json_extract(payload, '$.on') = 0`,
    );
    return rows.map((row) => row.id);
  }

  /**
   * 記事のタグを手で付ける（on）／外す（off）／手直しを取り消して自動に戻す（auto）。手元にすぐ
   * 見せ、操作キューに積んで送る（docs/decisions/tags.md の 3）。今の見え方と同じになるだけなら
   * 積まない（付いているのに付ける、手直しがないのに戻す）
   *
   * @throws ApiError（not_found） 手元にないタグ
   * @throws RangeError state が on・off・auto のどれでもない
   */
  async setArticleTag(articleId: string, tagId: string, state: ArticleTagState): Promise<void> {
    if (state !== "on" && state !== "off" && state !== "auto") {
      throw new RangeError(`記事のタグの状態が正しくない：${String(state)}`);
    }
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const changed = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const current = (await listArticleTagViews(tx, articleId)).find((t) => t.tagId === tagId);
      if (current === undefined) throw new ApiError("not_found", "タグがありません。");
      const same =
        state === "auto"
          ? !current.manual
          : current.manual && current.attached === (state === "on");
      if (same) return false;
      await this.#ctx.enqueue(tx, { kind: "setArticleTag", articleId, tagId, state });
      return true;
    });
    if (changed) this.#ctx.emit(new Set<Table>(["tags"]));
  }

  /** 手元に見えるベル（まだ送っていない付け外しを重ねたもの）を、作った順に返す */
  listBells(): Promise<Bell[]> {
    return listBells(this.#ctx.db);
  }

  async getSavedPageForUrl(raw: string): Promise<SavedPage | null> {
    const session = this.#ctx.session;
    const url = normalizeSavedUrl(raw);
    if (url === null) return null;
    const id = await savedPageId(url);
    throwIfSessionEnded(session);
    return getSavedPage(this.#ctx.db, id);
  }

  // 記事には、この端末で頼んだその場の翻訳を重ねて返す（docs/decisions/translation.md の 6）

  async listArticles(query?: ArticleQuery): Promise<Article[]> {
    return (await listArticles(this.#ctx.db, query)).map((a) => this.#translations.overlay(a));
  }

  async getArticle(id: string, workspaceIds?: readonly string[]): Promise<Article | null> {
    const article = await getArticle(this.#ctx.db, id, workspaceIds);
    return article === null ? null : this.#translations.overlay(article);
  }

  /** 記事をまとめて読む（見つからない ID は飛ばす） */
  async getArticles(ids: readonly string[], workspaceIds?: readonly string[]): Promise<Article[]> {
    return (await getArticles(this.#ctx.db, ids, workspaceIds)).map((a) =>
      this.#translations.overlay(a),
    );
  }

  // --- 記事の翻訳を頼む（reader/translation.ts） ---

  requestTranslation(articleId: string, options?: { retranslation?: boolean }): Promise<void> {
    return this.#translations.requestTranslation(articleId, options);
  }
  /** since（ミリ秒）からあとに既読にした記事の数 */
  countReadSince(since: number, workspaceIds?: readonly string[]): Promise<number> {
    return countReadSince(this.#ctx.db, since, workspaceIds);
  }

  workspaceReadCounts(workspaceIds: readonly string[], since: number) {
    return this.#ctx.db.transaction(async (tx) => {
      const [unread, readToday, cursor] = await Promise.all([
        countUnread(tx, workspaceIds),
        countReadSince(tx, since, workspaceIds),
        getCompleteCursor(tx),
      ]);
      return { unread, readToday, cursor };
    });
  }

  countUnread(workspaceIds?: readonly string[]): Promise<UnreadCounts> {
    return countUnread(this.#ctx.db, workspaceIds);
  }

  /**
   * タグごとの、付いて見える記事の数と、そのうちの未読の数を、今の範囲で数える（サイドバーのタグの
   * 箱。docs/decisions/tags.md の 6・7）
   */
  countTags(workspaceIds?: readonly string[]): Promise<Map<string, TagCount>> {
    return countTagArticles(this.#ctx.db, workspaceIds);
  }

  // --- 記事の本文（reader/content.ts）と、古い記事の記事のタグを補う（reader/tag-backfill.ts） ---

  getArticleContent(articleId: string, source?: ContentSource): Promise<LocalArticleContent> {
    return this.#content.getArticleContent(articleId, source);
  }

  fetchArticleContent(articleId: string, source?: ContentSource): Promise<ArticleContent | null> {
    return this.#content.fetchArticleContent(articleId, source);
  }

  getTranslatedContent(articleId: string, translatedAt: number): Promise<TranslatedContent> {
    return this.#content.getTranslatedContent(articleId, translatedAt);
  }

  fetchTranslatedContent(articleId: string, translatedAt: number): Promise<TranslatedContent> {
    return this.#content.fetchTranslatedContent(articleId, translatedAt);
  }

  setOpenList(scope: ArticleScope | null, opened: OpenedList): void {
    this.#content.setOpenList(scope, opened);
  }

  prefetchArticleContents(limit?: number): Promise<number> {
    return this.#content.prefetchArticleContents(limit);
  }

  getContentStorage(): Promise<ContentStorage> {
    return this.#content.getContentStorage();
  }

  setContentStorageLimit(limit: number): Promise<ContentStorage> {
    return this.#content.setContentStorageLimit(limit);
  }

  backfillArticleTags(): Promise<void> {
    return this.#tagBackfill.backfillArticleTags();
  }

  // --- 変更の通知（reader/context.ts） ---

  onChange(listener: ChangeListener): () => void {
    return this.#ctx.onChange(listener);
  }

  onReject(listener: (rejection: RejectedOperation) => void): () => void {
    return this.#ctx.onReject(listener);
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

/** 端末の種類を確かめる（画面のワーカーの外から来た値なので） */
function requireDeviceType(value: unknown): asserts value is DeviceType {
  if (!DEVICE_TYPES.some((type) => type === value)) {
    throw new RangeError("端末の種類は mobile か desktop");
  }
}

async function requireLocalWorkspace(db: Executor, id: string): Promise<void> {
  const [row] = await db.all("select 1 from workspaces where id = ? and deleted_locally = 0", [id]);
  if (row === undefined) throw new ApiError("not_found", "ワークスペースがありません");
}

function normalizeWorkspaceName(value: string): string {
  const name = value.trim();
  if (name.length === 0 || name.length > 200) {
    throw new RangeError("ワークスペース名は1〜200文字で指定してください");
  }
  return name;
}

/**
 * フォルダ名の空白をまとめ、長すぎれば切り詰める。sendo と同じく、UTF-16 の長さで数え、
 * サロゲートペアの途中では切らない（手元と sendo で名前がずれないように）。空なら投げる。
 */
export function normalizeFolderName(value: string): string {
  const name = value.replace(/\s+/g, " ").trim();
  if (name === "") throw new RangeError("フォルダ名が空");
  let out = "";
  for (const char of name) {
    if (out.length + char.length > MAX_FOLDER_NAME_LENGTH) break;
    out += char;
  }
  return out;
}
/** 受けた言葉。sendo の上限に合わなければ、送る前に断る（文は画面にそのまま出す） */
function toBellWords(parsed: ReturnType<typeof parseBellWords>): BellWords {
  if (typeof parsed === "string") throw new ApiError("invalid", BELL_WORDS_PROBLEMS[parsed]);
  return parsed;
}

/**
 * 送っている途中で手元の DB を消した（ログアウト、ユーザーの切り替え）か、押したときのユーザーと
 * 違うので、送らなかった
 */
function sessionEnded(): ApiError {
  return new ApiError(
    "unauthorized",
    "ユーザーが替わったので送らなかった",
    undefined,
    ACCOUNT_CHANGED,
  );
}

/** 候補への操作の失敗を、ワーカーを越えて渡せる形にする */
function toCandidateFailure(error: unknown): Extract<TagCandidateResult, { ok: false }> {
  if (error instanceof ApiError) {
    return {
      ok: false,
      kind: error.kind,
      message: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
    };
  }
  // ApiError でない失敗（不具合など）は、届かなかったのではないので server にする
  return { ok: false, kind: "server", message: String(error) };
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
