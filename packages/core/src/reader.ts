/**
 * ReaderCore：core の窓口。画面（Web ではワーカーの中の窓口、src/web/）は、これを通して読み書きし、DB や sendo の
 * API に直接触れない。例外は、sendo にしかないものを扱う画面（アカウント、System など）で、core の API の窓口
 * （createAccountApi、createAdminApi）で sendo に聞く。記事の PDF も、画面のスレッドの窓口（createArticlePdfApi）で
 * 取る（docs/decisions/pdf.md の 3）。
 *
 * ReaderCore のメソッドは、ワーカーが名前で呼ぶ（READER_METHODS）ので、名前・引数・答えを変えない。処理は関心ごと
 * に packages/core/src/reader/ の下に置き、メソッドは分けた先に任せる 1 行の窓口だけにする（条件、DB や API の
 * 呼び出し、引数の既定値も書かない。scripts/check-reader-facade.mjs が確かめる）。メソッドの説明は分けた先に書く。
 *
 * どの関心をどのファイルに置くか（packages/core/src/reader/ の下）：
 * - 共有の入れ物（ログインしている人とセッション、sendo とのやり取りの列と区切り、操作を積む口、変更の通知）：
 *   context.ts の CoreContext。決まりはそのファイルの先頭のコメント
 * - 開くとき（マイグレーションと、手元に置いた状態を読む）：open.ts
 * - ログイン、ログアウト、ユーザーの切り替え、通知の登録の解除待ちの印：login.ts
 * - 同期（操作を送り、差分を取り込む）：sync.ts
 * - 書き込み：article-writes.ts（記事、保存ページ）、feed-writes.ts（フォルダ、ワークスペース、購読、ベル）、
 *   activity.ts（閲覧の記録）。共通の手順は write.ts、手元で作ったフォルダの ID の読み替えは folder-ids.ts
 * - 設定：settings.ts
 * - 通信が要る操作（購読、OPML の取り込み、Discord、取得時刻の更新）：online.ts
 * - sendo に直接頼んで答えを待つもの（タグの候補、タグを作る・戻す、Dashboard の読み出し）：sendo-requests.ts
 * - 読み出し（手元の DB だけ）：queries.ts
 * - 記事の翻訳を頼む：translation.ts。記事の本文：content.ts。古い記事の記事のタグを補う：tag-backfill.ts
 */
import type { ReadingSummary, ReadingSummaryQuery } from "./activity-summary";
import { createSendoApi } from "./api/client";
import type { ApiVersionRefusal } from "./api/errors";
import type { ContentStorage } from "./content/storage";
import type { ContentSource } from "./db/content";
import type { Database } from "./db/database";
import type { ArticleQuery, ArticleScope } from "./db/queries";
import type {
  Article,
  ArticleContent,
  ArticleTagView,
  Bell,
  DeviceType,
  Feed,
  FeedFetchTimes,
  Folder,
  LocalArticleContent,
  SavedPage,
  SettingItem,
  SettingsChange,
  Tag,
  TagCount,
  TranslatedContent,
  UnreadCounts,
  User,
  Workspace,
} from "./models";
import type {
  CreatedTag,
  FeedCandidate,
  OpmlImportResult,
  SubscriptionPreview,
  TagCandidate,
  TagCandidateAction,
  TagCandidateResult,
} from "./online";
import {
  type ArticleViewStart,
  type ArticleViewValues,
  type LinkOpenInput,
  ReadingActivity,
} from "./reader/activity";
import { ArticleWrites, type MarkAllReadOptions } from "./reader/article-writes";
import { ArticleContents, type OpenedList } from "./reader/content";
import { type ChangeListener, CoreContext } from "./reader/context";
import { FeedWrites } from "./reader/feed-writes";
import { FolderIdRemaps } from "./reader/folder-ids";
import { type DataClearReason, ReaderLogin } from "./reader/login";
import { OnlineActions } from "./reader/online";
import { openStoredState, type StoredState } from "./reader/open";
import { LocalQueries } from "./reader/queries";
import { SendoRequests } from "./reader/sendo-requests";
import { ReaderSettings } from "./reader/settings";
import { ReaderSync, type SyncResult } from "./reader/sync";
import { TagBackfill } from "./reader/tag-backfill";
import { ArticleTranslations } from "./reader/translation";
import type { ArticleTagState, MarkReadScope } from "./sync/ops";
import type { RejectedOperation } from "./sync/queue";
import type { UserHealth, UserHealthQuery } from "./user-health";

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
export type { DataClearReason } from "./reader/login";
export type { SyncResult } from "./reader/sync";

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
  readonly #login: ReaderLogin;
  readonly #sync: ReaderSync;
  readonly #content: ArticleContents;
  readonly #translations: ArticleTranslations;
  readonly #tagBackfill: TagBackfill;
  readonly #articles: ArticleWrites;
  readonly #feeds: FeedWrites;
  readonly #activity: ReadingActivity;
  readonly #settings: ReaderSettings;
  readonly #online: OnlineActions;
  readonly #requests: SendoRequests;
  readonly #queries: LocalQueries;

  /** 入れ物と分けた先を作り、開いたときに読んだ状態（open.ts）を入れる。DB には触れない */
  private constructor(options: ReaderCoreOptions, stored: StoredState) {
    this.#ctx = new CoreContext({
      db: options.db,
      api: createSendoApi({
        baseUrl: options.baseUrl,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.requestTimeoutMs === undefined ? {} : { timeoutMs: options.requestTimeoutMs }),
      }),
      now: options.now ?? Date.now,
      confirmUser: (signal) => this.#login.confirmUser(signal),
    });
    this.#ctx.setUser(stored.user);
    this.#ctx.resumeOperations(stored.lastOpId);
    this.#login = new ReaderLogin(this.#ctx, options.onDataCleared);
    this.#content = new ArticleContents(this.#ctx, options.prefetchContents ?? 0);
    this.#translations = new ArticleTranslations(this.#ctx);
    this.#tagBackfill = new TagBackfill(this.#ctx);
    const folderIds = new FolderIdRemaps(this.#ctx, stored.folderIdRemaps);
    this.#articles = new ArticleWrites(this.#ctx);
    this.#feeds = new FeedWrites(this.#ctx, folderIds);
    this.#activity = new ReadingActivity(this.#ctx);
    this.#settings = new ReaderSettings(this.#ctx);
    this.#sync = new ReaderSync(this.#ctx, {
      content: this.#content,
      translations: this.#translations,
      tagBackfill: this.#tagBackfill,
      folderIds,
    });
    this.#online = new OnlineActions(this.#ctx, folderIds);
    this.#requests = new SendoRequests(this.#ctx);
    this.#queries = new LocalQueries(this.#ctx, this.#translations);
  }

  /** DB のマイグレーションを当て、手元に置いた状態を読んでから使い始める（reader/open.ts） */
  static async open(options: ReaderCoreOptions): Promise<ReaderCore> {
    return new ReaderCore(options, await openStoredState(options.db));
  }

  // --- ログイン（reader/login.ts） ---

  isSignedIn(): boolean {
    return this.#login.isSignedIn();
  }

  currentUser(): User | null {
    return this.#login.currentUser();
  }

  restoreSession(): Promise<boolean> {
    return this.#login.restoreSession();
  }

  prepareSignIn(): Promise<void> {
    return this.#login.prepareSignIn();
  }

  signOut(): Promise<void> {
    return this.#login.signOut();
  }

  sendPendingSignOut(): Promise<boolean> {
    return this.#login.sendPendingSignOut();
  }

  isPushUnsubscribePending(): Promise<boolean> {
    return this.#login.isPushUnsubscribePending();
  }

  clearPushUnsubscribePending(): Promise<void> {
    return this.#login.clearPushUnsubscribePending();
  }

  // --- 同期（reader/sync.ts） ---

  sync(): Promise<SyncResult> {
    return this.#sync.sync();
  }

  countPending(): Promise<number> {
    return this.#sync.countPending();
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

  // --- 通信が要る操作（reader/online.ts。画面では待っている間の表示を出す） ---

  refreshFeedFetchTimes(feedId: string): Promise<FeedFetchTimes | null> {
    return this.#online.refreshFeedFetchTimes(feedId);
  }

  discoverFeeds(url: string): Promise<FeedCandidate[]> {
    return this.#online.discoverFeeds(url);
  }

  previewSubscription(url: string): Promise<SubscriptionPreview> {
    return this.#online.previewSubscription(url);
  }

  subscribe(
    url: string,
    folderId?: string | null,
    workspace?: string | null | { useDefault: true },
    sitemapPrefixes?: readonly string[] | null,
  ): Promise<Feed | null> {
    return this.#online.subscribe(url, folderId, workspace, sitemapPrefixes);
  }

  importOpml(xml: string): Promise<OpmlImportResult> {
    return this.#online.importOpml(xml);
  }

  unsubscribeDiscord(userId: string, feedId: string): Promise<void> {
    return this.#online.unsubscribeDiscord(userId, feedId);
  }

  disconnectDiscord(userId: string): Promise<void> {
    return this.#online.disconnectDiscord(userId);
  }

  // --- sendo に直接頼んで答えを待つもの（reader/sendo-requests.ts） ---

  listTagCandidates(): Promise<TagCandidate[]> {
    return this.#requests.listTagCandidates();
  }

  applyTagCandidates(
    userId: string,
    actions: readonly TagCandidateAction[],
  ): Promise<TagCandidateResult[]> {
    return this.#requests.applyTagCandidates(userId, actions);
  }

  createNamedTag(userId: string, name: string, description: string): Promise<CreatedTag> {
    return this.#requests.createNamedTag(userId, name, description);
  }

  returnTagToCandidates(userId: string, tagId: string): Promise<void> {
    return this.#requests.returnTagToCandidates(userId, tagId);
  }

  summarizeReading(userId: string, query: ReadingSummaryQuery): Promise<ReadingSummary> {
    return this.#requests.summarizeReading(userId, query);
  }

  checkUserHealth(userId: string, query: UserHealthQuery): Promise<UserHealth> {
    return this.#requests.checkUserHealth(userId, query);
  }

  // --- 読み出し（reader/queries.ts。手元の DB だけ） ---

  listFolders(): Promise<Folder[]> {
    return this.#queries.listFolders();
  }

  workspaceData() {
    return this.#queries.workspaceData();
  }

  listWorkspaces(): Promise<Workspace[]> {
    return this.#queries.listWorkspaces();
  }

  workspacesAvailable(): Promise<boolean> {
    return this.#queries.workspacesAvailable();
  }

  listFeeds(): Promise<Feed[]> {
    return this.#queries.listFeeds();
  }

  listLatestArticleDates(): Promise<Map<string, number>> {
    return this.#queries.listLatestArticleDates();
  }

  getFeedFetchTimes(feedId: string): Promise<FeedFetchTimes | null> {
    return this.#queries.getFeedFetchTimes(feedId);
  }

  listSavedPages(hideStarred?: boolean): Promise<SavedPage[]> {
    return this.#queries.listSavedPages(hideStarred);
  }

  listArticleTags(articleId: string): Promise<ArticleTagView[]> {
    return this.#queries.listArticleTags(articleId);
  }

  listTags(): Promise<Tag[]> {
    return this.#queries.listTags();
  }

  hasPendingScopeChanges(): Promise<boolean> {
    return this.#queries.hasPendingScopeChanges();
  }

  listPendingBellRemovals(): Promise<string[]> {
    return this.#queries.listPendingBellRemovals();
  }

  listBells(): Promise<Bell[]> {
    return this.#queries.listBells();
  }

  getSavedPageForUrl(raw: string): Promise<SavedPage | null> {
    return this.#queries.getSavedPageForUrl(raw);
  }

  listArticles(query?: ArticleQuery): Promise<Article[]> {
    return this.#queries.listArticles(query);
  }

  getArticle(id: string, workspaceIds?: readonly string[]): Promise<Article | null> {
    return this.#queries.getArticle(id, workspaceIds);
  }

  getArticles(ids: readonly string[], workspaceIds?: readonly string[]): Promise<Article[]> {
    return this.#queries.getArticles(ids, workspaceIds);
  }

  countReadSince(since: number, workspaceIds?: readonly string[]): Promise<number> {
    return this.#queries.countReadSince(since, workspaceIds);
  }

  workspaceReadCounts(workspaceIds: readonly string[], since: number) {
    return this.#queries.workspaceReadCounts(workspaceIds, since);
  }

  countUnread(workspaceIds?: readonly string[]): Promise<UnreadCounts> {
    return this.#queries.countUnread(workspaceIds);
  }

  countTags(workspaceIds?: readonly string[]): Promise<Map<string, TagCount>> {
    return this.#queries.countTags(workspaceIds);
  }

  // --- 記事の翻訳を頼む（reader/translation.ts） ---

  requestTranslation(articleId: string, options?: { retranslation?: boolean }): Promise<void> {
    return this.#translations.requestTranslation(articleId, options);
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

  onApiVersionRefusal(listener: (refusal: ApiVersionRefusal) => void): () => void {
    return this.#ctx.onApiVersionRefusal(listener);
  }
}
