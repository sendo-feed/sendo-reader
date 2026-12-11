import type { ArticleQuery, MarkReadScope, TagCount, UnreadCounts } from "@sendo-reader/core";
import type { ListProgress } from "../list/list.svelte";
import type { View } from "../router.svelte";

/**
 * 開いている一覧の中身（Reader.svelte）。画面（View）から、読む条件、見出し、まとめて既読にする範囲、未読の数を
 * 決める。状態を持たない関数だけを置き、ReaderList（reader-list.svelte.ts）が $derived で使う
 */

export type ListKind = "all" | "recentlyRead" | "starred" | "feed" | "folder" | "tag" | "search";

export interface Listing {
  kind: ListKind;
  query: ArticleQuery;
  title: string;
  /** まとめて既読にする範囲（できない一覧は null） */
  scope: MarkReadScope | null;
  /** その範囲の未読の数 */
  unread: number | null;
}

/** 一覧の中身を決めるのに読む、手元の状態（ReaderState） */
export interface ListingSource {
  readonly visibleWorkspaceIds: readonly string[] | undefined;
  readonly workspaceDataReady: boolean;
  readonly feeds: readonly { id: string }[];
  readonly folders: readonly { id: string; name: string }[];
  readonly unread: UnreadCounts;
  readonly tagCounts: ReadonlyMap<string, TagCount>;
  feedTitle(feedId: string): string;
  tagName(tagId: string): string | null;
}

/** 開いている一覧（購読の管理と設定の画面では null） */
export function readerListing(
  view: View,
  searchQuery: string,
  unreadOnly: boolean,
  reader: ListingSource,
): Listing | null {
  const workspaceIds = reader.visibleWorkspaceIds;
  const state: ArticleQuery = unreadOnly ? { state: "unread" } : {};
  switch (view.kind) {
    case "manage":
    case "manageTags":
    case "dashboard":
    case "system":
    case "add":
    case "settings":
      return null;
    case "search":
      return {
        kind: "search",
        query: { search: searchQuery },
        title: "Search",
        scope: null,
        unread: null,
      };
    case "starred":
      return {
        kind: "starred",
        query: { state: "starred" },
        title: "Saved",
        scope: null,
        unread: null,
      };
    case "recentlyRead":
      return {
        kind: "recentlyRead",
        query: { state: "read", order: "recentlyRead" },
        title: "Recently Read",
        scope: null,
        unread: null,
      };
    case "feed":
      return {
        kind: "feed",
        query: { feedId: view.id, ...state },
        title:
          workspaceIds !== undefined && !reader.feeds.some((feed) => feed.id === view.id)
            ? "All"
            : reader.feedTitle(view.id),
        scope: { feedId: view.id },
        unread: reader.unread.feeds.get(view.id) ?? 0,
      };
    case "tag":
      // タグは人ごとのもので範囲では絞らない。記事は今の範囲の購読のものだけ（tags.md の 7）。
      // まとめて既読はまだ置かない（scope は null）
      // 名前を出すのは、範囲の内に付いて見える記事があると確かめられたときだけ（範囲の外のタグの
      // 名前は出さない。docs/decisions/tags.md の 7、workspaces.md の 3）
      return {
        kind: "tag",
        query: { tagId: view.id, ...state },
        title:
          (workspaceIds === undefined ||
          (reader.workspaceDataReady && (reader.tagCounts.get(view.id)?.total ?? 0) > 0)
            ? reader.tagName(view.id)
            : null) ?? "Tags",
        scope: null,
        unread: reader.tagCounts.get(view.id)?.unread ?? 0,
      };
    case "folder":
      return {
        kind: "folder",
        query: { folderId: view.id, ...state },
        title:
          reader.folders.find((f) => f.id === view.id)?.name ??
          (workspaceIds === undefined ? "Folder" : "All"),
        scope: { folderId: view.id },
        unread: reader.unread.folders.get(view.id) ?? 0,
      };
    default:
      // 未読は、一覧の種類ではなく、絞り込みの状態（docs/decisions/settings.md の 2）
      return {
        kind: "all",
        query: { ...state },
        title: "All",
        scope: { all: true },
        unread: reader.unread.total,
      };
  }
}

/** 一覧を出さない画面の見出し */
const PAGE_TITLES: Partial<Record<View["kind"], string>> = {
  add: "Add to Sendo",
  manage: "Manage feeds",
  manageTags: "Manage semantic tags",
  dashboard: "Dashboard",
  system: "System",
};

/** 画面の見出し（タブの名前にも出す） */
export function readerPageTitle(listing: Listing | null, view: View): string {
  return listing?.title ?? PAGE_TITLES[view.kind] ?? "Settings";
}

/**
 * 開いている一覧の進み具合：この一覧を開いてから読んだ数 ÷（読んだ数 ＋ 残っている未読）。
 * 未読を数えない一覧（スター）では出さない
 */
export function listProgress(listing: Listing | null, done: number): ListProgress | null {
  if (listing === null || listing.unread === null) return null;
  const total = done + listing.unread;
  return {
    title: listing.title,
    done,
    remaining: listing.unread,
    percent: total === 0 ? 100 : Math.round((done / total) * 100),
  };
}
