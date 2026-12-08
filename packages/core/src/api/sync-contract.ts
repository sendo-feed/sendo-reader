/**
 * 差分同期（GET /api/v1/sync）の応答を確かめて、core の中の形（SyncPage、sync/page.ts）にする。
 * 決まりは差分同期の決定（sendo の docs/decisions/sync.md）と、OpenAPI の /sync の説明が正。
 *
 * - カーソルの中身は解釈しない。受け取ったものをそのまま次に送る
 * - カーソルなしで呼ぶと、最初の同期（未読、スター、直近 30 日に受信箱に入った記事）
 * - hasMore が true なら、返ってきたカーソルですぐ続きを取る
 * - 消したフォルダと購読は deleted: true の行で、受信箱から消えた記事は { id, deleted: true } で届く
 * - 設定の項目（settings）は、どの端末の種類の分も届く。消した項目は deleted: true で届く
 * - 通知のベル（bells）は、外したものが { id, deleted: true } で届く。購読をやめると、その購読のベルも届く
 * - タグ（tags）と記事のタグ（articleTags）は、消したものが { id, deleted: true } で届く。タグを消すと
 *   その記事のタグも、受信箱から記事が消えるとその記事の記事のタグも届く（sendo の tags.md の 5、7）
 * - カーソルが読めない（古すぎる、など）ときは 400 と error.code = "invalid_cursor"。最初から同期し直す
 *
 * 応答は外から来たデータなので、使う項目の形を確かめてから、生成した型（SyncChanges）を基に
 * 組み立てる。sendo が使う項目の形を変えたら、ここが型チェックで止まる。
 *
 * 相手は同じかそれより新しい sendo だけ（docs/decisions/container.md の 10）。reader が頼んだ項目
 * （includeSaved、includeWorkspaces、includeBells、includeTags の分と、defaultWorkspaceOnSubscribe）と、
 * 今の sendo が必ず返す項目がなければ、形の違う応答として失敗にする。sendo があとから足す項目は
 * 読まないので、届いても止まらない。記事の翻訳の中身だけは、崩れていても同期を止めず、その記事を
 * 翻訳なしとして扱う（parseTranslation）
 *
 * /sync の応答の形を扱うのはこのファイルだけにし、同期のロジック（sync/）は SyncPage だけを扱う。
 */

import { bellMatchKey } from "../bell-words";
import {
  type ArticleTag,
  type Bell,
  DEVICE_TYPES,
  type FeedFetchState,
  type JsonValue,
  type SavedPage,
  type Tag,
  TRANSLATION_STATUSES,
  type TranslationFailure,
} from "../models";
import { normalizeSavedUrl, SAVED_ID_PATTERN } from "../saved";
import type { SyncArticle, SyncPage, SyncSetting } from "../sync/page";
import { toSameOriginUrl } from "../url";
import { ApiError } from "./errors";
import { parseFeedFetchState } from "./feed-fetch-state";
import type { components } from "./schema.gen";

type Schemas = components["schemas"];
export type SyncChanges = Schemas["SyncChanges"];
// 取得の状態（status、lastErrorCode、relocationCandidate）は、core の中の形（FeedFetchState）にして持つ
// （api/feed-fetch-state.ts）。消した印の行は、取得の状態、自動のタグ付け、所属を使わない
type ParsedSyncFeed = Omit<
  Schemas["SyncFeed"],
  "status" | "lastErrorCode" | "relocationCandidate" | "autoTagging"
> & { autoTagging?: boolean; fetchState?: FeedFetchState };
/** 確かめた記事。翻訳は、訳せなかった理由の知らない値も持つ形（ParsedTranslation） */
type ParsedSyncArticle =
  | Extract<Schemas["SyncArticle"], { deleted: true }>
  | (Omit<Extract<Schemas["SyncArticle"], { deleted: false }>, "translation"> & {
      translation: ParsedTranslation | null;
    });
type ParsedSyncBell =
  | Extract<Schemas["SyncBell"], { deleted: true }>
  | (ParsedBell & { deleted: false });
type ParsedSyncWorkspace =
  | Extract<Schemas["SyncWorkspace"], { deleted: true }>
  | (Omit<Extract<Schemas["SyncWorkspace"], { deleted: false }>, "isDefault"> & {
      isDefault?: boolean;
    });

/** sendo の応答を確かめて、core の中の形にする。形が違えば ApiError（server）を投げる */
export function toSyncPage(body: unknown): SyncPage {
  const changes = parseSyncChanges(body);
  return {
    // 知らない端末の種類の項目は、使わない（置かない）
    settings: changes.settings.flatMap((setting): SyncSetting[] => {
      const deviceType = DEVICE_TYPES.find((type) => type === setting.deviceType);
      if (deviceType === undefined) return [];
      return setting.deleted
        ? [{ deviceType, name: setting.name, deleted: true }]
        : [
            {
              deviceType,
              name: setting.name,
              value: (setting.value ?? null) as JsonValue,
              deleted: false,
            },
          ];
    }),
    savedPages: changes.savedPages.map((page) =>
      page.deleted ? page : { ...page, savedAt: Date.parse(page.savedAt) },
    ),
    workspaces: changes.workspaces.map((row) =>
      row.deleted ? row : { ...row, createdAt: Date.parse(row.createdAt) },
    ),
    bells: changes.bells.map((row) =>
      row.deleted ? row : { ...toLocalBell(row), deleted: false as const },
    ),
    tags: changes.tags,
    articleTags: changes.articleTags,
    cursor: changes.cursor,
    hasMore: changes.hasMore,
    folders: changes.folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      createdAt: Date.parse(folder.createdAt),
      deleted: folder.deleted,
    })),
    feeds: changes.feeds.map((feed) => ({
      id: feed.id,
      url: feed.url,
      title: feed.title,
      displayName: feed.displayName,
      siteUrl: feed.siteUrl,
      folderId: feed.folderId,
      ...(feed.subscriptionId !== undefined && {
        workspaceId: feed.workspaceId ?? null,
        subscriptionId: feed.subscriptionId,
      }),
      ...(feed.autoTagging !== undefined && { autoTagging: feed.autoTagging }),
      ...(feed.fetchState !== undefined && { fetchState: feed.fetchState }),
      iconUrl: toSameOriginUrl(feed.iconUrl),
      createdAt: Date.parse(feed.createdAt),
      deleted: feed.deleted,
    })),
    articles: changes.articles.map(
      (article): SyncArticle =>
        article.deleted
          ? { id: article.id, deleted: true }
          : {
              id: article.id,
              feedId: article.feedId,
              url: article.url,
              title: article.title,
              summary: article.summary,
              author: article.author,
              thumbnailUrl: toSameOriginUrl(article.thumbnailUrl),
              hasContent: article.hasContent,
              publishedAt: Date.parse(article.publishedAt),
              receivedAt: Date.parse(article.receivedAt),
              readAt: article.readAt === null ? null : Date.parse(article.readAt),
              starredAt: article.starredAt === null ? null : Date.parse(article.starredAt),
              translation:
                article.translation === null
                  ? null
                  : {
                      ...article.translation,
                      translatedAt:
                        article.translation.translatedAt === null
                          ? null
                          : Date.parse(article.translation.translatedAt),
                    },
              deleted: false,
            },
    ),
  };
}

/**
 * 応答の形を確かめる。記事のタイトルや要約は信頼できないデータだが、ここでは文字列であることだけを
 * 確かめる（画面では HTML として出さない）。時刻は読める形であることを確かめる。画像の URL
 * （thumbnailUrl、iconUrl）は、core の中の形にするときに、同じオリジンを指すものだけを残す。
 */
function parseSyncChanges(body: unknown): Omit<
  SyncChanges,
  | "feeds"
  | "articles"
  | "savedPages"
  | "workspaces"
  | "bells"
  | "tags"
  | "articleTags"
  | "defaultWorkspaceOnSubscribe"
> & {
  feeds: ParsedSyncFeed[];
  articles: ParsedSyncArticle[];
  savedPages: Schemas["SyncSavedPage"][];
  workspaces: ParsedSyncWorkspace[];
  bells: ParsedSyncBell[];
  tags: ((Tag & { deleted: false }) | { id: string; deleted: true })[];
  articleTags: ((ArticleTag & { deleted: false }) | { id: string; deleted: true })[];
} {
  const root = record(body, "(root)");
  // includeWorkspaces=true には、差分の有無によらず付く（sendo の workspaces.md の 5）
  if (root.defaultWorkspaceOnSubscribe !== true) throw invalid("defaultWorkspaceOnSubscribe");
  return {
    settings: array(root.settings, "settings").map((value, i): Schemas["SyncSetting"] => {
      const row = record(value, `settings[${i}]`);
      const at = (field: string) => `settings[${i}].${field}`;
      const deviceType = string(row.deviceType, at("deviceType"));
      const name = string(row.name, at("name"));
      if (boolean(row.deleted, at("deleted"))) return { deviceType, name, deleted: true };
      // 値は JSON の値なら何でもよい（JSON として届いているので、形は確かめない）
      return { deviceType, name, value: row.value, deleted: false };
    }),
    savedPages: array(root.savedPages, "savedPages").map((value, i): Schemas["SyncSavedPage"] => {
      const field = `savedPages[${i}]`;
      const row = record(value, field);
      if (boolean(row.deleted, `${field}.deleted`)) {
        return { id: savedId(row.id, `${field}.id`), deleted: true };
      }
      return { ...parseSavedPage(row, field), deleted: false };
    }),
    workspaces: array(root.workspaces, "workspaces").map((value, i): ParsedSyncWorkspace => {
      const field = `workspaces[${i}]`;
      const row = record(value, field);
      const id = string(row.id, `${field}.id`);
      if (boolean(row.deleted, `${field}.deleted`)) return { id, deleted: true };
      return {
        id,
        name: string(row.name, `${field}.name`),
        createdAt: time(row.createdAt, `${field}.createdAt`),
        isDefault: boolean(row.isDefault, `${field}.isDefault`),
        deleted: false,
      };
    }),
    bells: array(root.bells, "bells").map((value, i): ParsedSyncBell => {
      const field = `bells[${i}]`;
      const row = record(value, field);
      if (boolean(row.deleted, `${field}.deleted`)) {
        return { id: string(row.id, `${field}.id`), deleted: true };
      }
      return { ...parseBell(row, field), deleted: false };
    }),
    tags: array(root.tags, "tags").map((value, i) => {
      const field = `tags[${i}]`;
      const row = record(value, field);
      if (boolean(row.deleted, `${field}.deleted`)) {
        return { id: string(row.id, `${field}.id`), deleted: true as const };
      }
      return { ...parseTag(row, field), deleted: false as const };
    }),
    articleTags: array(root.articleTags, "articleTags").map((value, i) => {
      const field = `articleTags[${i}]`;
      const row = record(value, field);
      if (boolean(row.deleted, `${field}.deleted`)) {
        return { id: string(row.id, `${field}.id`), deleted: true as const };
      }
      return { ...parseArticleTag(row, field), deleted: false as const };
    }),
    cursor: string(root.cursor, "cursor"),
    hasMore: boolean(root.hasMore, "hasMore"),
    folders: array(root.folders, "folders").map((value, i): Schemas["SyncFolder"] => {
      const row = record(value, `folders[${i}]`);
      const at = (field: string) => `folders[${i}].${field}`;
      return {
        id: string(row.id, at("id")),
        name: string(row.name, at("name")),
        createdAt: time(row.createdAt, at("createdAt")),
        deleted: boolean(row.deleted, at("deleted")),
      };
    }),
    feeds: array(root.feeds, "feeds").map((value, i): ParsedSyncFeed => {
      const row = record(value, `feeds[${i}]`);
      const at = (field: string) => `feeds[${i}].${field}`;
      const deleted = boolean(row.deleted, at("deleted"));
      return {
        id: string(row.id, at("id")),
        url: string(row.url, at("url")),
        title: nullableString(row.title, at("title")),
        displayName: nullableString(row.displayName, at("displayName")),
        siteUrl: nullableString(row.siteUrl, at("siteUrl")),
        folderId: nullableString(row.folderId, at("folderId")),
        ...(!deleted && {
          workspaceId: nullableString(row.workspaceId, at("workspaceId")),
          subscriptionId: string(row.subscriptionId, at("subscriptionId")),
          autoTagging: boolean(row.autoTagging, at("autoTagging")),
          fetchState: parseFeedFetchState(row, `feeds[${i}]`),
        }),
        iconUrl: nullableString(row.iconUrl, at("iconUrl")),
        createdAt: time(row.createdAt, at("createdAt")),
        deleted,
      };
    }),
    articles: array(root.articles, "articles").map((value, i): ParsedSyncArticle => {
      const row = record(value, `articles[${i}]`);
      const at = (field: string) => `articles[${i}].${field}`;
      if (boolean(row.deleted, at("deleted"))) {
        return { id: string(row.id, at("id")), deleted: true };
      }
      return {
        id: string(row.id, at("id")),
        feedId: string(row.feedId, at("feedId")),
        url: nullableString(row.url, at("url")),
        title: nullableString(row.title, at("title")),
        summary: nullableString(row.summary, at("summary")),
        author: nullableString(row.author, at("author")),
        thumbnailUrl: nullableString(row.thumbnailUrl, at("thumbnailUrl")),
        hasContent: boolean(row.hasContent, at("hasContent")),
        publishedAt: time(row.publishedAt, at("publishedAt")),
        receivedAt: time(row.receivedAt, at("receivedAt")),
        readAt: nullableTime(row.readAt, at("readAt")),
        starredAt: nullableTime(row.starredAt, at("starredAt")),
        // 項目は必ずある（訳さない記事は null）。中身は崩れていても止めない（parseTranslation）
        translation:
          row.translation === undefined
            ? invalidField(at("translation"))
            : parseTranslation(row.translation),
        deleted: false,
      };
    }),
  };
}

/** 元の言語の形（ISO 639-1 の小文字 2 文字か、判定できなかった und） */
const LANGUAGE_PATTERN = /^(?:[a-z]{2}|und)$/;

/**
 * 記事の翻訳（sendo の docs/decisions/sync.md の 10）。翻訳の付かない記事（null）は、翻訳なし。
 *
 * 翻訳はラベルと訳したタイトルにしか使わないので、形が崩れていても（知らない状態、読めない時刻、
 * 訳し直しの印がないなど）同期は止めず、その記事を翻訳なしとして扱う。sendo が状態を足しても、
 * 古い reader が止まらない
 */
function parseTranslation(value: unknown): ParsedTranslation | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const status = TRANSLATION_STATUSES.find((s) => s === row.status);
  const { language, title, summary, translatedAt, retranslated, failure, model, effort } = row;
  if (status === undefined) return null;
  if (typeof language !== "string" || !LANGUAGE_PATTERN.test(language)) return null;
  if (!isNullableString(title) || !isNullableString(summary)) return null;
  if (
    translatedAt !== null &&
    (typeof translatedAt !== "string" || Number.isNaN(Date.parse(translatedAt)))
  ) {
    return null;
  }
  if (typeof retranslated !== "boolean") return null;
  return {
    language,
    status,
    title,
    summary,
    translatedAt,
    retranslated,
    failure: parseTranslationFailure(failure),
    model: nonEmptyString(model),
    effort: nonEmptyString(effort),
  };
}

/**
 * 訳したモデルと思考量（sendo の docs/decisions/translation.md の 18、この reader の translation.md の
 * 1）。ラベルに足すだけなので、文字でない値と空の文字は届かないもの（null）とし、翻訳のほかの項目は
 * 使う。知らない値（sendo がモデルや思考量を足した）は捨てずに持ち、画面が届いたまま出す
 */
function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** 確かめた記事の翻訳。訳せなかった理由は、知らない値も捨てずに持つ（TranslationFailure） */
type ParsedTranslation = Omit<Schemas["SyncArticleTranslation"] & object, "failure"> & {
  failure: TranslationFailure | null;
};

/**
 * 訳せなかった理由（sendo の docs/decisions/translation.md の 17）。形が崩れていたら（文字列でない、
 * など）、翻訳は残して理由だけをなしにする。知らない値（sendo が種類を足した）は捨てずに持ち、画面が
 * そのほかの失敗として出す
 */
function parseTranslationFailure(value: unknown): TranslationFailure | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const { kind, category, stage } = value as Record<string, unknown>;
  if (typeof kind !== "string" || typeof stage !== "string" || !isNullableString(category)) {
    return null;
  }
  return { kind, category, stage };
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** 保存 API の応答にも、差分同期と同じ境界の検証を使う。 */
export function toSavedPage(body: unknown): SavedPage {
  const page = parseSavedPage(record(body, "page"), "page");
  return { ...page, savedAt: Date.parse(page.savedAt) };
}

function parseSavedPage(row: Record<string, unknown>, field: string): Schemas["SavedPage"] {
  const url = normalizeSavedUrl(string(row.url, `${field}.url`));
  if (url === null) throw invalid(`${field}.url`);
  return {
    id: savedId(row.id, `${field}.id`),
    url,
    title: nullableString(row.title, `${field}.title`),
    savedAt: time(row.savedAt, `${field}.savedAt`),
  };
}

/** ベルを付けた応答（POST /bells）にも、差分同期と同じ境界の検証を使う */
export function toBell(body: unknown): Bell {
  return toLocalBell(parseBell(record(body, "bell"), "bell"));
}

/** sendo のベルを core の形にする。組を見分けるための照合用の言葉も、ここで作る */
function toLocalBell(bell: ParsedBell): Bell {
  const common = {
    id: bell.id,
    subscriptionId: bell.subscriptionId,
    createdAt: Date.parse(bell.createdAt),
  };
  return bell.words === null
    ? { ...common, feedId: bell.feedId, words: null, matchKey: null }
    : { ...common, feedId: bell.feedId, words: bell.words, matchKey: bellMatchKey(bell.words) };
}

/** 確かめたベル。購読も言葉もない有効なベルは、sendo にない（sendo の通知の 1） */
type ParsedBell = Omit<Schemas["Bell"], "feedId" | "words"> &
  ({ feedId: string; words: null } | { feedId: string | null; words: string });

function parseBell(row: Record<string, unknown>, field: string): ParsedBell {
  const common = {
    id: string(row.id, `${field}.id`),
    subscriptionId: nullableString(row.subscriptionId, `${field}.subscriptionId`),
    createdAt: time(row.createdAt, `${field}.createdAt`),
  };
  const feedId = nullableString(row.feedId, `${field}.feedId`);
  const words = nullableString(row.words, `${field}.words`);
  if (words !== null) return { ...common, feedId, words };
  if (feedId !== null) return { ...common, feedId, words };
  throw invalid(`${field}.feedId`);
}

function parseTag(row: Record<string, unknown>, field: string): Tag {
  return {
    id: string(row.id, `${field}.id`),
    name: string(row.name, `${field}.name`),
    description: string(row.description, `${field}.description`),
    createdAt: Date.parse(time(row.createdAt, `${field}.createdAt`)),
  };
}

function parseArticleTag(row: Record<string, unknown>, field: string): ArticleTag {
  const kind = row.kind;
  if (kind !== "auto" && kind !== "manual") throw invalid(`${field}.kind`);
  return {
    id: string(row.id, `${field}.id`),
    tagId: string(row.tagId, `${field}.tagId`),
    articleId: string(row.articleId, `${field}.articleId`),
    kind,
    on: boolean(row.on, `${field}.on`),
  };
}

/** タグを作った応答（POST /tags）にも、同期と同じ検証を使う */
export function toTag(body: unknown): Tag {
  return parseTag(record(body, "tag"), "tag");
}

/** 記事のタグを付け外しした応答（PUT /articles/{id}/tags/{tagId}）にも、同期と同じ検証を使う */
export function toArticleTag(body: unknown): ArticleTag {
  return parseArticleTag(record(body, "articleTag"), "articleTag");
}

/**
 * タグで絞った記事の一覧（GET /articles?tagId）の 1 ページから、記事ごとの記事のタグと、続きの
 * カーソルを取り出す（古い記事の記事のタグを補うのに使う。docs/decisions/tags.md の 2）。記事
 * そのものは使わないので、ID と記事のタグだけを確かめる
 */
export function toTaggedArticlePage(body: unknown): {
  items: { articleId: string; tags: ArticleTag[] }[];
  nextCursor: string | null;
} {
  const root = record(body, "(root)");
  return {
    items: array(root.items, "items").map((value, i) => {
      const field = `items[${i}]`;
      const row = record(value, field);
      return {
        articleId: string(row.id, `${field}.id`),
        tags: array(row.tags, `${field}.tags`).map((tag, j) =>
          parseArticleTag(record(tag, `${field}.tags[${j}]`), `${field}.tags[${j}]`),
        ),
      };
    }),
    nextCursor: nullableString(root.nextCursor, "nextCursor"),
  };
}

function savedId(value: unknown, field: string): string {
  const id = string(value, field);
  if (!SAVED_ID_PATTERN.test(id)) throw invalid(field);
  return id;
}

function invalid(field: string): ApiError {
  return new ApiError("server", `sendo の同期の応答の形が正しくない：${field}`);
}

function invalidField(field: string): never {
  throw invalid(field);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(field);
  return value as Record<string, unknown>;
}

function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw invalid(field);
  return value;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string") throw invalid(field);
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  return value === null ? null : string(value, field);
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw invalid(field);
  return value;
}

/** 読める時刻の文字列なら、そのまま返す */
function time(value: unknown, field: string): string {
  const text = string(value, field);
  if (Number.isNaN(Date.parse(text))) throw invalid(field);
  return text;
}

function nullableTime(value: unknown, field: string): string | null {
  return value === null ? null : time(value, field);
}
