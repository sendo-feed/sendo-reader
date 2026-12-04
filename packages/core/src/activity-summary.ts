import { ApiError, errorFromBody, type SendoApi } from "./api/client";
import { toSafeHttpUrl } from "./url";

/**
 * Dashboard の画面（docs/decisions/dashboard.md）が使う、読書の記録の期間の集計（sendo の
 * GET /api/v1/activity/summary。sendo の docs/decisions/activity.md の 8）。
 *
 * sendo のその時の値なので、ネットワークが要り、結果は手元の DB に置かない（dashboard.md の 2）。同期と同じ
 * API の窓口（api/client.ts）を通し、タイムアウト、中断、失敗の分け方を揃える。集計の API のない古い sendo なら
 * ApiError（not_found）、入力を断られたら ApiError（invalid、status 400）。
 *
 * 応答は外から来たデータとして、ここで形を確かめる。記事のタイトルと URL、フィードとワークスペースの名前は
 * 信頼できないデータで、画面はプレーンテキストで出す。URL は http ／ https のものだけを残す。知らない項目は
 * 無視する。時刻はミリ秒の数にする。workspaces の項目がなければ、ワークスペースの指定を知らない sendo。
 *
 * 切り口ごとの 3 回を 1 つの読み込みにし、失敗が混ざったら 401、404、400、届かないの順で 1 つを返す。
 * 画面は ReaderCore の summarizeReading で読み、読む前に /me で同じユーザーかを確かめる（違えば手元を消して
 * そのユーザーに替え、code が account_changed の失敗にする。ワーカーはそのあと同期を頼む）。購読の所属を
 * 変える操作（moveFeedToWorkspace、unsubscribe）が操作キューに残っているかは hasPendingScopeChanges。
 */

/** 読む範囲。since・until は、それぞれの時点の UTC からのずれを付けた ISO 8601（[since, until)） */
export interface ReadingSummaryQuery {
  since: string;
  until: string;
  /** 曜日 × 時で分けるタイムゾーン（IANA の名前。端末のタイムゾーン） */
  timeZone: string;
  /** 絞るワークスペース（1〜100 個）。省くと絞らない（All） */
  workspaceIds?: readonly string[] | undefined;
}

export interface ActivityTotals {
  /** 閲覧の数 */
  views: number;
  /** 読んでいた時間の合計（秒） */
  activeSeconds: number;
  /** 読んだ記事の数（閲覧かリンクのどちらかがある記事） */
  articles: number;
  /** リンクを開いた数 */
  linkOpens: number;
}

export interface ActivityWorkspace {
  id: string;
  name: string;
}

/** 記事ごとの集計（article の切り口） */
export interface ActivityArticle {
  articleId: string;
  title: string | null;
  /** http ／ https の URL だけ。そうでなければ null */
  url: string | null;
  /** フィード。分からなければ null */
  feedId: string | null;
  feedTitle: string | null;
  views: number;
  activeSeconds: number;
  /** どこまで読んだかの最大（0〜100）。リンクだけの記事は null */
  maxDepth: number | null;
  linkOpens: number;
  firstAt: number;
  lastAt: number;
  /** 今スターが付いているか。受信箱にもうなければ null */
  starred: boolean | null;
}

/** フィードごとの集計（feed の切り口） */
export interface ActivityFeed {
  feedId: string;
  title: string | null;
  views: number;
  /** 読んだ記事の数 */
  articles: number;
  activeSeconds: number;
  linkOpens: number;
}

/** 曜日 × 時の 1 つの枠（weekday_hour の切り口）。閲覧のある枠だけ */
export interface ActivitySlot {
  /** 月曜 1〜日曜 7 */
  weekday: number;
  /** 0〜23 */
  hour: number;
  views: number;
  activeSeconds: number;
}

/**
 * Reading の区画に出す 1 回の読み込み（dashboard.md の 5・6）。切り口ごとの 3 回の答えをまとめたもの。合計は
 * article の答えの値
 */
export interface ReadingSummary {
  totals: ActivityTotals;
  /**
   * sendo がワークスペースの指定を知っているか（応答に workspaces の項目があるか）。false なら、指定を知らない
   * 前の版の sendo で、渡した workspaceIds は無視されている
   */
  workspacesKnown: boolean;
  /**
   * 渡したワークスペースのうち、本人の有効なものに当たったもの（名前の順）。絞らなかったときと、
   * workspacesKnown が false のときは null
   */
  workspaces: ActivityWorkspace[] | null;
  /** 読んでいた時間の長い順（sendo の順のまま） */
  articles: ActivityArticle[];
  /** 件数を超えた記事があった（続きは読まない） */
  articlesTruncated: boolean;
  feeds: ActivityFeed[];
  feedsTruncated: boolean;
  /** 曜日と時の順 */
  slots: ActivitySlot[];
}

/** 記事とフィードを 1 回で読む件数（dashboard.md の 6） */
export const READING_SUMMARY_LIMIT = 20;

/** 1 回で渡せるワークスペースの数（sendo の activity.md の 8） */
export const MAX_SUMMARY_WORKSPACES = 100;

type GroupBy = "article" | "feed" | "weekday_hour";

/** 1 つの切り口の答え（形を確かめたあと） */
interface SummaryPart {
  totals: ActivityTotals;
  workspacesKnown: boolean;
  workspaces: ActivityWorkspace[] | null;
  articles: ActivityArticle[] | null;
  feeds: ActivityFeed[] | null;
  slots: ActivitySlot[] | null;
  truncated: boolean;
}

/**
 * 切り口ごとの 3 回（article、feed、weekday_hour）を読み、1 つの読み込みにする（dashboard.md の 5）。どれかが
 * 失敗したら、全体を失敗にする。失敗が混ざったら、401、404、400、そのほか（届かない、sendo の失敗、形の誤り）の
 * 順に先のものを投げる。件数は article と feed にだけ渡す
 */
export async function readReadingSummary(
  api: SendoApi,
  query: ReadingSummaryQuery,
  signal?: AbortSignal,
): Promise<ReadingSummary> {
  const results = await Promise.allSettled(
    (["article", "feed", "weekday_hour"] as const).map((groupBy) =>
      fetchSummaryPart(api, query, groupBy, signal),
    ),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  );
  if (failures.length > 0) {
    throw failures.reduce((first, error) =>
      failureRank(error) < failureRank(first) ? error : first,
    );
  }
  const [article, feed, slot] = results.map(
    (result) => (result as PromiseFulfilledResult<SummaryPart>).value,
  ) as [SummaryPart, SummaryPart, SummaryPart];
  if (article.articles === null) throw new ShapeError("articles");
  if (feed.feeds === null) throw new ShapeError("feeds");
  if (slot.slots === null) throw new ShapeError("slots");
  return {
    totals: article.totals,
    workspacesKnown: article.workspacesKnown,
    workspaces: article.workspaces,
    articles: article.articles,
    articlesTruncated: article.truncated,
    feeds: feed.feeds,
    feedsTruncated: feed.truncated,
    slots: slot.slots,
  };
}

/** 失敗の出す順（小さいほど先）。dashboard.md の 5 */
function failureRank(error: unknown): number {
  if (!(error instanceof ApiError)) return 3;
  if (error.kind === "unauthorized") return 0;
  if (error.kind === "not_found") return 1;
  if (error.status === 400) return 2;
  return 3;
}

async function fetchSummaryPart(
  api: SendoApi,
  query: ReadingSummaryQuery,
  groupBy: GroupBy,
  signal: AbortSignal | undefined,
): Promise<SummaryPart> {
  const { data, error, response } = await api.client(signal).GET("/activity/summary", {
    params: {
      query: {
        since: query.since,
        until: query.until,
        groupBy,
        ...(groupBy === "weekday_hour"
          ? { timeZone: query.timeZone }
          : { limit: String(READING_SUMMARY_LIMIT) }),
        ...(query.workspaceIds !== undefined && { workspaceIds: query.workspaceIds.join(",") }),
      },
    },
  });
  if (data === undefined) throw errorFromBody(response.status, error);
  return toSummaryPart(data);
}

class ShapeError extends ApiError {
  constructor(what: string) {
    super("server", `sendo の読書の記録の集計の応答の形が違う（${what}）`);
  }
}

function toSummaryPart(body: unknown): SummaryPart {
  const value = record(body, "summary");
  const totals = record(value.totals, "totals");
  if (typeof value.truncated !== "boolean") throw new ShapeError("truncated");
  // 指定を知らない前の版の sendo は、workspaces の項目を返さない（sendo の activity.md の 8）
  const workspacesKnown = value.workspaces !== undefined;
  return {
    totals: {
      views: count(totals.views, "totals.views"),
      activeSeconds: count(totals.activeSeconds, "totals.activeSeconds"),
      articles: count(totals.articles, "totals.articles"),
      linkOpens: count(totals.linkOpens, "totals.linkOpens"),
    },
    workspacesKnown,
    workspaces:
      !workspacesKnown || value.workspaces === null
        ? null
        : list(value.workspaces, "workspaces").map(toWorkspace),
    articles:
      value.articles == null
        ? null
        : unique(list(value.articles, "articles").map(toArticle), (a) => a.articleId, "articles"),
    feeds:
      value.feeds == null
        ? null
        : unique(list(value.feeds, "feeds").map(toFeed), (f) => f.feedId, "feeds"),
    slots:
      value.slots == null
        ? null
        : unique(
            list(value.slots, "slots").map(toSlot),
            (slot) => `${slot.weekday}:${slot.hour}`,
            "slots",
          ),
    truncated: value.truncated,
  };
}

/**
 * 同じ記事・同じフィード・同じ曜日と時の枠が 2 回あれば、形の誤りにする（sendo は切り口ごとに 1 行にまとめる。画面は ID を鍵に
 * して並べるので、重なると出せない）
 */
function unique<T>(items: T[], key: (item: T) => string, what: string): T[] {
  const seen = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) throw new ShapeError(`${what} の ID が重なっている`);
    seen.add(id);
  }
  return items;
}

function toWorkspace(item: unknown): ActivityWorkspace {
  const value = record(item, "workspace");
  return { id: id(value.id, "workspace.id"), name: text(value.name, "workspace.name") };
}

function toArticle(item: unknown): ActivityArticle {
  const value = record(item, "article");
  const article = record(value.article, "article.article");
  const feed = value.feed === null ? null : record(value.feed, "article.feed");
  const maxDepth = value.maxDepth === null ? null : count(value.maxDepth, "article.maxDepth");
  if (maxDepth !== null && maxDepth > 100) throw new ShapeError("article.maxDepth");
  if (value.starred !== null && typeof value.starred !== "boolean") {
    throw new ShapeError("article.starred");
  }
  return {
    articleId: id(article.id, "article.id"),
    title: nullableText(article.title, "article.title"),
    url: toSafeHttpUrl(nullableText(article.url, "article.url")),
    feedId: feed === null ? null : id(feed.id, "article.feed.id"),
    feedTitle: feed === null ? null : nullableText(feed.title, "article.feed.title"),
    views: count(value.views, "article.views"),
    activeSeconds: count(value.activeSeconds, "article.activeSeconds"),
    maxDepth,
    linkOpens: count(value.linkOpens, "article.linkOpens"),
    firstAt: time(value.firstAt, "article.firstAt"),
    lastAt: time(value.lastAt, "article.lastAt"),
    starred: value.starred,
  };
}

function toFeed(item: unknown): ActivityFeed {
  const value = record(item, "feed");
  const feed = record(value.feed, "feed.feed");
  return {
    feedId: id(feed.id, "feed.id"),
    title: nullableText(feed.title, "feed.title"),
    views: count(value.views, "feed.views"),
    articles: count(value.articles, "feed.articles"),
    activeSeconds: count(value.activeSeconds, "feed.activeSeconds"),
    linkOpens: count(value.linkOpens, "feed.linkOpens"),
  };
}

function toSlot(item: unknown): ActivitySlot {
  const value = record(item, "slot");
  const weekday = count(value.weekday, "slot.weekday");
  const hour = count(value.hour, "slot.hour");
  if (weekday < 1 || weekday > 7) throw new ShapeError("slot.weekday");
  if (hour > 23) throw new ShapeError("slot.hour");
  return {
    weekday,
    hour,
    views: count(value.views, "slot.views"),
    activeSeconds: count(value.activeSeconds, "slot.activeSeconds"),
  };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ShapeError(what);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new ShapeError(what);
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new ShapeError(what);
  return value;
}

function nullableText(value: unknown, what: string): string | null {
  return value === null ? null : text(value, what);
}

/** 空でない ID */
function id(value: unknown, what: string): string {
  const result = text(value, what);
  if (result === "") throw new ShapeError(what);
  return result;
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ShapeError(what);
  }
  return value;
}

function time(value: unknown, what: string): number {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new ShapeError(what);
  return ms;
}
