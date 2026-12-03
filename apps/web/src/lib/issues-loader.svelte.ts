import type { UserHealth, UserHealthQuery } from "@sendo-reader/core";
import type { DashboardScope } from "./dashboard";
import { type ReadingFailure, readingFailure } from "./reading-summary.svelte";

/** 読める範囲の頼み（docs/decisions/dashboard-issues.md の 3・8）。key は、ユーザーと範囲から作る */
export interface IssuesRequest {
  key: string;
  userId: string;
  scope: Extract<DashboardScope, { kind: "all" } | { kind: "ids" }>;
}

/**
 * 読めなかったわけ（8）。unauthorized はログインし直す、unavailable は指標の API のない古い sendo（404）、
 * rejected は入力を断られた（400）、unreachable は届かない（オフライン、sendo の失敗、応答の形の誤り）
 */
export type IssuesFailure = ReadingFailure;

/**
 * Issues のタブの読み込み（dashboard-issues.md の 3・8）。手元に置かず、画面のメモリーにだけ持つ。読み方は
 * Reading（reading-summary.svelte.ts）と同じで、期間がないことと、404 のあとは読まないことが違う。
 *
 * - 範囲（か、ユーザー）が変わったら、前の表示を消して読み直す
 * - 購読の所属を変える操作が送られていない間（pending が true）は読まず、表示を消す。まだ分からない間（null）
 *   も読まない。送り終えたら読む
 * - 同じ範囲を読み直す（裏から前に戻った、つながった、Retry）ときは、前の表示を残す
 * - 前の読み込みの途中で次を始めたら、前の答えは使わない
 * - 届かずに失敗したら前の表示を残して失敗を添え、400・401 は表示を消して文に替える
 * - 404（指標の API のない古い sendo）は、表示を消し、この画面を出している間は読み直さない（画面はタブごと消す）
 * - ユーザーが替わったと分かった（account_changed）ら、表示を消して読み込み中のままにする（画面は、新しい
 *   ユーザーで作り直される）
 */
export class IssuesLoader {
  health = $state.raw<UserHealth | null>(null);
  /** 読み込み中か、送られていない操作を待っている */
  loading = $state(false);
  failure = $state<IssuesFailure | null>(null);
  /** 失敗そのもの（401 のときに、ログインし直す表示に渡す） */
  error = $state.raw<unknown>(null);
  /** 購読の所属を変える操作が、まだ送られていない */
  waitingForOps = $state(false);

  /**
   * 外したベル（dashboard-issues.md の 6）。行とカードの補足に出さない。外す操作を送り終えたあとに始めた読み直しの
   * 答えが届いたら、覚えを消す
   */
  hiddenBells = $state.raw<ReadonlySet<string>>(new Set());
  /** 外したベルのうち、書き込みを終え、外す操作を送り終えたとまだ確かめていないものの数（確かめるきっかけに使う） */
  unsentBells = $state(0);
  /**
   * この画面で足せた移転先の候補の URL（6）。新しい購読が同期で手元に届くまでの間も、Subscribed と出す
   */
  subscribedUrls = $state.raw<ReadonlySet<string>>(new Set());

  readonly #read: (userId: string, query: UserHealthQuery) => Promise<UserHealth>;
  #request: IssuesRequest | null = null;
  #pending: boolean | null = null;
  #generation = 0;
  /** 始めた読み込みの数（外したベルの覚えを、どの読み込みの答えで消すかに使う） */
  #started = 0;
  /**
   * 外したベルごとの、覚えを消せる読み込みの境。writing は書き込みの途中、unsent は外す操作を送り終えたと
   * 確かめていない、数は送り終えたと確かめたときに始めていた読み込みの数（これより後に始めた読み込みの答えで消す）
   */
  #hidden = new Map<string, "writing" | "unsent" | number>();

  constructor(read: (userId: string, query: UserHealthQuery) => Promise<UserHealth>) {
    this.#read = read;
  }

  /** 指標の API のない古い sendo だった（タブごと出さない） */
  get unavailable(): boolean {
    return this.failure === "unavailable";
  }

  /** 読む頼み。null は読まない（範囲が決まらない、0 件選択など。画面は文を出す） */
  setRequest(request: IssuesRequest | null): void {
    if ((request?.key ?? null) === (this.#request?.key ?? null)) return;
    this.#request = request;
    if (this.unavailable) return;
    this.#clear();
    void this.#load();
  }

  /** 購読の所属を変える操作が残っているか（null はまだ分からない） */
  setPending(pending: boolean | null): void {
    const was = this.#pending;
    this.#pending = pending;
    this.waitingForOps = pending === true && !this.unavailable;
    if (this.unavailable) return;
    if (pending === true) {
      // 表示している間にその操作が積まれたときも、出していた表示を消す
      if (was !== true) this.#clear();
      return;
    }
    if (pending === false && was !== false) void this.#load();
  }

  /** ベルを外す（書き込みを始める前に呼ぶ）。すぐ隠す */
  hideBell(id: string): void {
    this.#hidden.set(id, "writing");
    this.#publishHidden();
  }

  /**
   * ベルを外す書き込みが終わった。ok が false（書けなかった）なら、隠すのをやめる。書けたら、外す操作を送り終えた
   * かを確かめるのを待つ
   */
  bellWritten(id: string, ok: boolean): void {
    if (this.#hidden.get(id) !== "writing") return;
    if (ok) this.#hidden.set(id, "unsent");
    else this.#hidden.delete(id);
    this.#publishHidden();
  }

  /**
   * まだ送り終えていないベルを外す操作（core の listPendingBellRemovals）。ここにない外したベルは送り終えたので、
   * 今より後に始める読み込みの答えで覚えを消すことにして、読み直す
   */
  bellRemovalsPending(pending: ReadonlySet<string>): void {
    let sent = false;
    for (const [id, state] of this.#hidden) {
      if (state === "unsent" && !pending.has(id)) {
        this.#hidden.set(id, this.#started);
        sent = true;
      }
    }
    if (!sent) return;
    this.#publishHidden();
    void this.#load();
  }

  /** 移転先の候補を、この画面で購読した。読み直す */
  candidateSubscribed(url: string): void {
    this.subscribedUrls = new Set([...this.subscribedUrls, url]);
    void this.#load();
  }

  #publishHidden(): void {
    this.hiddenBells = new Set(this.#hidden.keys());
    this.unsentBells = [...this.#hidden.values()].filter((state) => state === "unsent").length;
  }

  /** 同じ範囲を読み直す（前の表示は残す） */
  refresh(): void {
    void this.#load();
  }

  /** 届かずに失敗していたら、読み直す（ブラウザーの online） */
  refreshIfUnreachable(): void {
    if (this.failure === "unreachable") void this.#load();
  }

  /** 手元のデータを消した知らせ（onCleared）。出している指標を捨て、読みかけの答えも使わない */
  discard(): void {
    this.#hidden.clear();
    this.#publishHidden();
    this.subscribedUrls = new Set();
    if (this.unavailable) return;
    this.#clear();
  }

  #clear(): void {
    this.#generation += 1;
    this.health = null;
    this.failure = null;
    this.error = null;
    this.loading = this.#request !== null;
  }

  async #load(): Promise<void> {
    const request = this.#request;
    if (request === null || this.#pending !== false || this.unavailable) return;
    const generation = ++this.#generation;
    const started = ++this.#started;
    this.loading = true;
    try {
      const health = await this.#read(
        request.userId,
        request.scope.kind === "ids" ? { workspaceIds: [...request.scope.ids] } : {},
      );
      if (generation !== this.#generation) return;
      this.#revealBells(started);
      this.health = health;
      this.failure = null;
      this.error = null;
    } catch (error) {
      if (generation !== this.#generation) return;
      const failure = readingFailure(error);
      if (failure === "accountChanged") {
        this.health = null;
        this.failure = null;
        this.error = null;
        return;
      }
      if (failure !== "unreachable") this.health = null;
      if (failure === "unavailable") this.waitingForOps = false;
      this.failure = failure;
      this.error = error;
    }
    this.loading = false;
  }

  /** started 番目の読み込みの答えが届いた。外す操作を送り終えたあとに始めた読み込みなら、そのベルの覚えを消す */
  #revealBells(started: number): void {
    let changed = false;
    for (const [id, state] of this.#hidden) {
      if (typeof state === "number" && started > state) {
        this.#hidden.delete(id);
        changed = true;
      }
    }
    if (changed) this.#publishHidden();
  }
}
