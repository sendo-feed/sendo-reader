import type { Article, ArticleQuery, Feed, MarkReadScope, UnreadCounts } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { flushSync } from "svelte";
import { ArticleListState } from "../src/lib/list/list.svelte";
import { MarkAll } from "../src/lib/reader/mark-all.svelte";
import { readerListing } from "../src/lib/reader/reader-listing";
import { ReaderMoves } from "../src/lib/reader/reader-moves.svelte";
import {
  type ShortcutActions,
  type ShortcutKeyEvent,
  ShortcutKeys,
  type ShortcutPlace,
} from "../src/lib/reader/shortcuts";
import { Toast } from "../src/lib/reader/toast.svelte";
import type { View } from "../src/lib/router.svelte";

/** 偽の窓口が受けた、まとめて既読の頼み */
export interface MarkAllCall {
  scope: MarkReadScope;
  options: Parameters<ReaderClient["markAllRead"]>[1];
  resolve(ids: string[]): void;
  reject(error: Error): void;
}

/**
 * 偽の窓口。一覧は articles を新しい順に、after の次から limit 件ずつ返す。まとめて既読は、テストが
 * resolve するまで待たせる。未読に戻す（setReadMany）は、failUndo を立てると失敗する
 */
export class FakeClient {
  articles: Article[] = [];
  readonly listed: ArticleQuery[] = [];
  readonly markAllCalls: MarkAllCall[] = [];
  readonly setReadManyCalls: { ids: readonly string[]; read: boolean }[] = [];
  failUndo = false;

  listArticles = async (query: ArticleQuery): Promise<Article[]> => {
    this.listed.push(query);
    const from =
      query.after === undefined ? 0 : this.articles.findIndex((a) => a.id === query.after?.id) + 1;
    return this.articles.slice(from, from + (query.limit ?? 50));
  };

  getArticles = async (): Promise<Article[]> => [];

  markAllRead = (scope: MarkReadScope, options: MarkAllCall["options"]): Promise<string[]> =>
    new Promise((resolve, reject) => this.markAllCalls.push({ scope, options, resolve, reject }));

  setReadMany = async (ids: readonly string[], read: boolean): Promise<void> => {
    // ワーカーに渡せる素の配列か（$state の配列は structuredClone できない）
    structuredClone(ids);
    this.setReadManyCalls.push({ ids, read });
    if (this.failUndo) throw new Error("offline");
  };

  recordLinkOpen = async (): Promise<void> => {};
  syncNow = async (): Promise<never> => new Promise(() => {});
}

export function article(id: string, publishedAt: number, feedId = "f1"): Article {
  return {
    id,
    feedId,
    url: null,
    title: id,
    summary: null,
    author: null,
    thumbnailUrl: null,
    hasContent: false,
    publishedAt,
    receivedAt: publishedAt,
    readAt: null,
    starredAt: null,
    translation: null,
  };
}

export function feed(id: string, folderId: string | null = null): Feed {
  return {
    id,
    url: `https://example.com/${id}`,
    title: id,
    displayName: null,
    siteUrl: null,
    folderId,
    iconUrl: null,
    createdAt: 0,
  };
}

/** 画面の要素の代わり（テストは Node で動き、HTMLElement がない。shortcuts.ts が instanceof で見る） */
export class FakeElement {}

/**
 * Reader.svelte と同じ形で、知らせ（Toast）、まとめて既読（MarkAll）、記事とフィードの間の移動（ReaderMoves）を
 * つなぐ。部品と同じく、初期化の中でコントローラーを作り、キーは ShortcutKeys の表を引いて同じ操作を呼ぶ。
 * 一覧の終わりのボタンも Reader.svelte の next と同じく ReaderMoves の next で作る。Reader.svelte の
 * つなぎ方（shortcutActions、MarkAll と ReaderMoves に渡すもの）を変えたら、ここも直す
 */
export class ReaderLike {
  // 手元の状態（ReaderState のうち、使うもの）
  user = $state<{ id: string } | null>({ id: "u1" });
  workspaceIds = $state.raw<readonly string[] | undefined>(undefined);
  workspaceReadCursor = $state<string | null>(null);
  workspaceDataReady = $state(true);
  feeds = $state.raw<Feed[]>([]);
  folders = $state.raw<{ id: string; name: string }[]>([]);
  unread = $state.raw<UnreadCounts>({ total: 0, feeds: new Map(), folders: new Map() });
  readonly tagCounts = new Map();
  get visibleWorkspaceIds(): readonly string[] | undefined {
    return this.workspaceIds;
  }
  feedTitle(id: string): string {
    return id;
  }
  tagName(): string | null {
    return null;
  }

  // 画面（router）
  view = $state<View>({ kind: "all" });
  articleId = $state<string | null>(null);
  /** 開いた記事（順に。null は閉じた） */
  readonly opened: (string | null)[] = [];
  /** 移った画面（順に） */
  readonly visited: View[] = [];
  /** 一覧を読み直した回数（ArticleList の reload） */
  reloads = 0;

  readonly listing = $derived.by(() => readerListing(this.view, "", false, this));
  readonly queryKey = $derived.by(() =>
    this.listing === null
      ? null
      : JSON.stringify([this.user?.id, this.workspaceIds ?? null, this.listing.query]),
  );

  readonly client = new FakeClient();
  readonly list: ArticleListState;
  readonly toast: Toast;
  readonly marks: MarkAll;
  readonly moves: ReaderMoves;
  /** 一覧の終わりに出す、次へ進むボタン（Reader.svelte の next） */
  readonly next = $derived.by(() =>
    this.moves.next(this.listing, (range, reload) => this.marks.run(range, reload)),
  );
  readonly destroy: () => void;
  readonly #keys = new ShortcutKeys(() => false);
  readonly #actions: Pick<
    ShortcutActions,
    "openNext" | "nextUnreadFeed" | "previousUnreadFeed" | "markAllRead"
  >;

  constructor() {
    this.list = new ArticleListState(this.client as unknown as ReaderClient);
    const toast = new Toast(() => true);
    this.toast = toast;
    let parts: { marks: MarkAll; moves: ReaderMoves } | undefined;
    this.destroy = $effect.root(() => {
      const marks = new MarkAll(
        this,
        {
          listing: () => this.listing,
          queryKey: () => this.queryKey,
          generation: () => this.list.generation,
          reload: async () => {
            this.reloads += 1;
            await this.list.load();
          },
        },
        toast,
      );
      marks.connect();
      const moves = new ReaderMoves(this, this.list, {
        articleId: () => this.articleId,
        view: () => this.view,
        openArticle: (id) => {
          this.opened.push(id);
          this.articleId = id;
        },
        go: (view) => {
          this.visited.push(view);
          this.view = view;
        },
        article: () => undefined,
        openWindow: () => {},
      });
      parts = { marks, moves };
    });
    if (parts === undefined) throw new Error("コントローラーを作れなかった");
    const { marks, moves } = parts;
    this.marks = marks;
    this.moves = moves;
    this.#actions = {
      openNext: () => void moves.step(1),
      nextUnreadFeed: () => moves.stepFeed(1),
      previousUnreadFeed: () => moves.stepFeed(-1),
      markAllRead: () => marks.ask(),
    };
    flushSync();
  }

  /** 開いている一覧を読む（Reader.svelte の ReaderList が、条件が変わったときに読むのと同じ） */
  async show(): Promise<void> {
    const listing = this.listing;
    await this.list.show(
      listing === null ? null : { ...listing.query, workspaceIds: this.workspaceIds },
    );
  }

  /** キーを押す（Reader.svelte の onKeydown と同じく、表を引いて操作を呼ぶ） */
  press(key: string): void {
    const event: ShortcutKeyEvent = {
      key,
      target: null,
      defaultPrevented: false,
      isComposing: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault() {},
    };
    const place: ShortcutPlace = { list: this.listing !== null, dashboardArticle: false };
    const actions = new Proxy(this.#actions, {
      get: (target, id: string) =>
        (target as Record<string, () => void>)[id] ??
        (() => {
          throw new Error(`このテストでつないでいない操作: ${id}`);
        }),
    }) as ShortcutActions;
    this.#keys.handle(event, place, actions);
  }

  /** 状態を変えたあと、effect を流す */
  flush(): void {
    flushSync();
  }
}
