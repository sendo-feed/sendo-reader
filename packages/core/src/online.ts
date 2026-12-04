import { ApiError, errorFromBody, type SendoApi } from "./api/client";
import type { ApiErrorKind } from "./api/errors";
import { parseFeedFetchState } from "./api/feed-fetch-state";
import { toTag } from "./api/sync-contract";
import type { Database, Executor } from "./db/database";
import { putFeed, setAutoTaggingAvailable } from "./db/feeds";
import { listFeeds } from "./db/queries";
import type { Feed, FeedFetchTimes, SitemapBaseline, Tag } from "./models";
import { reapplyPending } from "./sync/queue";
import { toSameOriginUrl } from "./url";

/**
 * sendo に問い合わせないとできない操作（フィードの取得時刻、候補探し、購読する前のプレビュー、購読、
 * OPML の取り込み、タグの候補の一覧・却下・タグを作る（候補からも、名前と説明を打っても）・タグを消して候補に
 * 戻す）。
 *
 * 購読は、sendo がフィードを取得して確かめるので、手元だけでは決められない。画面では
 * 「通信が要る操作」として、待っている間の表示を出す。結果は、次の同期で手元にも揃う。
 *
 * - 購読する前のプレビューは、フィードのないサイトを記事の一覧のページとして読んだ記事と、同じホストの
 *   カードがないサイトのサイトマップの区切りの候補。プレビューの API のない sendo では null
 * - 選んだ区切りを付けて購読すると、サイトマップの方式のフィードになる
 * - 候補の却下と候補からタグを作る操作は、画面が押したら候補の一覧から消してタブのメモリーに並べ
 *   （apps/web/src/lib/tag-candidate-queue.svelte.ts）、まとめて core に渡す（ReaderCore の
 *   applyTagCandidates）。core は 1 件ごとに同じ人かを確かめてから順に送り、1 件ごとの結果を返す
 *   （docs/decisions/tags.md の 4）
 * - 名前と説明を打ってタグを作る操作は、並びとは別に答えを待って 1 件ずつ送る（ReaderCore の
 *   createNamedTag。画面は apps/web/src/lib/tag-create-form.svelte.ts）。名前と説明の決まりは
 *   tag-input.ts で、送る前に画面と core の両方が確かめる
 * - タグを消して候補に戻す操作も、確かめの窓のあとに答えを待って送る（ReaderCore の
 *   returnTagToCandidates。画面は apps/web/src/lib/tag-return.svelte.ts）。戻したタグは、同期で手元から
 *   消えるまで Tags の一覧で隠す
 */

export interface FeedCandidate {
  url: string;
  title: string | null;
}

/** 差分同期に載らない取得時刻を REST API から読む。購読がなければ null */
export async function fetchFeedTimes(
  api: SendoApi,
  feedId: string,
  signal: AbortSignal,
): Promise<FeedFetchTimes | null> {
  const { data, error, response } = await api.client(signal).GET("/feeds", { cache: "no-store" });
  if (data === undefined) throw errorFromBody(response.status, error);
  const feed = data.items.find((item) => item.id === feedId);
  if (feed === undefined) return null;
  return {
    lastFetchedAt: parseFetchTime(feed.lastFetchedAt),
    lastSuccessfulFetchAt: parseFetchTime(feed.lastSuccessfulFetchAt),
    // 基準を返す前の版の sendo では、項目そのものがない
    sitemap: parseSitemapBaseline(feed.sitemap),
  };
}

/** sendo の page-feed-sitemaps.md の 15。形が合わなければ、基準がないとして扱う */
export function parseSitemapBaseline(value: unknown): SitemapBaseline | null {
  if (typeof value !== "object" || value === null) return null;
  const { baselineAt, urlCount, prefixes } = value as Record<string, unknown>;
  if (!Array.isArray(prefixes)) return null;
  const strings = prefixes.filter((prefix): prefix is string => typeof prefix === "string");
  if (strings.length === 0) return null;
  return {
    baselineAt: parseFetchTime(baselineAt),
    urlCount:
      typeof urlCount === "number" && Number.isSafeInteger(urlCount) && urlCount >= 0
        ? urlCount
        : null,
    prefixes: strings,
  };
}

function parseFetchTime(value: unknown): number | null {
  // 成功時刻を返す前の版の sendo では、項目そのものがない。
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/**
 * 記事をその場で訳してもらう。retranslation なら、品質優先の段階で訳し直してもらう（sendo の
 * POST /articles/{id}/translation。docs/decisions/translation.md の 4〜6）。受け付けられたら（202）
 * 返る。断られたか届かなければ ApiError（code に理由）
 */
export async function requestTranslation(
  api: SendoApi,
  articleId: string,
  signal: AbortSignal,
  retranslation = false,
): Promise<void> {
  // その場の翻訳は本文を付けない（訳し直しの指定に対応する前の sendo にも頼める）
  const { data, error, response } = await api.client(signal).POST("/articles/{id}/translation", {
    params: { path: { id: articleId } },
    ...(retranslation && { body: { retranslate: true } }),
  });
  if (data === undefined) throw errorFromBody(response.status, error);
}

/** サイトの URL から、購読できるフィードの候補を探す。URL がフィードそのものなら、それだけを返す */
export async function discoverFeeds(
  api: SendoApi,
  url: string,
  signal: AbortSignal,
): Promise<FeedCandidate[]> {
  const { data, error, response } = await api.client(signal).GET("/feeds/discover", {
    params: { query: { url } },
  });
  if (data === undefined) throw errorFromBody(response.status, error);
  return data.candidates.map((candidate) => ({ url: candidate.url, title: candidate.title }));
}

/** 一覧のページで見つかる記事（sendo の page-feed-discovery.md の 12）。どれも信頼できないデータ */
export interface PreviewArticle {
  /** 記事の URL（見つけたまま。リンクにするときは toSafeHttpUrl を通す） */
  url: string;
  /** カードの見出し。見つからなければ null */
  title: string | null;
  /** カードの日付（ミリ秒）。なければ null */
  publishedAt: number | null;
  /** 一覧のページと別のホストの記事か */
  otherHost: boolean;
}

/**
 * サイトマップの区切りの候補（sendo の page-feed-sitemaps.md の 13）。どれも信頼できないデータ
 */
export interface SitemapGroup {
  /** パスの先頭の区切り（例：/inside/）。購読するときに sitemapPrefixes で渡す */
  prefix: string;
  /** 区切りに合う URL の数 */
  count: number;
  /** 区切りに合う URL の例（3 件まで。文字のまま出す） */
  examples: string[];
}

/**
 * 同じホストの記事のカードが 0 件のサイトで、サイトマップから見つけた区切りの候補。partial なら、
 * サイトマップを途中まで読んで止めたので、count はそこまでの数で、groups が空のこともある
 */
export interface SitemapPreview {
  partial: boolean;
  /** 件数の多い順 */
  groups: SitemapGroup[];
}

/** 購読するときに選べる区切りの数の上限（sendo の page-feed-sitemaps.md の 3。下限は 1） */
export const MAX_SITEMAP_PREFIXES = 5;

/**
 * URL を購読したときに入るもの。feed はふつうのフィード、page はフィードのないサイトを記事の一覧の
 * ページとして読んだもの（購読すると、一覧のページから作るフィードになる）。page の sitemap は、
 * 同じホストのカードがないサイトのサイトマップの区切りの候補で、なければ null（このとき articles には
 * 別のホストのカードだけが並ぶ。空のこともある）
 */
export type SubscriptionPreview =
  | { kind: "feed"; feed: FeedCandidate }
  | {
      kind: "page";
      page: {
        url: string;
        title: string | null;
        articles: PreviewArticle[];
        sitemap: SitemapPreview | null;
      };
    };

/**
 * 購読する前に、URL を購読したときに入るものを調べる（GET /feeds/preview。sendo の
 * page-feed-discovery.md の 12）。プレビューの API のない sendo（404）なら null。
 * 断られたら ApiError（code に理由：no_articles、robots_disallowed、fetch_failed、preview_busy、
 * url_not_allowed、sitemap_too_large、sitemap_unreadable）。応答は外から来たデータなので形を確かめ、違えば ApiError（server）
 */
export async function previewSubscription(
  api: SendoApi,
  url: string,
  signal: AbortSignal,
): Promise<SubscriptionPreview | null> {
  const { data, error, response } = await api.client(signal).GET("/feeds/preview", {
    params: { query: { url } },
    cache: "no-store",
  });
  if (data === undefined) {
    if (response.status === 404) return null;
    throw errorFromBody(response.status, error);
  }
  return toSubscriptionPreview(data);
}

function previewShapeError(): ApiError {
  return new ApiError("server", "sendo のプレビューの応答の形が違う");
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function toSubscriptionPreview(data: unknown): SubscriptionPreview {
  const body = data as { kind?: unknown; feed?: unknown; page?: unknown } | null;
  if (body?.kind === "feed") {
    const feed = body.feed as { url?: unknown; title?: unknown } | null | undefined;
    if (typeof feed?.url !== "string" || !isNullableString(feed.title)) throw previewShapeError();
    return { kind: "feed", feed: { url: feed.url, title: feed.title } };
  }
  if (body?.kind !== "page") throw previewShapeError();
  const page = body.page as {
    url?: unknown;
    title?: unknown;
    articles?: unknown;
    sitemap?: unknown;
  } | null;
  if (
    typeof page?.url !== "string" ||
    !isNullableString(page.title) ||
    !Array.isArray(page.articles)
  ) {
    throw previewShapeError();
  }
  const articles = page.articles.map((item: unknown): PreviewArticle => {
    const row = item as {
      url?: unknown;
      title?: unknown;
      publishedAt?: unknown;
      otherHost?: unknown;
    } | null;
    if (
      typeof row?.url !== "string" ||
      !isNullableString(row.title) ||
      !isNullableString(row.publishedAt) ||
      typeof row.otherHost !== "boolean"
    ) {
      throw previewShapeError();
    }
    const time = row.publishedAt === null ? Number.NaN : Date.parse(row.publishedAt);
    return {
      url: row.url,
      title: row.title,
      publishedAt: Number.isFinite(time) ? time : null,
      otherHost: row.otherHost,
    };
  });
  return {
    kind: "page",
    page: { url: page.url, title: page.title, articles, sitemap: toSitemapPreview(page.sitemap) },
  };
}

function toSitemapPreview(value: unknown): SitemapPreview | null {
  // サイトマップの区切りを返す前の版の sendo では、項目そのものがない
  if (value === undefined || value === null) return null;
  const sitemap = value as { partial?: unknown; groups?: unknown };
  if (typeof sitemap.partial !== "boolean" || !Array.isArray(sitemap.groups)) {
    throw previewShapeError();
  }
  const groups = sitemap.groups.map((item: unknown): SitemapGroup => {
    const row = item as { prefix?: unknown; count?: unknown; examples?: unknown } | null;
    if (
      typeof row?.prefix !== "string" ||
      typeof row.count !== "number" ||
      !Array.isArray(row.examples) ||
      !row.examples.every((example) => typeof example === "string")
    ) {
      throw previewShapeError();
    }
    return { prefix: row.prefix, count: row.count, examples: row.examples as string[] };
  });
  // sendo は件数の多い順に返すが、外から来た順には頼らない（同じ件数は来た順のまま）
  groups.sort((a, b) => b.count - a.count);
  return { partial: sitemap.partial, groups };
}

/**
 * フィードを購読する。すでに購読していれば、それを返す。購読したフィードはすぐ手元にも入れる
 * （記事は次の同期で届く）。folderId は sendo の ID で渡す。sitemapPrefixes を渡すと、プレビューで
 * 選んだサイトマップの区切りで、サイトマップの方式のフィードとして購読する（sendo の
 * page-feed-sitemaps.md の 1、3。null ならふつうのフィードか、カードの方式の一覧のページ）。
 *
 * 応答を書き込むトランザクションの中で、afterWrite を呼び、まだ送っていない操作を重ね直す
 * （応答を待っている間にした操作の、手元の表示を保つ）。返すのは重ね直したあとの手元の状態で、
 * 待っている間に購読をやめていれば feed は null。
 */
export async function subscribe(
  db: Database,
  api: SendoApi,
  input: {
    url: string;
    folderId: string | null;
    workspaceId: string | null;
    sitemapPrefixes?: readonly string[] | null;
  },
  signal: AbortSignal,
  afterWrite: (tx: Executor, feed: Feed) => Promise<void> = async () => {},
): Promise<{ feed: Feed | null; workspacesChanged: boolean }> {
  const sitemapPrefixes = input.sitemapPrefixes ?? null;
  const { data, error, response } = await api.client(signal).POST("/feeds", {
    body: {
      url: input.url,
      folderId: input.folderId,
      ...(input.workspaceId !== null && { workspaceId: input.workspaceId }),
      ...(sitemapPrefixes !== null && { sitemapPrefixes: [...sitemapPrefixes] }),
    },
  });
  if (data === undefined) throw errorFromBody(response.status, error);
  const { feed } = data;
  // 対応する前の sendo は配らない（生成した型では必ずある。sendo の auto-tagging.md の 9）
  const autoTagging: unknown = (feed as { autoTagging?: unknown }).autoTagging;
  // 取得の状態は外から来たデータとして確かめる（docs/decisions/dashboard-issues.md の 5）
  const fetchState = parseFeedFetchState(feed as Record<string, unknown>, "feed");
  const received: Feed = {
    id: feed.id,
    url: feed.url,
    title: feed.title,
    displayName: feed.displayName ?? null,
    siteUrl: feed.siteUrl,
    folderId: feed.folderId,
    ...(typeof feed.subscriptionId === "string" && {
      subscriptionId: feed.subscriptionId,
      workspaceId: feed.workspaceId ?? null,
    }),
    ...(typeof autoTagging === "boolean" && { autoTagging }),
    ...(fetchState !== undefined && { fetchState }),
    // 購読したばかりのフィードには、まだアイコンがないことが多い（あとから、同期で届く）
    iconUrl: toSameOriginUrl(feed.iconUrl),
    createdAt: Date.parse(feed.createdAt),
  };
  return db.transaction(async (tx) => {
    signal.throwIfAborted();
    await putFeed(tx, received);
    await setAutoTaggingAvailable(tx, typeof autoTagging === "boolean");
    await afterWrite(tx, received);
    const workspacesChanged = await reapplyPending(tx);
    const feed = (await listFeeds(tx)).find((local) => local.id === received.id) ?? null;
    return { feed, workspacesChanged };
  });
}

export interface OpmlImportResult {
  /** 登録を受け付けたフィードの数。sendo が順に登録し、次からの同期で手元に届く */
  accepted: number;
  skippedCount: number;
  /** 飛ばしたフィード（最初の 100 件まで） */
  skipped: { url: string; reason: "url_not_allowed" | "url_too_long" | "duplicate" | "too_many" }[];
}

/** Feedly などから書き出した OPML を取り込む。フォルダも sendo が作る */
export async function importOpml(
  api: SendoApi,
  xml: string,
  signal: AbortSignal,
): Promise<OpmlImportResult> {
  const { data, error, response } = await api.client(signal).POST("/opml", {
    body: xml,
    headers: { "content-type": "text/x-opml" },
    bodySerializer: (body: string) => body,
  });
  if (data === undefined) throw errorFromBody(response.status, error);
  return data;
}

/** タグの候補（sendo の docs/decisions/tags.md の 1）。key は却下に使う鍵、label は見出し */
export interface TagCandidate {
  key: string;
  label: string;
  count: number;
}

/**
 * タグの候補の一覧（GET /tags/candidates）。記事の数の多い順。候補は差分同期に載らず sendo が
 * 集計するので、sendo に届かないと読めない（docs/decisions/tags.md の 4）。形が違えば ApiError（server）
 */
export async function fetchTagCandidates(
  api: SendoApi,
  signal: AbortSignal,
): Promise<TagCandidate[]> {
  const { data, error, response } = await api
    .client(signal)
    .GET("/tags/candidates", { cache: "no-store" });
  if (data === undefined) throw errorFromBody(response.status, error);
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items)) throw new ApiError("server", "sendo のタグの候補の応答の形が違う");
  return items.map((item: unknown) => {
    const row = item as { key?: unknown; label?: unknown; count?: unknown } | null;
    if (
      typeof row?.key !== "string" ||
      typeof row.label !== "string" ||
      typeof row.count !== "number"
    ) {
      throw new ApiError("server", "sendo のタグの候補の応答の形が違う");
    }
    return { key: row.key, label: row.label, count: row.count };
  });
}

/**
 * Manage semantic tags で押した、候補への操作（docs/decisions/tags.md の 4）。promote は見出しでタグを
 * 作り、exclude は鍵を却下する
 */
export interface TagCandidateAction {
  kind: "promote" | "exclude";
  key: string;
  label: string;
}

/**
 * 送っている途中に手元の DB を消したか、押したときのユーザーと違うので送らなかった、という失敗の
 * code（TagCandidateResult の kind は unauthorized）。画面は一覧に戻さずに捨てる
 */
export const ACCOUNT_CHANGED = "account_changed";

/**
 * 候補への操作の 1 件ごとの結果。失敗は、画面に出す文を作れるよう、ApiError の中身を写す。タグにする操作
 * （promote）が成功したら、応答のタグの ID を tagId に付ける（新しく作ったタグでも、同じ名前の既存のタグでも。
 * 画面はそのタグを候補に戻したときに、候補の鍵を出さない集まりから外す。docs/decisions/tags.md の 4）
 */
export type TagCandidateResult =
  | { ok: true; tagId?: string }
  | { ok: false; kind: ApiErrorKind; code?: string; message: string };

/** 候補を除外する（POST /tags/rejections）。却下済みでも成功する */
export async function rejectTagCandidate(
  api: SendoApi,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  const { data, error, response } = await api
    .client(signal)
    .POST("/tags/rejections", { body: { key } });
  if (data === undefined) throw errorFromBody(response.status, error);
}

/** タグを作った結果。created は新しく作ったか（201）。false なら同じ照合用の名前の既存のタグ（200） */
export interface CreatedTag {
  tag: Tag;
  created: boolean;
}

/**
 * タグを作る（POST /tags）。候補の見出しで作るときも、名前と説明を打って作るときも同じ。説明が空なら
 * 送らない（説明なしで作る）。同じ照合用の名前の有効なタグがあれば、送った説明によらずそのタグが 200 で
 * 返る（sendo の docs/decisions/tags.md の 6）
 */
export async function createTag(
  api: SendoApi,
  input: { name: string; description?: string },
  signal: AbortSignal,
): Promise<CreatedTag> {
  const body =
    input.description === undefined || input.description === ""
      ? { name: input.name }
      : { name: input.name, description: input.description };
  const { data, error, response } = await api.client(signal).POST("/tags", { body });
  if (data === undefined) throw errorFromBody(response.status, error);
  return { tag: toTag(data.tag), created: response.status === 201 };
}

/**
 * タグを消して候補に戻す（DELETE /tags/{id}。docs/decisions/tags.md の 4）。sendo は、すでに消したタグにも 204 を
 * 返す。404（本人のタグがもうない。消した印の行が回収されたあとなど）も、戻したものとして扱う
 */
export async function deleteTag(api: SendoApi, id: string, signal: AbortSignal): Promise<void> {
  const { error, response } = await api.client(signal).DELETE("/tags/{id}", {
    params: { path: { id } },
  });
  if (!response.ok && response.status !== 404) throw errorFromBody(response.status, error);
}
