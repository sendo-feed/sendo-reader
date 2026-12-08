/**
 * ReaderCore：ログイン、同期、手元の DB の読み出し、変更の通知をまとめる core の窓口。画面（Web では
 * ワーカーの中の窓口、src/web/）は、これを通して読み書きし、DB や sendo の API に直接触れない。
 * 例外は、sendo にしかないものを扱う画面（アカウント、System など）で、core の API の窓口（createAccountApi、
 * createAdminApi）で sendo に聞く。記事の PDF も、画面のスレッドの窓口（createArticlePdfApi）で取る
 * （docs/decisions/pdf.md の 3）。
 *
 * 処理は関心ごとに packages/core/src/reader/ の下に分けていく（記事の本文は reader/content.ts、翻訳を頼むのは
 * reader/translation.ts、記事のタグを補うのは reader/tag-backfill.ts、書き込みは reader/article-writes.ts・
 * reader/feed-writes.ts・reader/activity.ts、設定は reader/settings.ts）。分けた処理の ReaderCore のメソッドは、
 * 分けた先に任せる窓口だけにし、名前・引数・答えを変えない（ワーカーが名前で呼ぶ。READER_METHODS）。メソッドの
 * 説明は分けた先に書く。分けた先と共有するもの（ログインしている人とセッション、書き込みの列、変更の通知など）は
 * 入れ物（reader/context.ts の CoreContext）にだけ置く。決まりはそのファイルの先頭のコメント
 */
import { disconnectDiscord, getDiscord, unsubscribeDiscord } from "./account";
import {
  type ReadingSummary,
  type ReadingSummaryQuery,
  readReadingSummary,
} from "./activity-summary";
import { ApiError, createSendoApi } from "./api/client";
import type { ContentStorage } from "./content/storage";
import { clearArticleViews } from "./db/article-views";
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
import { clearSavedPages, getSavedPage, listSavedPages } from "./db/saved-pages";
import { migrate } from "./db/schema";
import { deleteSetting, getSetting, setSetting } from "./db/settings";
import { CURSOR_KEY } from "./db/synced";
import { getSettingsSeed, hasSyncedSetting, setSettingsSeed } from "./db/synced-settings";
import { clearTags, listArticleTagViews, listTags } from "./db/tags";
import {
  defaultWorkspaceOnSubscribe,
  effectiveWorkspaceDefault,
  listWorkspaces,
  workspacesAvailable,
} from "./db/workspaces";
import {
  type Article,
  type ArticleContent,
  type ArticleTagView,
  type Bell,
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
  type ArticleViewStart,
  type ArticleViewValues,
  type LinkOpenInput,
  ReadingActivity,
} from "./reader/activity";
import { ArticleWrites, type MarkAllReadOptions } from "./reader/article-writes";
import { ArticleContents, CONTENT_STORAGE_LIMIT_KEY, type OpenedList } from "./reader/content";
import { type ChangeListener, CoreContext, throwIfSessionEnded } from "./reader/context";
import { FeedWrites, requireLocalWorkspace } from "./reader/feed-writes";
import { FolderIdRemaps } from "./reader/folder-ids";
import { enqueueListSettingsRemoval, ReaderSettings } from "./reader/settings";
import { TagBackfill } from "./reader/tag-backfill";
import { ArticleTranslations } from "./reader/translation";
import { normalizeSavedUrl, savedPageId } from "./saved";
import { feedListPath } from "./settings";
import { type ArticleTagState, getFolderIdRemaps, type MarkReadScope } from "./sync/ops";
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

export type { ArticleViewStart, ArticleViewValues, LinkOpenInput } from "./reader/activity";
export type { MarkAllReadOptions } from "./reader/article-writes";
export { DEFAULT_PREFETCH_CONTENTS, type OpenedList } from "./reader/content";
export type { ChangeListener } from "./reader/context";
export {
  MAX_BELLS,
  MAX_FEED_DISPLAY_NAME_LENGTH,
  MAX_FOLDER_NAME_LENGTH,
  normalizeFolderName,
} from "./reader/feed-writes";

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
  readonly #folderIds: FolderIdRemaps;
  readonly #articles: ArticleWrites;
  readonly #feeds: FeedWrites;
  readonly #activity: ReadingActivity;
  readonly #settings: ReaderSettings;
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
    this.#folderIds = new FolderIdRemaps(this.#ctx);
    this.#articles = new ArticleWrites(this.#ctx);
    this.#feeds = new FeedWrites(this.#ctx, this.#folderIds);
    this.#activity = new ReadingActivity(this.#ctx);
    this.#settings = new ReaderSettings(this.#ctx);
    this.#ctx.onSessionEnd(() => {
      this.#syncing = null;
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
      core.#folderIds.remember(from, to);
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
      onRemap: ({ from, to }) => this.#folderIds.remember(from, to),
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

  // --- 書き込み（reader/article-writes.ts、feed-writes.ts、activity.ts。送るのは sync()） ---

  savePage(rawUrl: string, rawTitle?: string): Promise<SavedPage> {
    return this.#articles.savePage(rawUrl, rawTitle);
  }

  unsavePage(id: string): Promise<void> {
    return this.#articles.unsavePage(id);
  }

  beginArticleView(articleId: string, eventId?: string): Promise<ArticleViewStart> {
    return this.#activity.beginArticleView(articleId, eventId);
  }

  touchArticleView(view: ArticleViewValues): Promise<void> {
    return this.#activity.touchArticleView(view);
  }

  recordArticleView(view: ArticleViewValues): Promise<void> {
    return this.#activity.recordArticleView(view);
  }

  recordLinkOpen(input: LinkOpenInput, eventId?: string): Promise<void> {
    return this.#activity.recordLinkOpen(input, eventId);
  }

  setRead(articleId: string, read: boolean): Promise<void> {
    return this.#articles.setRead(articleId, read);
  }

  setReadMany(articleIds: readonly string[], read: boolean): Promise<void> {
    return this.#articles.setReadMany(articleIds, read);
  }

  setStarred(articleId: string, starred: boolean): Promise<void> {
    return this.#articles.setStarred(articleId, starred);
  }

  markAllRead(scope: MarkReadScope, options?: MarkAllReadOptions): Promise<string[]> {
    return this.#articles.markAllRead(scope, options);
  }

  setArticleTag(articleId: string, tagId: string, state: ArticleTagState): Promise<void> {
    return this.#articles.setArticleTag(articleId, tagId, state);
  }

  createFolder(name: string, folderId?: string): Promise<string> {
    return this.#feeds.createFolder(name, folderId);
  }

  renameFolder(folderId: string, name: string): Promise<void> {
    return this.#feeds.renameFolder(folderId, name);
  }

  deleteFolder(folderId: string): Promise<void> {
    return this.#feeds.deleteFolder(folderId);
  }

  createWorkspace(name: string, id?: string): Promise<string> {
    return this.#feeds.createWorkspace(name, id);
  }

  renameWorkspace(id: string, name: string): Promise<void> {
    return this.#feeds.renameWorkspace(id, name);
  }

  setDefaultWorkspace(id: string): Promise<void> {
    return this.#feeds.setDefaultWorkspace(id);
  }

  deleteWorkspace(id: string): Promise<void> {
    return this.#feeds.deleteWorkspace(id);
  }

  moveFeedToWorkspace(
    feedId: string,
    subscriptionId: string,
    workspaceId: string | null,
  ): Promise<void> {
    return this.#feeds.moveFeedToWorkspace(feedId, subscriptionId, workspaceId);
  }

  moveFeed(feedId: string, folderId: string | null): Promise<void> {
    return this.#feeds.moveFeed(feedId, folderId);
  }

  renameFeed(feedId: string, displayName: string | null): Promise<void> {
    return this.#feeds.renameFeed(feedId, displayName);
  }

  setFeedAutoTagging(feedId: string, autoTagging: boolean): Promise<void> {
    return this.#feeds.setFeedAutoTagging(feedId, autoTagging);
  }

  setFeedBell(feedId: string, on: boolean): Promise<void> {
    return this.#feeds.setFeedBell(feedId, on);
  }

  setFeedBellWords(feedId: string, input: string): Promise<void> {
    return this.#feeds.setFeedBellWords(feedId, input);
  }

  setWordBell(input: string, on: boolean): Promise<void> {
    return this.#feeds.setWordBell(input, on);
  }

  removeBell(bellId: string): Promise<void> {
    return this.#feeds.removeBell(bellId);
  }

  unsubscribe(feedId: string): Promise<void> {
    return this.#feeds.unsubscribe(feedId);
  }

  // --- 設定（reader/settings.ts） ---

  listSettings(deviceType: DeviceType): Promise<SettingItem[]> {
    return this.#settings.list(deviceType);
  }

  changeSettings(deviceType: DeviceType, change: SettingsChange): Promise<void> {
    return this.#settings.change(deviceType, change);
  }

  seedSettings(deviceType: DeviceType, items: SettingItem[]): Promise<void> {
    return this.#settings.seed(deviceType, items);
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
        const wanted = folderId === null ? null : this.#folderIds.resolve(folderId);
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
        return enqueueListSettingsRemoval(this.#ctx, tx, feedIds.map(feedListPath), true);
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
