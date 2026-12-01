import {
  ACCOUNT_CHANGED,
  ApiError,
  type ReadingSummary,
  type ReadingSummaryQuery,
} from "@sendo-reader/core";
import { type DashboardPeriod, type DashboardScope, periodRange } from "./dashboard";

/**
 * 読める範囲の頼み（docs/decisions/dashboard.md の 3〜5）。key は、ユーザー・期間・範囲から作る（同じなら同じ）
 */
export interface ReadingRequest {
  key: string;
  userId: string;
  period: DashboardPeriod;
  scope: Extract<DashboardScope, { kind: "all" } | { kind: "ids" }>;
}

/**
 * 読めなかったわけ（8）。unauthorized はログインし直す、unavailable は集計の API のない古い sendo（404）、
 * rejected は入力を断られた（400）、unreachable は届かない（オフライン、sendo の失敗、応答の形の誤り）
 */
export type ReadingFailure = "unauthorized" | "unavailable" | "rejected" | "unreachable";

export function readingFailure(error: unknown): ReadingFailure | "accountChanged" {
  if (error instanceof ApiError) {
    if (error.code === ACCOUNT_CHANGED) return "accountChanged";
    if (error.kind === "unauthorized") return "unauthorized";
    if (error.kind === "not_found") return "unavailable";
    if (error.status === 400) return "rejected";
  }
  return "unreachable";
}

export interface ReadingEnv {
  now(): number;
  /** 端末のタイムゾーン（読むたびに聞く） */
  timeZone(): string;
}

/**
 * Reading の区画の読み込み（dashboard.md の 3・5）。手元に置かず、画面のメモリーにだけ持つ。
 *
 * - 期間か範囲（か、ユーザー）が変わったら、前の表示を消して読み直す
 * - 購読の所属を変える操作が送られていない間（pending が true）は読まず、表示を消す。まだ分からない間（null）
 *   も読まない。送り終えたら読む
 * - 同じ期間と範囲を読み直す（裏から前に戻った、つながった、Retry）ときは、前の表示を残す。ただし、日付が
 *   変わって期間の端が変わっていたら、前の表示を消す
 * - 前の読み込みの途中で次を始めたら、前の答えは使わない
 * - 届かずに失敗したら前の表示を残して失敗を添え、404・400・401 は表示を消して文に替える
 * - ユーザーが替わったと分かった（account_changed）ら、表示を消して読み込み中のままにする（画面は、新しい
 *   ユーザーで作り直される）
 */
export class ReadingLoader {
  summary = $state.raw<ReadingSummary | null>(null);
  /** 読み込み中か、送られていない操作を待っている（出す表示がなければ、読み込み中の表示にする） */
  loading = $state(false);
  failure = $state<ReadingFailure | null>(null);
  /** 失敗そのもの（401 のときに、ログインし直す表示に渡す） */
  error = $state.raw<unknown>(null);
  /** 購読の所属を変える操作が、まだ送られていない */
  waitingForOps = $state(false);

  readonly #read: (userId: string, query: ReadingSummaryQuery) => Promise<ReadingSummary>;
  readonly #env: ReadingEnv;
  #request: ReadingRequest | null = null;
  #pending: boolean | null = null;
  #generation = 0;
  /** 出している表示の期間の端 */
  #shownRange: string | null = null;

  constructor(
    read: (userId: string, query: ReadingSummaryQuery) => Promise<ReadingSummary>,
    env: ReadingEnv,
  ) {
    this.#read = read;
    this.#env = env;
  }

  /** 読む頼み。null は読まない（範囲が決まらない、0 件選択など。画面は文を出す） */
  setRequest(request: ReadingRequest | null): void {
    if ((request?.key ?? null) === (this.#request?.key ?? null)) return;
    this.#request = request;
    this.#clear();
    void this.#load();
  }

  /** 購読の所属を変える操作が残っているか（null はまだ分からない） */
  setPending(pending: boolean | null): void {
    const was = this.#pending;
    this.#pending = pending;
    this.waitingForOps = pending === true;
    if (pending === true) {
      // 表示している間にその操作が積まれたときも、出していた表示を消す
      if (was !== true) this.#clear();
      return;
    }
    if (pending === false && was !== false) void this.#load();
  }

  /** 同じ期間と範囲を読み直す（前の表示は残す） */
  refresh(): void {
    void this.#load();
  }

  /** 届かずに失敗していたら、読み直す（ブラウザーの online） */
  refreshIfUnreachable(): void {
    if (this.failure === "unreachable") void this.#load();
  }

  /** 手元のデータを消した知らせ（onCleared）。出している集計を捨て、読みかけの答えも使わない */
  discard(): void {
    this.#clear();
  }

  #clear(): void {
    this.#generation += 1;
    this.summary = null;
    this.#shownRange = null;
    this.failure = null;
    this.error = null;
    this.loading = this.#request !== null;
  }

  async #load(): Promise<void> {
    const request = this.#request;
    if (request === null || this.#pending !== false) return;
    const timeZone = this.#env.timeZone();
    const range = periodRange(request.period, this.#env.now(), timeZone);
    const rangeKey = `${range.since}/${range.until}`;
    // 日付が変わって期間の端が変わった。前の日の数を、今日の数として見せない
    if (this.#shownRange !== null && this.#shownRange !== rangeKey) {
      this.summary = null;
      this.#shownRange = null;
    }
    const generation = ++this.#generation;
    this.loading = true;
    try {
      const summary = await this.#read(request.userId, {
        ...range,
        timeZone,
        ...(request.scope.kind === "ids" && { workspaceIds: [...request.scope.ids] }),
      });
      if (generation !== this.#generation) return;
      this.summary = summary;
      this.#shownRange = rangeKey;
      this.failure = null;
      this.error = null;
    } catch (error) {
      if (generation !== this.#generation) return;
      const failure = readingFailure(error);
      if (failure === "accountChanged") {
        this.summary = null;
        this.#shownRange = null;
        this.failure = null;
        this.error = null;
        return;
      }
      if (failure !== "unreachable") {
        this.summary = null;
        this.#shownRange = null;
      }
      this.failure = failure;
      this.error = error;
    }
    this.loading = false;
  }
}
