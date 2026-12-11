import {
  ApiError,
  type Feed,
  type FeedCandidate,
  type SubscriptionPreview,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";

/** 記事の一覧のページとして読んだもの（sendo の page-feed-discovery.md の 12） */
export type ListPagePreview = Extract<SubscriptionPreview, { kind: "page" }>["page"];

/** 購読を足す画面（components/manage/AddFeed.svelte）が呼ぶ窓口（reader.client）と手元の状態 */
export interface AddFeedReader {
  readonly client: Pick<
    ReaderClient,
    "discoverFeeds" | "previewSubscription" | "subscribe" | "syncNow"
  >;
  /** タブで選んでいるワークスペース（All なら undefined） */
  readonly workspaceIds: readonly string[] | undefined;
}

/**
 * 入れた URL で見つけたもの。feeds はフィードの候補（1 つ以上）。page は、フィードのないサイトを記事の一覧の
 * ページとして読んだもので、method は勧める購読の方式
 */
export type FoundFeeds =
  | { kind: "feeds"; candidates: FeedCandidate[] }
  | { kind: "page"; page: ListPagePreview; method: "sitemap" | "cards" };

/** 購読する頼み */
export interface SubscribeRequest {
  url: string;
  folderId: string | null;
  /** 足す先のワークスペース。useDefault はデフォルトのワークスペースに足す（sendo が決める） */
  workspace: string | null | { useDefault: true };
  /** サイトマップの区切り（カードの方式なら null） */
  sitemapPrefixes: string[] | null;
}

/**
 * 購読した結果。feed は足した購読（手元にまだ届いていなければ null）、outside は足した先が選んでいる範囲の外か。
 * 失敗したら error と、断られたワークスペース（選べる先から外す。なければ null）
 */
export type SubscribeResult =
  | { ok: true; feed: Feed | null; outside: boolean }
  | { ok: false; error: unknown; rejectedWorkspace: string | null };

/**
 * 購読を足す操作（sendo に届かないとできない。docs/decisions/local-first.md の 1）。部品は入力と選んだものと文を持つ。
 *
 * - 見つける：フィードを探し、なければ sendo に記事の一覧のページとして読んでもらう（robots.txt と同じホストへの
 *   順番を守るので時間がかかる。読み始めるときに onPage で知らせる）。区切りの候補があれば区切りの方式を勧める
 *   （sendo の page-feed-sitemaps.md の 1）。途中で止めて候補が空なら区切りでは購読できないので、別のホストの
 *   カードがあればカードの方式にする
 * - 購読する：足した先が、選んでいる範囲の外かを、購読による読み直しの間も利用者が選んだ範囲から判定する。
 *   ワークスペースがない（workspace_not_found）か、同期の続きの印が古い（cursor_invalid）と断られたら、同期して
 *   手元を新しくする
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class AddFeedActions {
  readonly #reader: AddFeedReader;

  constructor(reader: AddFeedReader) {
    this.#reader = reader;
  }

  /** 入れた URL でフィードを見つける。失敗を投げる */
  async find(target: string, onPage: () => void): Promise<FoundFeeds> {
    const client = this.#reader.client;
    const found = await client.discoverFeeds(target);
    if (found.length > 0) return { kind: "feeds", candidates: found };
    onPage();
    const preview = await client.previewSubscription(target);
    if (preview.kind === "feed") return { kind: "feeds", candidates: [preview.feed] };
    const sitemap = preview.page.sitemap;
    const method =
      sitemap !== null && (sitemap.groups.length > 0 || preview.page.articles.length === 0)
        ? "sitemap"
        : "cards";
    return { kind: "page", page: preview.page, method };
  }

  /** 購読する。失敗は投げずに返す */
  async subscribe(request: SubscribeRequest): Promise<SubscribeResult> {
    const reader = this.#reader;
    const { workspace } = request;
    try {
      const feed = await reader.client.subscribe(
        request.url,
        request.folderId,
        workspace,
        request.sitemapPrefixes,
      );
      const scope = reader.workspaceIds;
      const actual = feed?.workspaceId;
      const outside =
        scope !== undefined && actual !== undefined && (actual === null || !scope.includes(actual));
      return { ok: true, feed, outside };
    } catch (error) {
      let rejectedWorkspace: string | null = null;
      if (error instanceof ApiError && error.code === "workspace_not_found") {
        if (typeof workspace === "string") rejectedWorkspace = workspace;
        if (rejectedWorkspace !== null) void reader.client.syncNow().catch(() => {});
      }
      if (error instanceof ApiError && error.kind === "cursor_invalid") {
        void reader.client.syncNow().catch(() => {});
      }
      return { ok: false, error, rejectedWorkspace };
    }
  }
}
