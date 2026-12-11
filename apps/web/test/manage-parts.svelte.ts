import type { Bell, Feed, FeedFetchTimes, SyncStatus, Table } from "@sendo-reader/core";
import { flushSync } from "svelte";
import type { IssuesMarkRequest } from "../src/lib/dashboard/issues-mark.svelte";
import { SidebarMark } from "../src/lib/dashboard/sidebar-mark.svelte";
import { ManageFeeds } from "../src/lib/manage/manage-feeds.svelte";

/** テストが答えを決めるまで待たせる頼み */
export interface Pending<T, A = unknown> {
  args: A;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function waiting<T, A>(list: Pending<T, A>[], args: A): Promise<T> {
  return new Promise((resolve, reject) => list.push({ args, resolve, reject }));
}

/** 知らせ（onChange、onCleared）を受ける偽の窓口の土台 */
class Listeners {
  readonly #cleared = new Set<() => void>();
  readonly #changes = new Set<(tables: ReadonlySet<Table>) => void>();

  onCleared = (listener: () => void): (() => void) => {
    this.#cleared.add(listener);
    return () => this.#cleared.delete(listener);
  };
  onChange = (listener: (tables: ReadonlySet<Table>) => void): (() => void) => {
    this.#changes.add(listener);
    return () => this.#changes.delete(listener);
  };

  /** 手元のデータを消した知らせを送る */
  clear(): void {
    for (const listener of this.#cleared) listener();
  }

  /** 手元の表が変わった知らせを送る */
  change(...tables: Table[]): void {
    for (const listener of this.#changes) listener(new Set(tables));
  }

  /** 受けている知らせの数（止めたかを見る） */
  get listeners(): number {
    return this.#cleared.size + this.#changes.size;
  }
}

/** サイドバーの入口の印（IssuesMark）の代わり。受けた呼び出しを覚える */
export class FakeIssuesMark {
  readonly requests: (IssuesMarkRequest | null)[] = [];
  readonly pending: boolean[] = [];
  visibles = 0;
  discards = 0;
  setRequest(request: IssuesMarkRequest | null): void {
    this.requests.push(request);
  }
  setPending(pending: boolean): void {
    this.pending.push(pending);
  }
  visible(): void {
    this.visibles += 1;
  }
  discard(): void {
    this.discards += 1;
  }
}

export class FakeSidebarClient extends Listeners {
  readonly pendingChecks: Pending<boolean, null>[] = [];
  hasPendingScopeChanges = () => waiting(this.pendingChecks, null);
}

/** 手元の状態（ReaderState のうち、サイドバーの入口の印が使うもの） */
export class SidebarReaderLike {
  user = $state.raw<{ id: string } | null>({ id: "u1" });
  workspaceIds = $state.raw<readonly string[] | undefined>(undefined);
  workspaceSelectionInherited = $state(false);
  workspaceDataReady = $state(true);
  workspaces = $state.raw<readonly { id: string }[]>([]);
  articlesVersion = $state(0);
  status = $state.raw<Pick<SyncStatus, "pending" | "syncing"> | null>({
    pending: 0,
    syncing: false,
  });
  readonly client = new FakeSidebarClient();
  readonly issuesMark = new FakeIssuesMark();
}

/** components/Sidebar.svelte と同じ形で SidebarMark を作ってつなぐ（部品の初期化の中で作り、connect を呼ぶ） */
export class SidebarMarkLike {
  readonly reader = new SidebarReaderLike();
  readonly mark: SidebarMark;
  readonly destroy: () => void;

  constructor(setup: (reader: SidebarReaderLike) => void = () => {}) {
    setup(this.reader);
    let mark: SidebarMark | undefined;
    this.destroy = $effect.root(() => {
      mark = new SidebarMark(this.reader);
      mark.connect();
    });
    if (mark === undefined) throw new Error("SidebarMark を作れなかった");
    this.mark = mark;
    flushSync();
  }
}

/** 偽の窓口。購読の管理の Feeds が呼ぶものだけを持つ。読み込みはテストが resolve するまで待たせる */
export class FakeFeedsClient extends Listeners {
  readonly latestDates: Pending<Map<string, number>, null>[] = [];
  readonly cachedTimes: Pending<FeedFetchTimes | null, string>[] = [];
  readonly latestTimes: Pending<FeedFetchTimes | null, string>[] = [];
  readonly bellWrites: Pending<void, { feedId: string; on?: boolean; words?: string }>[] = [];
  readonly calls: unknown[][] = [];
  bells: Bell[] = [];

  listLatestArticleDates = () => waiting(this.latestDates, null);
  getFeedFetchTimes = (feedId: string) => waiting(this.cachedTimes, feedId);
  refreshFeedFetchTimes = (feedId: string) => waiting(this.latestTimes, feedId);
  listBells = async (): Promise<Bell[]> => [...this.bells];
  setFeedBell = (feedId: string, on: boolean) => waiting(this.bellWrites, { feedId, on });
  setFeedBellWords = (feedId: string, words: string) => waiting(this.bellWrites, { feedId, words });
  setFeedAutoTagging = async (feedId: string, enabled: boolean) => {
    this.calls.push(["setFeedAutoTagging", feedId, enabled]);
  };
  moveFeed = async (feedId: string, folderId: string | null) => {
    this.calls.push(["moveFeed", feedId, folderId]);
  };
  moveFeedToWorkspace = async (
    feedId: string,
    subscriptionId: string,
    workspaceId: string | null,
  ) => {
    this.calls.push(["moveFeedToWorkspace", feedId, subscriptionId, workspaceId]);
  };
  unsubscribe = async (feedId: string) => {
    this.calls.push(["unsubscribe", feedId]);
  };
}

export class FeedsReaderLike {
  user = $state.raw<{ id: string } | null>({ id: "u1" });
  readonly client = new FakeFeedsClient();
}

/**
 * components/manage/Feeds.svelte と同じ形で ManageFeeds を作ってつなぐ。窓を開いている購読は、部品と同じく
 * menuOpen と selectedId から渡す
 */
export class ManageFeedsLike {
  readonly reader = new FeedsReaderLike();
  menuOpen = $state(false);
  selectedId = $state<string | null>(null);
  readonly feeds: ManageFeeds;
  readonly destroy: () => void;

  constructor(setup: (reader: FeedsReaderLike) => void = () => {}) {
    setup(this.reader);
    let feeds: ManageFeeds | undefined;
    this.destroy = $effect.root(() => {
      feeds = new ManageFeeds(this.reader);
      feeds.connect(() => (this.menuOpen ? this.selectedId : null));
    });
    if (feeds === undefined) throw new Error("ManageFeeds を作れなかった");
    this.feeds = feeds;
    flushSync();
  }

  /** 部品の openMenu と同じく、購読の窓を開く */
  open(feedId: string): void {
    this.selectedId = feedId;
    this.menuOpen = true;
    flushSync();
  }
}

export function feed(id: string, extra: Partial<Feed> = {}): Feed {
  return {
    id,
    url: `https://${id}.test/feed`,
    title: id,
    displayName: null,
    folderId: null,
    ...extra,
  } as Feed;
}

export function bell(id: string, feedId: string | null, words: string | null = null): Bell {
  return {
    id,
    subscriptionId: null,
    createdAt: 0,
    feedId,
    words,
    matchKey: words,
  } as Bell;
}

/** 状態を変えたあと、effect を流す */
export function flush(): void {
  flushSync();
}

/** 待っている読み書きを流す */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
