import {
  type Article,
  type ArticleTranslation,
  type Feed,
  type Folder,
  type TagCount,
  TRANSLATION_STATUSES,
  type UnreadCounts,
} from "../models";
import type { Executor, SqlValue } from "./database";
import { fetchStateFromRow } from "./feeds";
import { visibleArticleTagsSql } from "./tags";

/** 画面のための読み出し。手元の DB だけを読み、ネットワークは待たない */

export interface ArticleQuery {
  /** 表示対象のワークスペース。省略はすべて、空配列は表示対象なし */
  workspaceIds?: readonly string[] | undefined;
  /** このフィードの記事だけ */
  feedId?: string;
  /** このフォルダのフィードの記事だけ */
  folderId?: string;
  /** このタグが付いて見える記事だけ（docs/decisions/tags.md の 6） */
  tagId?: string;
  /** unread なら未読だけ、read なら既読だけ、starred なら保存済みだけ */
  state?: "all" | "unread" | "read" | "starred";
  /**
   * 探す言葉。空白で区切ったすべての言葉が、タイトル・要約・著者のどれかに入っている記事だけ
   * （大文字と小文字は、ASCII の範囲で区別しない）。空なら絞らない
   */
  search?: string;
  /** 公開日時の新しい順（既定）、または既読にした日時の新しい順（既読だけ） */
  order?: "newest" | "recentlyRead";
  /** 1 回に読む数（1〜200、既定は 50） */
  limit?: number;
  /** 前のページの最後の記事。その続き（これより古いもの）を読む */
  after?: ArticleCursor;
}

/** 一覧の続き・位置の復元に使う日時。既読順では readAt も必要 */
export interface ArticleCursor {
  id: string;
  publishedAt: number;
  readAt?: number | null;
}

/** SQL の一覧と同じ並び順で比べる。負なら a が先、正なら b が先 */
export function compareArticles(
  a: ArticleCursor,
  b: ArticleCursor,
  order?: ArticleQuery["order"],
): number {
  const time = (article: ArticleCursor) =>
    order === "recentlyRead" ? (article.readAt ?? 0) : article.publishedAt;
  const difference = time(a) - time(b) || (a.id === b.id ? 0 : a.id > b.id ? 1 : -1);
  return -difference;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

type ArticleRow = {
  id: string;
  feed_id: string;
  url: string | null;
  title: string | null;
  summary: string | null;
  author: string | null;
  thumbnail_url: string | null;
  has_content: number;
  published_at: number;
  received_at: number;
  read_at: number | null;
  starred_at: number | null;
  translation_status: string | null;
  translation_language: string | null;
  translation_title: string | null;
  translation_summary: string | null;
  translated_at: number | null;
  translation_retranslated: number;
  translation_failure_kind: string | null;
  translation_failure_category: string | null;
  translation_failure_stage: string | null;
  translation_model: string | null;
  translation_effort: string | null;
};

const ARTICLE_COLUMNS =
  "a.id, a.feed_id, a.url, a.title, a.summary, a.author, a.thumbnail_url, a.has_content, a.published_at, a.received_at, a.read_at, a.starred_at, a.translation_status, a.translation_language, a.translation_title, a.translation_summary, a.translated_at, a.translation_retranslated, a.translation_failure_kind, a.translation_failure_category, a.translation_failure_stage, a.translation_model, a.translation_effort";

/**
 * 一覧の範囲（どの記事を出すか。未読だけの絞り込みと並び順は含まない）。何も指定しなければ、
 * すべての記事
 */
export interface ArticleScope {
  workspaceIds?: readonly string[] | undefined;
  /** このフィードの記事だけ */
  feedId?: string | undefined;
  /** このフォルダのフィードの記事だけ */
  folderId?: string | undefined;
  /** このタグが付いて見える記事だけ */
  tagId?: string | undefined;
  /** スター付きの記事だけ */
  starred?: boolean | undefined;
  /** 探す言葉（ArticleQuery の search と同じ） */
  search?: string | undefined;
}

/** 範囲の条件を where と params に足す（記事の表の別名は a） */
export function addScopeConditions(scope: ArticleScope, where: string[], params: SqlValue[]): void {
  addWorkspaceCondition(scope.workspaceIds, where, params);
  if (scope.feedId !== undefined) {
    where.push("a.feed_id = ?");
    params.push(scope.feedId);
  }
  if (scope.folderId !== undefined) {
    where.push("a.feed_id in (select id from feeds where folder_id = ?)");
    params.push(scope.folderId);
  }
  if (scope.tagId !== undefined) {
    where.push(`a.id in (select article_id from (${visibleArticleTagsSql(true)}))`);
    params.push(scope.tagId, scope.tagId);
  }
  if (scope.starred === true) where.push("a.starred_at is not null");
  for (const term of searchTerms(scope.search)) {
    // % と _ は、そのままの文字として探す
    const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
    where.push(
      "(a.title like ? escape '\\' or a.summary like ? escape '\\' or a.author like ? escape '\\')",
    );
    params.push(pattern, pattern, pattern);
  }
}

/** 所属先・購読の両方が届いた記事だけを選ぶ。 */
function addWorkspaceCondition(
  workspaceIds: readonly string[] | undefined,
  where: string[],
  params: SqlValue[],
): void {
  if (workspaceIds === undefined) return;
  if (workspaceIds.length === 0) {
    where.push("0");
    return;
  }
  where.push(`exists (
    select 1 from feeds visible_feed join workspaces w on w.id = visible_feed.workspace_id
    where visible_feed.id = a.feed_id and visible_feed.subscription_id is not null
      and w.id in (select value from json_each(?)) and w.deleted_locally = 0
  )`);
  params.push(JSON.stringify(workspaceIds));
}

/** 公開日時の新しい順・古い順、または既読にした日時の新しい順に読む。同時刻なら id で決める */
export async function listArticles(db: Executor, query: ArticleQuery = {}): Promise<Article[]> {
  const where: string[] = [];
  const params: SqlValue[] = [];
  addScopeConditions(
    {
      workspaceIds: query.workspaceIds,
      feedId: query.feedId,
      folderId: query.folderId,
      tagId: query.tagId,
      starred: query.state === "starred",
      search: query.search,
    },
    where,
    params,
  );
  if (query.state === "unread") where.push("a.read_at is null");
  const recentlyRead = query.order === "recentlyRead";
  if (query.state === "read" || recentlyRead) where.push("a.read_at is not null");
  const column = recentlyRead ? "a.read_at" : "a.published_at";
  const deduplicate = query.state === "starred" && query.workspaceIds !== undefined;
  const base = `select ${ARTICLE_COLUMNS} from articles a
     ${where.length > 0 ? `where ${where.join(" and ")}` : ""}`;
  if (deduplicate) where.length = 0;
  if (query.after !== undefined) {
    const time = recentlyRead ? query.after.readAt : query.after.publishedAt;
    if (time === undefined || time === null) throw new RangeError("既読順の続きには readAt が必要");
    where.push(`(${column}, a.id) < (?, ?)`);
    params.push(time, query.after.id);
  }
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  params.push(limit);

  const rows = await db.all<ArticleRow>(
    `select ${ARTICLE_COLUMNS} from ${
      deduplicate
        ? `(select scoped.*, row_number() over (
             partition by case when url is null then 'id:' || id else 'url:' || url end
             order by ${recentlyRead ? "read_at" : "published_at"} desc, id desc
           ) as url_rank from (${base}) scoped) a`
        : "articles a"
    }
     ${deduplicate ? `where a.url_rank = 1${where.length > 0 ? ` and ${where.join(" and ")}` : ""}` : where.length > 0 ? `where ${where.join(" and ")}` : ""}
     order by ${column} desc, a.id desc limit ?`,
    params,
  );
  return rows.map(toArticle);
}

/** 探す言葉の数と長さの上限（長い入力で、手元の DB を重くしない） */
const MAX_SEARCH_TERMS = 8;
const MAX_SEARCH_TERM_LENGTH = 100;

/** 探す言葉を、空白（全角を含む）で分ける */
export function searchTerms(search: string | undefined): string[] {
  return (search ?? "")
    .split(/\s+/u)
    .filter((term) => term !== "")
    .slice(0, MAX_SEARCH_TERMS)
    .map((term) => term.slice(0, MAX_SEARCH_TERM_LENGTH));
}

/** 記事をまとめて読む（見つからない ID は飛ばす）。画面が出している記事の状態を読み直すのに使う */
export async function getArticles(
  db: Executor,
  ids: readonly string[],
  workspaceIds?: readonly string[],
): Promise<Article[]> {
  if (ids.length === 0) return [];
  const where = ["a.id in (select value from json_each(?))"];
  const params: SqlValue[] = [JSON.stringify(ids)];
  addWorkspaceCondition(workspaceIds, where, params);
  const rows = await db.all<ArticleRow>(
    `select ${ARTICLE_COLUMNS} from articles a where ${where.join(" and ")}`,
    params,
  );
  return rows.map(toArticle);
}

export async function getArticle(
  db: Executor,
  id: string,
  workspaceIds?: readonly string[],
): Promise<Article | null> {
  const where = ["a.id = ?"];
  const params: SqlValue[] = [id];
  addWorkspaceCondition(workspaceIds, where, params);
  const [row] = await db.all<ArticleRow>(
    `select ${ARTICLE_COLUMNS} from articles a where ${where.join(" and ")}`,
    params,
  );
  return row === undefined ? null : toArticle(row);
}

/** フォルダを名前の順に読む */
export async function listFolders(db: Executor): Promise<Folder[]> {
  const rows = await db.all<{ id: string; name: string; created_at: number }>(
    "select id, name, created_at from folders order by name, id",
  );
  return rows.map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at }));
}

/** 購読しているフィードを、名前（なければ URL）の順に読む */
export async function listFeeds(db: Executor): Promise<Feed[]> {
  const rows = await db.all<{
    id: string;
    url: string;
    title: string | null;
    display_name: string | null;
    site_url: string | null;
    folder_id: string | null;
    workspace_id: string | null;
    subscription_id: string | null;
    auto_tagging: number | null;
    fetch_status: string | null;
    last_error_code: string | null;
    relocation_url: string | null;
    relocation_title: string | null;
    relocation_site_url: string | null;
    icon_url: string | null;
    created_at: number;
  }>(
    `select id, url, title, display_name, site_url, folder_id, workspace_id, subscription_id,
      auto_tagging, fetch_status, last_error_code, relocation_url, relocation_title,
      relocation_site_url, icon_url, created_at from feeds
     order by coalesce(display_name, title, url) collate nocase, id`,
  );
  return rows.map((row) => {
    const fetchState = fetchStateFromRow(row);
    return {
      id: row.id,
      url: row.url,
      title: row.title,
      displayName: row.display_name,
      siteUrl: row.site_url,
      folderId: row.folder_id,
      ...(row.subscription_id !== null && {
        workspaceId: row.workspace_id,
        subscriptionId: row.subscription_id,
      }),
      ...(row.auto_tagging !== null && { autoTagging: row.auto_tagging === 1 }),
      ...(fetchState !== undefined && { fetchState }),
      iconUrl: row.icon_url,
      createdAt: row.created_at,
    };
  });
}

/** 購読ごとに、手元の記事の最新の公開日時を読む。フィード別の公開日時の索引を使う */
export async function listLatestArticleDates(db: Executor): Promise<Map<string, number>> {
  const rows = await db.all<{ id: string; published_at: number | null }>(
    `select f.id, (
       select a.published_at from articles a where a.feed_id = f.id
       order by a.published_at desc limit 1
     ) as published_at from feeds f`,
  );
  const dates = new Map<string, number>();
  for (const row of rows) {
    if (row.published_at !== null) dates.set(row.id, row.published_at);
  }
  return dates;
}

/** 未読の数。全体、フィードごと、フォルダごと（未読のないものは含まない） */
export async function countUnread(
  db: Executor,
  workspaceIds?: readonly string[],
): Promise<UnreadCounts> {
  const where = ["a.read_at is null"];
  const params: SqlValue[] = [];
  addWorkspaceCondition(workspaceIds, where, params);
  const rows = await db.all<{ feed_id: string; folder_id: string | null; unread: number }>(
    `select a.feed_id, f.folder_id, count(*) as unread
     from articles a left join feeds f on f.id = a.feed_id
     where ${where.join(" and ")}
     group by a.feed_id`,
    params,
  );
  const counts: UnreadCounts = { total: 0, feeds: new Map(), folders: new Map() };
  for (const row of rows) {
    counts.total += row.unread;
    counts.feeds.set(row.feed_id, row.unread);
    if (row.folder_id !== null) {
      counts.folders.set(row.folder_id, (counts.folders.get(row.folder_id) ?? 0) + row.unread);
    }
  }
  return counts;
}

/**
 * タグごとに、範囲の内の記事のうち付いて見える記事の数と、そのうちの未読の数（docs/decisions/tags.md
 * の 6・7）。付いている記事のないタグは含まない
 */
export async function countTagArticles(
  db: Executor,
  workspaceIds?: readonly string[],
): Promise<Map<string, TagCount>> {
  const where: string[] = [];
  const params: SqlValue[] = [];
  addWorkspaceCondition(workspaceIds, where, params);
  const rows = await db.all<{ tag_id: string; total: number; unread: number }>(
    `select v.tag_id, count(*) as total, sum(a.read_at is null) as unread
     from (${visibleArticleTagsSql(false)}) v join articles a on a.id = v.article_id
     ${where.length === 0 ? "" : `where ${where.join(" and ")}`}
     group by v.tag_id`,
    params,
  );
  return new Map(rows.map((row) => [row.tag_id, { unread: row.unread, total: row.total }]));
}

/** since（ミリ秒）からあとに既読にした記事の数。今日読んだ数を出すのに使う */
export async function countReadSince(
  db: Executor,
  since: number,
  workspaceIds?: readonly string[],
): Promise<number> {
  const where = ["a.read_at >= ?"];
  const params: SqlValue[] = [since];
  addWorkspaceCondition(workspaceIds, where, params);
  const [row] = await db.all<{ n: number }>(
    `select count(*) as n from articles a where ${where.join(" and ")}`,
    params,
  );
  return row?.n ?? 0;
}

function toArticle(row: ArticleRow): Article {
  return {
    id: row.id,
    feedId: row.feed_id,
    url: row.url,
    title: row.title,
    summary: row.summary,
    author: row.author,
    thumbnailUrl: row.thumbnail_url,
    hasContent: row.has_content !== 0,
    publishedAt: row.published_at,
    receivedAt: row.received_at,
    readAt: row.read_at,
    starredAt: row.starred_at,
    translation: toTranslation(row),
  };
}

function toTranslation(row: ArticleRow): ArticleTranslation | null {
  const status = TRANSLATION_STATUSES.find((s) => s === row.translation_status);
  if (status === undefined || row.translation_language === null) return null;
  return {
    language: row.translation_language,
    status,
    title: row.translation_title,
    summary: row.translation_summary,
    translatedAt: row.translated_at,
    retranslated: row.translation_retranslated === 1,
    failure:
      row.translation_failure_kind === null || row.translation_failure_stage === null
        ? null
        : {
            kind: row.translation_failure_kind,
            category: row.translation_failure_category,
            stage: row.translation_failure_stage,
          },
    model: row.translation_model,
    effort: row.translation_effort,
  };
}
