/**
 * 読み出し（手元の DB だけを読み、ネットワークを待たない。docs/decisions/local-first.md の 1）：フォルダ、
 * ワークスペース、購読、記事、保存ページ、タグ、ベル、数。ReaderCore の窓口から呼ぶ。記事には、この端末で頼んだ
 * その場の翻訳を重ねて返す（docs/decisions/translation.md の 6。./translation.ts）。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。
 */

import { listBells } from "../db/bells";
import { getStoredFeedFetchTimes } from "../db/feed-fetch-times";
import { autoTaggingAvailable } from "../db/feeds";
import {
  type ArticleQuery,
  countReadSince,
  countTagArticles,
  countUnread,
  getArticle,
  getArticles,
  listArticles,
  listFeeds,
  listFolders,
  listLatestArticleDates,
} from "../db/queries";
import { getSavedPage, listSavedPages } from "../db/saved-pages";
import { getSetting } from "../db/settings";
import { CURSOR_KEY } from "../db/synced";
import { listArticleTagViews, listTags } from "../db/tags";
import {
  defaultWorkspaceOnSubscribe,
  effectiveWorkspaceDefault,
  listWorkspaces,
  workspacesAvailable,
} from "../db/workspaces";
import type {
  Article,
  ArticleTagView,
  Bell,
  Feed,
  FeedFetchTimes,
  Folder,
  SavedPage,
  Tag,
  TagCount,
  UnreadCounts,
  Workspace,
} from "../models";
import { normalizeSavedUrl, savedPageId } from "../saved";
import { getCompleteCursor } from "../sync/pull";
import { hasPendingKinds } from "../sync/queue";
import { type CoreContext, throwIfSessionEnded } from "./context";
import type { ArticleTranslations } from "./translation";

export class LocalQueries {
  readonly #ctx: CoreContext;
  readonly #translations: ArticleTranslations;

  constructor(ctx: CoreContext, translations: ArticleTranslations) {
    this.#ctx = ctx;
    this.#translations = translations;
  }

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
}
