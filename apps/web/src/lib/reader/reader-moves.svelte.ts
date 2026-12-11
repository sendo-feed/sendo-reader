import { type Feed, feedName, toSafeHttpUrl } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import type { ArticleListState } from "../list/list.svelte";
import type { View } from "../router.svelte";
import type { MarkAllRange } from "./mark-all.svelte";
import type { Listing } from "./reader-listing";

/** 一覧から元の記事を開いたことを記録する先と、同期を頼む先（reader.client）と、フィードの並びを読む手元の状態 */
export interface ReaderMovesReader {
  readonly client: Pick<ReaderClient, "recordLinkOpen" | "syncNow">;
  readonly folders: readonly { id: string }[];
  readonly feeds: readonly Feed[];
  readonly unread: { readonly feeds: ReadonlyMap<string, number> };
}

/** 開いている記事の画面（ArticleView）のうち、キーボードの操作で使うもの */
export interface ArticleActions {
  toggle(field: "readAt" | "starredAt"): Promise<unknown>;
  openOriginal(): void;
}

/** 画面（Reader.svelte）から受け取る、いまの画面と、移る先 */
export interface ReaderMovesView {
  /** 開いている記事（router.articleId） */
  articleId(): string | null;
  /** 開いている画面（router.view） */
  view(): View;
  /** 記事を開く・閉じる（router.openArticle） */
  openArticle(id: string | null): void;
  /** 別の画面に移る */
  go(view: View): void;
  /** 開いている記事の画面（記事を開いていなければ undefined） */
  article(): ArticleActions | undefined;
  /** 元の記事を新しいタブで開く（window.open） */
  openWindow(url: string): void;
}

/** 一覧の終わりに出す、次へ進むボタン */
export interface NextAction {
  label: string;
  go: () => void;
}

/**
 * 記事とフィードの間の移動と、選んでいる記事への操作（Reader.svelte のキーボードの操作と、一覧の終わりの
 * ボタン）。
 *
 * - 次・前の記事（j、k、n、p）：開いている記事か、選んでいる記事の隣に移る。一覧の終わりでは続きを読んで
 *   から移り、続きがなければ何もしない（選んでいる記事も、開いている記事も替えない）
 * - 次・前の未読のフィード（Shift+J、Shift+K）：左のメニューに並ぶ順（フォルダごと、そのあとにフォルダ
 *   なし）で、開いているフィードの隣の未読のあるフィードへ移る。なければ何もしない
 * - 一覧の終わりのボタン：未読が残っていればまとめて既読にしてから、次の未読のフィードへ移る
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ReaderMoves {
  readonly #reader: ReaderMovesReader;
  readonly #list: ArticleListState;
  readonly #view: ReaderMovesView;
  /** 左のメニューに並ぶ順のフィード（フォルダごと、そのあとにフォルダなし） */
  readonly #feedOrder = $derived.by(() => [
    ...this.#reader.folders.flatMap((folder) =>
      this.#reader.feeds.filter((f) => f.folderId === folder.id),
    ),
    ...this.#reader.feeds.filter((feed) => feed.folderId === null),
  ]);

  constructor(reader: ReaderMovesReader, list: ArticleListState, view: ReaderMovesView) {
    this.#reader = reader;
    this.#list = list;
    this.#view = view;
  }

  /** 次（1）・前（-1）の記事に移る。open なら開き、そうでなければ選ぶだけ（記事を開いていれば開く） */
  async step(delta: 1 | -1, open = true): Promise<void> {
    const list = this.#list;
    const next = await list.step(this.#view.articleId() ?? list.cursorId, delta);
    if (next === null) return;
    list.cursorId = next.id;
    if (open || this.#view.articleId() !== null) this.#view.openArticle(next.id);
  }

  /** 開いている記事か、一覧で選んでいる記事の、既読かスターを切り替える */
  toggle(field: "readAt" | "starredAt"): void {
    if (this.#view.articleId() !== null) {
      void this.#view.article()?.toggle(field);
      return;
    }
    const article = this.#list.find(this.#list.cursorId);
    if (article !== null) this.#list.toggle(article, field).catch(() => {});
  }

  /** 開いている記事か、一覧で選んでいる記事の、元の記事を開く */
  openOriginal(): void {
    if (this.#view.articleId() !== null) {
      this.#view.article()?.openOriginal();
      return;
    }
    const article = this.#list.find(this.#list.cursorId);
    const link = toSafeHttpUrl(article?.url ?? null);
    if (article === null || link === null) return;
    this.#view.openWindow(link);
    // 一覧から開いたときは閲覧がないので、押すたびに新しい記録（docs/decisions/activity.md の 6）
    void this.#reader.client
      .recordLinkOpen({
        articleId: article.id,
        kind: "original",
        url: link,
        viewEventId: null,
        userId: null,
      })
      .catch(() => {});
  }

  /** 次（1）・前（-1）の未読のあるフィードへ移る。なければ何もしない */
  stepFeed(delta: 1 | -1): void {
    const feed = this.#besideFeed(delta);
    if (feed !== null) this.#view.go({ kind: "feed", id: feed.id });
  }

  /** 今すぐ同期する */
  syncNow(): void {
    void this.#reader.client.syncNow().catch(() => {});
  }

  /**
   * 一覧の終わりに出す、次へ進むボタン。未読が残っていれば既読にしてから、次のフィードへ移る。
   * markAll：まとめて既読にする（MarkAll の run）
   */
  next(
    listing: Listing | null,
    markAll: (range?: MarkAllRange, reload?: boolean) => Promise<void>,
  ): NextAction | null {
    if (listing === null || listing.scope === null) return null;
    const unread = listing.unread ?? 0;
    const feed = listing.kind === "feed" ? this.#besideFeed(1) : null;
    if (feed === null) {
      return unread === 0 ? null : { label: "Mark all as read", go: () => void markAll({}, true) };
    }
    const title = feedName(feed);
    return {
      label: unread === 0 ? `Next: ${title}` : `Mark all as read, next: ${title}`,
      go: () => {
        if (unread > 0) void markAll();
        this.#view.go({ kind: "feed", id: feed.id });
      },
    };
  }

  /** 開いているフィードから見て、次（1）・前（-1）の、未読のあるフィード */
  #besideFeed(delta: 1 | -1): Feed | null {
    const view = this.#view.view();
    const order = this.#feedOrder;
    const from = view.kind === "feed" ? order.findIndex((feed) => feed.id === view.id) : -1;
    if (from === -1 && delta === -1) return null;
    for (let i = from + delta; i >= 0 && i < order.length; i += delta) {
      const feed = order[i];
      if (feed !== undefined && (this.#reader.unread.feeds.get(feed.id) ?? 0) > 0) return feed;
    }
    return null;
  }
}
