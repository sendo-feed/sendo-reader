import { ApiError, type SyncStatus } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { untrack } from "svelte";
import { healthConclusion } from "../system/health-summary";
import {
  type DashboardPeriod,
  type DashboardScope,
  moveWhenFocus,
  resolveScope,
  scopeKey,
  type WhenFocus,
} from "./dashboard";
import { issueCount } from "./issues";
import { IssuesLoader } from "./issues-loader.svelte";
import type { IssuesMark } from "./issues-mark.svelte";
import { type ReadingEnv, ReadingLoader } from "./reading-summary.svelte";

/** Dashboard が読む窓口（reader.client）と手元の状態（ReaderState のうち、使うもの） */
export interface DashboardReader {
  readonly client: Pick<
    ReaderClient,
    | "summarizeReading"
    | "checkUserHealth"
    | "hasPendingScopeChanges"
    | "listPendingBellRemovals"
    | "onCleared"
    | "syncNow"
    | "getArticles"
  >;
  readonly issuesMark: Pick<IssuesMark, "attachDashboard" | "showDashboard" | "dashboardStarted">;
  readonly user: { id: string } | null;
  /** タブで選んでいるワークスペース（All なら undefined） */
  readonly workspaceIds: readonly string[] | undefined;
  readonly workspaceSelectionInherited: boolean;
  readonly workspaceDataReady: boolean;
  readonly workspaces: readonly { id: string }[];
  readonly articlesVersion: number;
  readonly status: Pick<SyncStatus, "pending" | "syncing" | "error"> | null;
}

/** 送られていない操作を待っていて、同期が止まっているわけ（docs/decisions/dashboard.md の 3・8） */
export type OpsStopped = "unauthorized" | "unreachable" | null;

/** 読む範囲（読まない範囲なら null） */
function readable(
  scope: DashboardScope | null,
): Extract<DashboardScope, { kind: "all" } | { kind: "ids" }> | null {
  return scope !== null && (scope.kind === "all" || scope.kind === "ids") ? scope : null;
}

/**
 * Dashboard の画面（routes/Dashboard.svelte）の読み込みと、そのきっかけ（docs/decisions/dashboard.md、
 * docs/decisions/dashboard-issues.md）。Reading は ReadingLoader、Issues は IssuesLoader が読み、ここは
 * 何をいつ渡すかを持つ。
 *
 * - 範囲（3）は、タブの選択を手元のワークスペースの一覧で絞って決める。同期で手元の一覧を読み直している間は
 *   前の範囲のまま。範囲が同じなら、置き換えない
 * - 範囲（か、ユーザー）が変わったら、両方を読み直す。期間が変わったら Reading だけを読み直す（dashboard-issues.md
 *   の 8）
 * - 購読をワークスペースへ移す操作か、購読をやめる操作が送られていない間は読まない（3）。積んだとき（購読の表が
 *   変わる）と、送り終えたとき（同期の様子の未送信の数が変わる）に確かめ直す。確かめられない（版の違うタブ
 *   など）ときは、読んで、読めなかった文を出す
 * - Issues の行で外したベルは、外す操作を送り終えたかを、外したときと同期の様子の未送信の数が変わったときに
 *   確かめ直す（dashboard-issues.md の 6）。確かめられないときは、送り終えたとみなす（外したベルを隠したままに
 *   しない）
 * - 裏から前に戻ったとき、届かなかったあとにつながったときに読み直す（5）。一定の間隔では読み直さない
 * - 手元のデータを消した（ログアウト、ユーザーの切り替え）ら、出している集計と指標を捨てる（2）
 * - 開いている間は、サイドバーの入口の印の裏の読み込みを止め、印を Issues のタブの数と同じにする。Dashboard の
 *   読み込みも、印の 15 分を数える時刻に入れる（dashboard-issues.md の 7）
 * - Articles のうち、手元にあって今の範囲に入る記事（openable）は、一覧を持たない記事の画面で開ける（6）
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class DashboardPage {
  readonly reading: ReadingLoader;
  readonly issues: IssuesLoader;
  /** 範囲（3）。まだ決まっていなければ null（読まない） */
  scope = $state.raw<DashboardScope | null>(null);
  /** 手元にあって、今の範囲に入る記事の ID */
  openable = $state.raw<ReadonlySet<string>>(new Set());
  /** Reading の When で選んでいるマス */
  readonly when = new WhenCursor();

  /** Reading が待っている操作の同期が止まっているか */
  readonly readingStopped = $derived.by(() => this.#stoppedFor(this.reading.waitingForOps));
  readonly issuesStopped = $derived.by(() => this.#stoppedFor(this.issues.waitingForOps));
  /** Issues のタブの名前に添える数と、読み上げに添える全体の結論（dashboard-issues.md の 1） */
  readonly issuesBadge = $derived.by(() => {
    const health = this.issues.health?.health ?? null;
    if (health === null) return null;
    const count = issueCount(health);
    return count === null ? null : { ...count, conclusion: healthConclusion(health).text };
  });

  readonly #reader: DashboardReader;
  readonly #period: () => DashboardPeriod;
  #pendingCheck = 0;
  #bellCheck = 0;

  /** period は、URL の ?period= から読んだ期間 */
  constructor(reader: DashboardReader, period: () => DashboardPeriod, env: ReadingEnv) {
    this.#reader = reader;
    this.#period = period;
    this.reading = new ReadingLoader(
      (userId, query) => reader.client.summarizeReading(userId, query),
      env,
    );
    this.issues = new IssuesLoader((userId, query) => {
      reader.issuesMark.dashboardStarted();
      return reader.client.checkUserHealth(userId, query);
    });
  }

  /** 読み込みのきっかけの effect を作る。部品の初期化の中で呼ぶ */
  connect(): void {
    const reader = this.#reader;
    $effect(() => reader.issuesMark.attachDashboard());
    $effect(() => reader.issuesMark.showDashboard(this.issues.health));

    $effect(() => {
      const next = resolveScope({
        selected: reader.workspaceIds,
        inherited: reader.workspaceSelectionInherited,
        ready: reader.workspaceDataReady,
        workspaces: reader.workspaces,
      });
      if (next === "keep") return;
      untrack(() => {
        if (scopeKey(next) !== scopeKey(this.scope)) this.scope = next;
      });
    });

    $effect(() => {
      const userId = reader.user?.id ?? null;
      const scope = readable(this.scope);
      untrack(() =>
        this.issues.setRequest(
          userId !== null && scope !== null
            ? { key: JSON.stringify([userId, scopeKey(scope)]), userId, scope }
            : null,
        ),
      );
    });

    $effect(() => {
      const userId = reader.user?.id ?? null;
      const scope = readable(this.scope);
      const period = this.#period();
      untrack(() =>
        this.reading.setRequest(
          userId !== null && scope !== null
            ? { key: JSON.stringify([userId, period, scopeKey(scope)]), userId, period, scope }
            : null,
        ),
      );
    });

    $effect(() => {
      void reader.articlesVersion;
      void reader.status?.pending;
      void reader.status?.syncing;
      const check = ++this.#pendingCheck;
      reader.client.hasPendingScopeChanges().then(
        (pending) => {
          if (check === this.#pendingCheck) this.#setPending(pending);
        },
        () => {
          if (check === this.#pendingCheck) this.#setPending(false);
        },
      );
    });

    $effect(() => {
      void reader.status?.pending;
      void reader.status?.syncing;
      if (this.issues.unsentBells === 0) return;
      const check = ++this.#bellCheck;
      reader.client.listPendingBellRemovals().then(
        (ids) => {
          if (check === this.#bellCheck) this.issues.bellRemovalsPending(new Set(ids));
        },
        () => {
          if (check === this.#bellCheck) this.issues.bellRemovalsPending(new Set());
        },
      );
    });

    $effect(() => {
      const onVisible = () => {
        if (document.visibilityState !== "visible") return;
        this.reading.refresh();
        this.issues.refresh();
      };
      const onOnline = () => {
        this.reading.refreshIfUnreachable();
        this.issues.refreshIfUnreachable();
      };
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("online", onOnline);
      return () => {
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("online", onOnline);
      };
    });

    $effect(() =>
      reader.client.onCleared(() => {
        this.reading.discard();
        this.issues.discard();
      }),
    );

    $effect(() => {
      const summary = this.reading.summary;
      const scope = this.scope;
      void reader.articlesVersion;
      if (summary === null || summary.articles.length === 0 || scope === null) {
        this.openable = new Set();
        return;
      }
      let active = true;
      const ids = summary.articles.map((article) => article.articleId);
      const workspaceIds = scope.kind === "ids" ? [...scope.ids] : undefined;
      reader.client.getArticles(ids, workspaceIds).then(
        (found) => {
          if (active) this.openable = new Set(found.map((article) => article.id));
        },
        () => {
          if (active) this.openable = new Set();
        },
      );
      return () => {
        active = false;
      };
    });
  }

  /** Reading の Retry。操作を待っているなら同期を頼む（送り終えたら、確かめ直して読む） */
  retryReading(): void {
    if (this.reading.waitingForOps) void this.#reader.client.syncNow().catch(() => {});
    else this.reading.refresh();
  }

  /** Issues の Retry。操作を待っているなら同期を頼む */
  retryIssues(): void {
    if (this.issues.waitingForOps) void this.#reader.client.syncNow().catch(() => {});
    else this.issues.refresh();
  }

  #setPending(pending: boolean): void {
    this.reading.setPending(pending);
    this.issues.setPending(pending);
  }

  /**
   * 送られていない操作を待っていて、同期が止まっている（3）。ログインが切れて止まっていれば unauthorized（8 の
   * 401。ログインし直すよう出す）、届かなければ unreachable（届かないときの表示と Retry を出す）
   */
  #stoppedFor(waiting: boolean): OpsStopped {
    const status = this.#reader.status;
    if (!waiting || status === null || status.syncing) return null;
    if (status.error === "unauthorized") return "unauthorized";
    return status.error !== null ? "unreachable" : null;
  }
}

/**
 * Reading の When のマス目で選んでいるマス（docs/decisions/dashboard.md の 6）。乗せた・押した・フォーカスした
 * マス（active。その文を出す）と、キーボードで動かすマス（focus。roving tabindex）。Dashboard が持ち、期間を
 * 変えて読み直し、マス目を出し直しても残す
 */
export class WhenCursor {
  active = $state<WhenFocus | null>(null);
  focus = $state<WhenFocus>({ weekday: 1, hour: 0 });

  /** マスに乗せた、マスを押した */
  show(cell: WhenFocus): void {
    this.active = { weekday: cell.weekday, hour: cell.hour };
  }

  /** マスにフォーカスが移った */
  focusOn(cell: WhenFocus): void {
    this.focus = { weekday: cell.weekday, hour: cell.hour };
    this.show(cell);
  }

  /** マス目から外れた */
  leave(): void {
    this.active = null;
  }

  /** キーで動かす。動かした先のマス（動かさないキーなら null）を返す */
  move(key: string): WhenFocus | null {
    const next = moveWhenFocus(this.focus, key);
    if (next !== null) this.focus = next;
    return next;
  }
}

/** 操作を送れないときの、ログインし直す表示に渡す失敗 */
export const SIGNED_OUT = new ApiError("unauthorized", "ログインが切れているため、操作を送れない");
