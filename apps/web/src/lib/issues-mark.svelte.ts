import type { UserHealth, UserHealthMetric, UserHealthQuery } from "@sendo-reader/core";
import type { DashboardScope } from "./dashboard-scope";

/**
 * サイドバーの Dashboard の入口の印（docs/decisions/dashboard-issues.md の 7）。サイドバーと一緒に静的に読み込む
 * （performance.md の 1）ので、Issues のタブの書き方（issues.ts）とは分け、小さく保つ
 */

/** 印とタブの数（dashboard-issues.md の 1・7）。危険と注意の指標の数の和と、色 */
export interface IssueCount {
  count: number;
  tone: "danger" | "warning";
}

/**
 * タブの名前に添える数と、サイドバーの入口の印（1・7）。危険と注意の指標の数の和。unknown と知らない状態は
 * 数えない。tone は、危険があれば danger、注意だけなら warning。危険も注意もなければ null（数を出さない）
 */
export function issueCount(health: readonly UserHealthMetric[]): IssueCount | null {
  let critical = 0;
  let warning = 0;
  for (const item of health) {
    if (item.state === "critical") critical++;
    else if (item.state === "warning") warning++;
  }
  if (critical + warning === 0) return null;
  return { count: critical + warning, tone: critical > 0 ? "danger" : "warning" };
}

/** 入口の title と読み上げ（7） */
export function issuesMarkLabel(mark: IssueCount | null): string {
  return mark === null ? "Dashboard" : `Dashboard（対処の要る問題が ${mark.count} つあります）`;
}

/** 画面が前に戻ったときに読み直すまでの間（7）。前に読み始めてから、これ以上たっていれば読む */
export const MARK_REFRESH_MS = 15 * 60_000;

/** 印のために読む頼み。key は、ユーザーと範囲から作る */
export interface IssuesMarkRequest {
  key: string;
  userId: string;
  scope: Extract<DashboardScope, { kind: "all" } | { kind: "ids" }>;
}

/**
 * 入口の印の読み込み（7）。sendo の答えは画面のメモリーにだけ持ち、手元（DB、localStorage）に覚えない。
 *
 * - 読むのは、範囲が決まったとき（起動）、範囲かユーザーが替わったとき、画面が前に戻ったとき（前に読み始めてから
 *   15 分以上たっていれば）、購読の所属を変える操作を送り終えたとき。一定の間隔と online では読まない
 * - 読まない範囲（setRequest(null)）と、購読の所属を変える操作が残っている間は、読まず、印を出さない
 * - 範囲かユーザーが替わったら、読み直す前に印を消し、前の読み込みの答えは使わない
 * - 読めなかったら（届かない、404、400、401、sendo のユーザーが違う）、印を消す。失敗の表示は出さない
 * - Dashboard を開いている間は裏で読まず、印は Issues のタブの数と同じにする。Dashboard の読み込みも、15 分を
 *   数える「前に読み始めた」時刻に数える
 */
export class IssuesMark {
  mark = $state.raw<IssueCount | null>(null);

  readonly #read: (userId: string, query: UserHealthQuery) => Promise<UserHealth>;
  readonly #now: () => number;
  #request: IssuesMarkRequest | null = null;
  /** 購読の所属を変える操作が残っているか（null はまだ分からない） */
  #pending: boolean | null = null;
  /** 開いている Dashboard の数（ふつうは 0 か 1） */
  #dashboards = 0;
  #generation = 0;
  /** 前に読み始めた時刻（裏の読み込みと Dashboard の読み込み）。まだ読んでいなければ null */
  #startedAt: number | null = null;

  constructor(
    read: (userId: string, query: UserHealthQuery) => Promise<UserHealth>,
    now: () => number = Date.now,
  ) {
    this.#read = read;
    this.#now = now;
  }

  /** 読む頼み。null は読まない（ログインしていない、範囲が決まらない、0 件選択など） */
  setRequest(request: IssuesMarkRequest | null): void {
    if ((request?.key ?? null) === (this.#request?.key ?? null)) return;
    this.#request = request;
    if (this.#dashboards > 0) return;
    this.#clear();
    void this.#load();
  }

  /** 購読の所属を変える操作が残っているか（null はまだ分からない）。送り終えたら読む */
  setPending(pending: boolean | null): void {
    const was = this.#pending;
    this.#pending = pending;
    if (this.#dashboards > 0) return;
    if (pending === true) {
      if (was !== true) this.#clear();
      return;
    }
    if (pending === false && was !== false) void this.#load();
  }

  /** 画面が前に戻った。前に読み始めてから 15 分以上たっていれば読む */
  visible(): void {
    if (this.#dashboards > 0) return;
    if (this.#startedAt !== null && this.#now() - this.#startedAt < MARK_REFRESH_MS) return;
    void this.#load();
  }

  /** 手元のデータを消した知らせ（onCleared。ログアウト、ユーザーの切り替え）。印を消し、読みかけの答えも使わない */
  discard(): void {
    this.#clear();
  }

  /**
   * Dashboard を開いた。閉じるまで裏で読まず、読みかけの答えも使わない。印は showDashboard で渡した答えから出す。
   * 閉じる関数を返す（閉じても印はそのまま残す）
   */
  attachDashboard(): () => void {
    this.#dashboards += 1;
    this.#generation += 1;
    let attached = true;
    return () => {
      if (!attached) return;
      attached = false;
      this.#dashboards -= 1;
    };
  }

  /** Dashboard が Issues の指標を読み始めた（15 分を数える時刻に入れる） */
  dashboardStarted(): void {
    this.#startedAt = this.#now();
  }

  /** Dashboard の Issues のタブが出している答え（null は出していない）。印をタブの数と同じにする */
  showDashboard(health: UserHealth | null): void {
    if (this.#dashboards === 0) return;
    this.mark = health === null ? null : issueCount(health.health);
  }

  #clear(): void {
    this.#generation += 1;
    this.mark = null;
  }

  async #load(): Promise<void> {
    const request = this.#request;
    if (request === null || this.#pending !== false || this.#dashboards > 0) return;
    const generation = ++this.#generation;
    this.#startedAt = this.#now();
    let mark: IssueCount | null;
    try {
      const health = await this.#read(
        request.userId,
        request.scope.kind === "ids" ? { workspaceIds: [...request.scope.ids] } : {},
      );
      mark = issueCount(health.health);
    } catch {
      mark = null;
    }
    if (generation !== this.#generation) return;
    this.mark = mark;
  }
}
