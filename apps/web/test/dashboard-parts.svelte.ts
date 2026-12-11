import type {
  Article,
  Bell,
  Feed,
  ReadingSummary,
  ReadingSummaryQuery,
  SyncStatus,
  Table,
  UserHealth,
  UserHealthQuery,
} from "@sendo-reader/core";
import { flushSync } from "svelte";
import type { DashboardPeriod } from "../src/lib/dashboard/dashboard";
import { DashboardPage } from "../src/lib/dashboard/dashboard-page.svelte";
import { IssuesLoader } from "../src/lib/dashboard/issues-loader.svelte";
import { IssuesRows } from "../src/lib/dashboard/issues-rows.svelte";

/** テストが答えを決めるまで待たせる頼み */
export interface Pending<T, A = unknown> {
  args: A;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function waiting<T, A>(list: Pending<T, A>[], args: A): Promise<T> {
  return new Promise((resolve, reject) => list.push({ args, resolve, reject }));
}

/**
 * 偽の窓口。Dashboard と Issues の行が呼ぶものだけを持つ。sendo に聞くもの（summarizeReading、checkUserHealth、
 * subscribe）と、手元の DB に聞くもの（hasPendingScopeChanges など）は、テストが resolve するまで待たせる
 */
export class FakeDashboardClient {
  readonly readings: Pending<ReadingSummary, { userId: string; query: ReadingSummaryQuery }>[] = [];
  readonly healths: Pending<UserHealth, { userId: string; query: UserHealthQuery }>[] = [];
  readonly pendingChecks: Pending<boolean, null>[] = [];
  readonly bellChecks: Pending<string[], null>[] = [];
  readonly articleReads: Pending<
    Article[],
    { ids: readonly string[]; workspaceIds: readonly string[] | undefined }
  >[] = [];
  readonly latestDates: Pending<Map<string, number>, null>[] = [];
  readonly subscribes: Pending<
    Feed | null,
    { url: string; workspace: string | null | { useDefault: true } | undefined }
  >[] = [];
  readonly unsubscribes: Pending<void, string>[] = [];
  readonly bellRemovals: Pending<void, string>[] = [];
  bells: Bell[] = [];
  syncs = 0;
  readonly #cleared = new Set<() => void>();
  readonly #changes = new Set<(tables: ReadonlySet<Table>) => void>();

  summarizeReading = (userId: string, query: ReadingSummaryQuery) =>
    waiting(this.readings, { userId, query });
  checkUserHealth = (userId: string, query: UserHealthQuery) =>
    waiting(this.healths, { userId, query });
  hasPendingScopeChanges = () => waiting(this.pendingChecks, null);
  listPendingBellRemovals = () => waiting(this.bellChecks, null);
  getArticles = (ids: readonly string[], workspaceIds?: readonly string[]) =>
    waiting(this.articleReads, { ids, workspaceIds });
  listLatestArticleDates = () => waiting(this.latestDates, null);
  subscribe = (
    url: string,
    _folderId?: string | null,
    workspace?: string | null | { useDefault: true },
  ) => waiting(this.subscribes, { url, workspace });
  unsubscribe = (feedId: string) => waiting(this.unsubscribes, feedId);
  removeBell = (bellId: string) => waiting(this.bellRemovals, bellId);
  listBells = async (): Promise<Bell[]> => [...this.bells];
  syncNow = async (): Promise<SyncStatus> => {
    this.syncs += 1;
    return {} as SyncStatus;
  };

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

  /** 受けている知らせの数（止めたかを見る） */
  get listeners(): number {
    return this.#cleared.size + this.#changes.size;
  }
}

/** サイドバーの入口の印の代わり。Dashboard から受けた呼び出しを覚える */
export class FakeIssuesMark {
  attached = 0;
  started = 0;
  shown: (UserHealth | null)[] = [];
  attachDashboard(): () => void {
    this.attached += 1;
    return () => {
      this.attached -= 1;
    };
  }
  dashboardStarted(): void {
    this.started += 1;
  }
  showDashboard(health: UserHealth | null): void {
    this.shown.push(health);
  }
}

/** 手元の状態（ReaderState のうち、Dashboard と Issues の行が使うもの） */
export class DashboardReaderLike {
  user = $state<{ id: string } | null>({ id: "u1" });
  workspaceIds = $state.raw<readonly string[] | undefined>(undefined);
  workspaceSelectionInherited = $state(false);
  workspaceDataReady = $state(true);
  workspaces = $state.raw<readonly { id: string }[]>([]);
  feeds = $state.raw<readonly Feed[]>([]);
  allFeeds = $state.raw<readonly Feed[]>([]);
  articlesVersion = $state(0);
  status = $state.raw<Pick<SyncStatus, "pending" | "syncing" | "error"> | null>({
    pending: 0,
    syncing: false,
    error: null,
  });
  readonly client = new FakeDashboardClient();
  readonly issuesMark = new FakeIssuesMark();
}

/**
 * routes/Dashboard.svelte と同じ形で DashboardPage を作ってつなぐ（部品の初期化の中で作り、connect を呼ぶ）。
 * 期間は URL の ?period= の代わりに period に持つ
 */
export class DashboardLike {
  readonly reader = new DashboardReaderLike();
  period = $state<DashboardPeriod>("today");
  readonly page: DashboardPage;
  readonly destroy: () => void;

  constructor() {
    let page: DashboardPage | undefined;
    this.destroy = $effect.root(() => {
      page = new DashboardPage(this.reader, () => this.period, {
        now: () => Date.parse("2026-12-01T03:00:00Z"),
        timeZone: () => "Asia/Tokyo",
      });
      page.connect();
    });
    if (page === undefined) throw new Error("DashboardPage を作れなかった");
    this.page = page;
    flushSync();
  }
}

/**
 * components/dashboard/IssuesContent.svelte と同じ形で IssuesRows を作ってつなぐ。loader は Dashboard が作る
 * IssuesLoader で、ここでは読み込みを使わない
 */
export class IssuesRowsLike {
  readonly reader = new DashboardReaderLike();
  readonly loader = new IssuesLoader(() => new Promise(() => {}));
  readonly rows: IssuesRows;
  readonly destroy: () => void;

  constructor(setup: (reader: DashboardReaderLike) => void = () => {}) {
    setup(this.reader);
    let rows: IssuesRows | undefined;
    this.destroy = $effect.root(() => {
      rows = new IssuesRows(this.reader, () => this.loader);
      rows.connect();
    });
    if (rows === undefined) throw new Error("IssuesRows を作れなかった");
    this.rows = rows;
    flushSync();
  }
}

/** 状態を変えたあと、effect を流す */
export function flush(): void {
  flushSync();
}

/** 待っている読み書きを流す */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
