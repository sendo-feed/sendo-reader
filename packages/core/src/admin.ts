import { ApiError, createSendoApi, errorFromBody, type SendoApiOptions } from "./api/client";

/**
 * System の画面（docs/decisions/system.md）が使う、sendo の管理者だけが読める API
 * （sendo の docs/decisions/system-status.md の 6）。
 *
 * sendo のその時の値なので、ネットワークが要り、結果は手元の DB に置かない（docs/decisions/system.md の 2）。
 * 同期と同じ API の窓口（api/client.ts）を通し、タイムアウト、中断、失敗の分け方を揃える。管理者でなければ
 * ApiError（invalid、status 403、code admin_required）、管理者の API のない古い sendo なら ApiError（not_found）。
 *
 * 応答は外から来たデータとして、ここで形を確かめる。仕組みの名前、仕事の種類、積み残しの遅れの状態は sendo が
 * 足していくので、知っている値に限らず、文字のまま受ける（system.md の 2）。時刻はミリ秒の数にする。
 * 前の版の sendo が返さない積み残しの値は null にする（遅れを測る起点だけは、いちばん古い待ちの時刻で代える）。
 *
 * 窓口は createAdminApi。管理者かどうかは、account の窓口の isAdmin（GET /me）で聞く。
 */

/** 裏の仕組みの積み残し（sendo の system-status.md の 2） */
export interface AdminBacklog {
  /** 仕組みの名前（英語の固定の名前。知らない名前もそのまま） */
  name: string;
  pending: number;
  /** いちばん古い待ちの時刻。待ちがないか、分からなければ null */
  oldestPendingAt: number | null;
  /** 最後に進んだ時刻。まだ進んでいなければ null */
  lastProgressAt: number | null;
  /** 1 回の区切りで拾える上限。1 回の上限のない仕組みと、返さない前の版の sendo では null */
  perRunCount: number | null;
  /** 遅れとみなす長さ（分）。返さない前の版の sendo では null */
  delayAfterMinutes: number | null;
  /**
   * 遅れを測る起点の時刻（待ちがないか、分からなければ null）。返さない前の版の sendo では、いちばん古い待ちの
   * 時刻で代える（system.md の 3）
   */
  waitedSince: number | null;
  /**
   * sendo が決めた遅れの状態（idle・on_schedule・delay_expected・delayed。知らない値もそのまま）。返さない
   * 前の版の sendo では null
   */
  state: string | null;
}

/** ジョブの表の種類ごとの数（sendo の system-status.md の 3） */
export interface AdminJobQueueType {
  /** 仕事の種類（中身の読めない行は invalid） */
  type: string;
  /** 取り出したことのない行のうち、時期の来たもの */
  unclaimedDue: number;
  oldestUnclaimedDueAt: number | null;
  /** 取り出したことのない行のうち、時期の来ていないもの（時刻を指定して積んだ仕事） */
  unclaimedScheduled: number;
  /** 一度取り出した行のうち、時期の来ていないもの（借りの途中か、やり直しを待つもの） */
  claimedPending: number;
  /** 一度取り出した行のうち、時期の来たもの（借りの期限が切れたか、やり直しの時期が来たもの） */
  claimedDue: number;
}

/** 今動いている仕事 */
export interface AdminRunningJob {
  type: string;
  /** 何回目か（取り出した回数） */
  attempt: number;
  startedAt: number;
}

export interface AdminStorage {
  /** 保存容量の見積もりの使用量 */
  usedBytes: number;
  limitBytes: number;
  /** DB ファイルの大きさ（空きのページを含み、WAL は含まない） */
  databaseBytes: number;
}

export interface AdminMemory {
  rssBytes: number;
  heapUsedBytes: number;
}

/** 健全性の指標の、ok でない対象（sendo の system-status.md の 6） */
export interface AdminCurrentHealthTarget {
  /** 対象の名前（積み残しの仕組み、仕事の種類、外のサービス）。知らない値もそのまま */
  target: string;
  /** critical・warning・unknown（知らない値もそのまま） */
  state: string;
  value: number | null;
  unit: string | null;
  /** sendo の説明の文（system-status.md の 6、14）。ない・空・形が違う・返さない前の版の sendo では null */
  description: string | null;
}

/**
 * 健全性の指標ごとの今の判定（sendo の system-status.md の 6）。sendo が決め、reader は出すだけにする
 * （docs/decisions/system.md の 8）。指標の名前、状態、単位、対象は sendo が足していくので、知らない値も文字のまま
 * 受ける
 */
export interface AdminCurrentHealth {
  metric: string;
  /** ok・warning・critical・unknown（知らない値もそのまま） */
  state: string;
  value: number | null;
  unit: string | null;
  /** 判定した時刻。sendo がまだ判定していなければ null */
  judgedAt: number | null;
  /**
   * sendo の説明の文（system-status.md の 6、14）。対象を分ける指標では使わない（system.md の 8）。ない・空・
   * 形が違う・返さない前の版の sendo では null
   */
  description: string | null;
  /** ok でない対象（sendo が返した順。悪い順、値の大きい順、名前の順） */
  targets: AdminCurrentHealthTarget[];
}

/** 今の状態（GET /admin/status） */
export interface AdminStatus {
  /** 重い集計を数え始めた時刻（sendo は 15 秒使い回す） */
  collectedAt: number;
  backlogs: AdminBacklog[];
  jobQueue: AdminJobQueueType[];
  running: AdminRunningJob[];
  storage: AdminStorage;
  memory: AdminMemory;
  /** 最後に取った標本の時刻。まだなければ null */
  lastSampleAt: number | null;
  /** 健全性の指標ごとの今の判定（sendo の順）。返さない前の版の sendo では null */
  health: AdminCurrentHealth[] | null;
}

/** 標本（sendo の system-status.md の 3）。10 分の区切りの定期実行が取る */
export interface AdminSample {
  /** 取った時刻（予定された 10 分の区切りの時刻） */
  takenAt: number;
  backlogs: AdminBacklog[];
  /** 行のない種類は載らない（その種類は 0） */
  jobQueue: AdminJobQueueType[];
  storage: AdminStorage;
  memory: AdminMemory;
}

/** 標本の期間（[since, until)。ミリ秒の数） */
export interface AdminRange {
  since: number;
  until: number;
}

/** 標本の一覧（GET /admin/samples） */
export interface AdminSamples extends AdminRange {
  /** sendo が使った間隔（分）。区切りが 1,000 を超える期間では、10 分より広げて間引く */
  stepMinutes: number;
  /** 古い順 */
  samples: AdminSample[];
}

/** 仕事の 1 回の実行の結果（sendo の system-status.md の 1） */
export type AdminJobRunResult = "succeeded" | "retrying" | "gave_up";

/** 仕事の実行の記録（1 回ごとに 1 行。対象と失敗のメッセージは持たない） */
export interface AdminJobRun {
  id: string;
  /** ジョブの表の行の ID（積んだときの乱数）。同じ仕事のすべての回で同じ */
  jobId: string;
  type: string;
  /** 何回目か（取り出した回数） */
  attempt: number;
  result: AdminJobRunResult;
  /** 失敗の種類（例外の code か名前。分からなければ unknown）。成功なら null */
  errorKind: string | null;
  startedAt: number;
  finishedAt: number;
}

export interface AdminJobRunQuery {
  type?: string | undefined;
  result?: AdminJobRunResult | undefined;
  jobId?: string | undefined;
  /** この時刻以後に終えたもの */
  since?: number | undefined;
  /** この時刻より前に終えたもの */
  until?: number | undefined;
  cursor?: string | undefined;
  /** 1〜200 */
  limit?: number | undefined;
}

export interface AdminJobRunPage {
  /** 新しい順（終えた時刻の降順、同じ時刻は記録の ID の降順） */
  runs: AdminJobRun[];
  nextCursor: string | null;
}

/** 種類ごとの、期間の合計（docs/decisions/system.md の 5） */
export interface AdminJobRunTotals {
  type: string;
  succeeded: number;
  retrying: number;
  gaveUp: number;
  totalDurationMs: number;
  maxDurationMs: number;
}

/**
 * 健全性の指標の記録（sendo の system-status.md の 8〜10）。悪い状態 1 回ごとに 1 行。指標の名前、対象、単位、
 * 状態は sendo が足していくので、知らない値も文字のまま受ける（docs/decisions/system.md の 7）
 */
export interface AdminHealthEvent {
  id: string;
  /** 指標の名前（backlog-delay など） */
  metric: string;
  /** 指標の中の対象（積み残しなら仕組みの名前）。分けない指標は空文字 */
  target: string;
  /** この 1 回でいちばん悪かった状態（warning・critical。知らない値もそのまま） */
  state: string;
  /** 最後に当てた悪い標本の状態（warning・critical。知らない値もそのまま） */
  lastState: string;
  startedAt: number;
  lastBadAt: number;
  /** 終えた時刻。続いている間は null */
  endedAt: number | null;
  /** いちばん悪かった値。求められなければ null */
  worstValue: number | null;
  /** 値の単位（minutes など）。値がなければ null */
  unit: string | null;
  /** sendo の説明の文（system-status.md の 10、14）。ない・空・形が違う・返さない前の版の sendo では null */
  description: string | null;
}

/** 直近の記録として 1 回で頼む数（docs/decisions/system.md の 7） */
export const RECENT_HEALTH_EVENTS = 20;

export type AdminApi = ReturnType<typeof createAdminApi>;

export function createAdminApi(options: SendoApiOptions) {
  const api = createSendoApi(options);

  return {
    /** 今の状態 */
    async status(signal?: AbortSignal): Promise<AdminStatus> {
      const { data, error, response } = await api.client(signal).GET("/admin/status");
      if (data === undefined) throw errorFromBody(response.status, error);
      return toAdminStatus(data);
    },

    /** 期間 [since, until) の標本（古い順。長い期間は sendo が間引く） */
    async samples(range: AdminRange, signal?: AbortSignal): Promise<AdminSamples> {
      const { data, error, response } = await api.client(signal).GET("/admin/samples", {
        params: {
          query: {
            since: new Date(range.since).toISOString(),
            until: new Date(range.until).toISOString(),
          },
        },
      });
      if (data === undefined) throw errorFromBody(response.status, error);
      return toAdminSamples(data);
    },

    /** 実行の記録を 1 ページ（新しい順） */
    async jobRuns(query: AdminJobRunQuery, signal?: AbortSignal): Promise<AdminJobRunPage> {
      const { data, error, response } = await api.client(signal).GET("/admin/job-runs", {
        params: {
          query: {
            ...(query.type !== undefined && { type: query.type }),
            ...(query.result !== undefined && { result: query.result }),
            ...(query.jobId !== undefined && { jobId: query.jobId }),
            ...(query.since !== undefined && { since: new Date(query.since).toISOString() }),
            ...(query.until !== undefined && { until: new Date(query.until).toISOString() }),
            ...(query.cursor !== undefined && { cursor: query.cursor }),
            ...(query.limit !== undefined && { limit: query.limit }),
          },
        },
      });
      if (data === undefined) throw errorFromBody(response.status, error);
      return toJobRunPage(data);
    },

    /**
     * 健全性の指標の直近の記録（新しい順に 20 件。続きは読まない）。記録の API のない古い sendo では
     * ApiError（not_found）
     */
    async recentHealthEvents(signal?: AbortSignal): Promise<AdminHealthEvent[]> {
      const { data, error, response } = await api.client(signal).GET("/admin/health-events", {
        params: { query: { limit: RECENT_HEALTH_EVENTS } },
      });
      if (data === undefined) throw errorFromBody(response.status, error);
      return toHealthEvents(data);
    },

    /**
     * 期間 [since, until) に終えた実行の、種類ごとの合計。合計しか使わないので、区切りは 1 日で頼み、
     * 区切りをまたいで足す（両端の区切りは、sendo が範囲の中の記録だけを数える）
     */
    async jobRunTotals(range: AdminRange, signal?: AbortSignal): Promise<AdminJobRunTotals[]> {
      const { data, error, response } = await api.client(signal).GET("/admin/job-runs/summary", {
        params: {
          query: {
            since: new Date(range.since).toISOString(),
            until: new Date(range.until).toISOString(),
            bucket: "1d",
          },
        },
      });
      if (data === undefined) throw errorFromBody(response.status, error);
      return toJobRunTotals(data);
    },
  };
}

/** 新しい順（終えた時刻の降順、同じ時刻は記録の ID の降順。sendo のページのキーと同じ向き）に比べる */
export function compareJobRuns(a: AdminJobRun, b: AdminJobRun): number {
  if (a.finishedAt !== b.finishedAt) return b.finishedAt - a.finishedAt;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** 失敗した実行の結果（system.md の 5） */
const FAILED_RESULTS = ["retrying", "gave_up"] as const satisfies readonly AdminJobRunResult[];

/** 失敗した実行の、結果ごとの一覧の手元の状態 */
interface FailedStream {
  result: AdminJobRunResult;
  /** まだ出していない行（新しい順） */
  buffer: AdminJobRun[];
  /** 取った最後のページの最後の行 */
  last: AdminJobRun | null;
  /** 続きの位置。null は続きがない。undefined はまだ取っていない */
  cursor: string | null | undefined;
}

/**
 * 失敗した実行（retrying と gave_up）を、1 つの新しい順の一覧にして、少しずつ出す（system.md の 5）。
 *
 * sendo は結果で 1 つずつしか絞れないので、2 つの一覧を別々にページで取って混ぜる。一度に出すのは、続きの
 * ある一覧のうち、取った最後の行がいちばん新しいものの、その行まで。それより古い行を出すと、その一覧の
 * 次のページに、出した行より新しい行がありうるため。残りは手元に持ち、more で、その区切りを決めた一覧の
 * 続きだけを取って、同じ決まりで出す。取るたびに区切りが古いほうへ進む。
 *
 * 取れなかったら投げ、手元の状態（続きの位置と、持っている行）は変えない（やり直せば同じところから）。
 */
export class FailedJobRuns {
  readonly #fetch: (
    result: AdminJobRunResult,
    cursor: string | undefined,
    signal?: AbortSignal,
  ) => Promise<AdminJobRunPage>;
  readonly #streams: FailedStream[] = FAILED_RESULTS.map((result) => ({
    result,
    buffer: [],
    last: null,
    cursor: undefined,
  }));

  constructor(
    fetch: (
      result: AdminJobRunResult,
      cursor: string | undefined,
      signal?: AbortSignal,
    ) => Promise<AdminJobRunPage>,
  ) {
    this.#fetch = fetch;
  }

  /** 最初のページ。2 つの一覧を取り、片方でも取れなければ投げる（取れたほうだけを出さない） */
  async first(signal?: AbortSignal): Promise<AdminJobRun[]> {
    const pages = await Promise.all(
      this.#streams.map((stream) => this.#fetch(stream.result, undefined, signal)),
    );
    pages.forEach((page, index) => {
      const stream = this.#streams[index];
      if (stream !== undefined) this.#take(stream, page);
    });
    return this.#release();
  }

  /** 続き。区切りを決めた一覧の続きだけを取る。続きがなければ空 */
  async more(signal?: AbortSignal): Promise<AdminJobRun[]> {
    const stream = this.#cutoffStream();
    if (stream === null) return this.#release();
    const page = await this.#fetch(stream.result, stream.cursor ?? undefined, signal);
    this.#take(stream, page);
    return this.#release();
  }

  /** まだ出していない行か、続きがあるか */
  get hasMore(): boolean {
    return this.#streams.some((stream) => stream.buffer.length > 0 || stream.cursor !== null);
  }

  #take(stream: FailedStream, page: AdminJobRunPage): void {
    stream.buffer.push(...page.runs);
    stream.last = page.runs.at(-1) ?? stream.last;
    stream.cursor = page.nextCursor;
  }

  /** 続きのある一覧のうち、取った最後の行がいちばん新しいもの。まだ行を取っていない一覧を先にする */
  #cutoffStream(): FailedStream | null {
    let cutoff: FailedStream | null = null;
    for (const stream of this.#streams) {
      if (typeof stream.cursor !== "string") continue;
      if (stream.last === null) return stream;
      if (cutoff?.last == null || compareJobRuns(stream.last, cutoff.last) < 0) cutoff = stream;
    }
    return cutoff;
  }

  /** 区切りまでの行を、新しい順に出す。続きのある一覧がなければ、残りをすべて出す */
  #release(): AdminJobRun[] {
    const cutoff = this.#cutoffStream();
    if (cutoff !== null && cutoff.last === null) return [];
    const released: AdminJobRun[] = [];
    for (const stream of this.#streams) {
      const keep: AdminJobRun[] = [];
      for (const run of stream.buffer) {
        if (cutoff?.last == null || compareJobRuns(run, cutoff.last) <= 0) released.push(run);
        else keep.push(run);
      }
      stream.buffer = keep;
    }
    return released.sort(compareJobRuns);
  }
}

/** 同じ仕事の 1 つの回（system.md の 5）。runs が空なら、記録のない回（途中で落ちた、記録を書けなかった、消えた） */
export interface AdminJobAttempt {
  attempt: number;
  /** 同じ回の記録（sendo は同じ回を 1 行しか入れないので、ふつうは 1 つ。重なっていても並べて出す） */
  runs: AdminJobRun[];
}

/** 記録のない回を埋める、回の上限（sendo の回はふつう 4 まで。壊れた応答で画面が固まらないように） */
const MAX_FILLED_ATTEMPTS = 100;

/**
 * 同じ仕事の記録を、1 回目から、いちばん大きい回まで、回の順に並べる。記録のない回も入れる。いちばん大きい
 * 回が上限を超えるときは、記録のある回だけを並べる
 */
export function jobAttempts(runs: readonly AdminJobRun[]): AdminJobAttempt[] {
  const max = runs.reduce((value, run) => Math.max(value, run.attempt), 0);
  const numbers =
    max <= MAX_FILLED_ATTEMPTS
      ? Array.from({ length: max }, (_, index) => index + 1)
      : [...new Set(runs.map((run) => run.attempt))].sort((a, b) => a - b);
  const attempts: AdminJobAttempt[] = [];
  for (const attempt of numbers) {
    attempts.push({
      attempt,
      runs: runs
        .filter((run) => run.attempt === attempt)
        .sort((a, b) => a.finishedAt - b.finishedAt),
    });
  }
  return attempts;
}

/** 管理者でない（403 admin_required）か */
export function isAdminRequired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && error.code === "admin_required";
}

/** 管理者の API がない（古い sendo の 404）か */
export function isAdminUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.kind === "not_found";
}

class ShapeError extends ApiError {
  constructor(what: string) {
    super("server", `sendo の管理者の API の応答の形が違う（${what}）`);
  }
}

function toAdminStatus(body: unknown): AdminStatus {
  const value = record(body, "status");
  return {
    collectedAt: time(value.collectedAt, "collectedAt"),
    backlogs: list(value.backlogs, "backlogs").map(toBacklog),
    jobQueue: list(value.jobQueue, "jobQueue").map(toJobQueueType),
    running: list(value.running, "running").map(toRunningJob),
    storage: toStorage(value.storage),
    memory: toMemory(value.memory),
    lastSampleAt: nullableTime(value.lastSampleAt, "lastSampleAt"),
    // 今の判定を返さない前の版の sendo では null（docs/decisions/system.md の 8）
    health: value.health === undefined ? null : list(value.health, "health").map(toCurrentHealth),
  };
}

function toCurrentHealth(item: unknown): AdminCurrentHealth {
  const value = record(item, "health");
  return {
    metric: text(value.metric, "health.metric"),
    state: text(value.state, "health.state"),
    value: value.value === null ? null : count(value.value, "health.value"),
    unit: value.unit === null ? null : text(value.unit, "health.unit"),
    judgedAt: nullableTime(value.judgedAt, "health.judgedAt"),
    description: toHealthDescription(value.description),
    targets: list(value.targets, "health.targets").map(toCurrentHealthTarget),
  };
}

function toCurrentHealthTarget(item: unknown): AdminCurrentHealthTarget {
  const value = record(item, "health.target");
  return {
    target: text(value.target, "health.target.target"),
    state: text(value.state, "health.target.state"),
    value: value.value === null ? null : count(value.value, "health.target.value"),
    unit: value.unit === null ? null : text(value.unit, "health.target.unit"),
    description: toHealthDescription(value.description),
  };
}

function toAdminSamples(body: unknown): AdminSamples {
  const value = record(body, "samples");
  const stepMinutes = count(value.stepMinutes, "stepMinutes");
  if (stepMinutes === 0) throw new ShapeError("stepMinutes");
  return {
    since: time(value.since, "since"),
    until: time(value.until, "until"),
    stepMinutes,
    samples: list(value.samples, "samples").map(toSample),
  };
}

function toSample(item: unknown): AdminSample {
  const value = record(item, "sample");
  return {
    takenAt: time(value.takenAt, "sample.takenAt"),
    backlogs: list(value.backlogs, "sample.backlogs").map(toBacklog),
    jobQueue: list(value.jobQueue, "sample.jobQueue").map(toJobQueueType),
    storage: toStorage(value.storage),
    memory: toMemory(value.memory),
  };
}

const RESULTS = new Set<string>(["succeeded", "retrying", "gave_up"]);

function toJobRunPage(body: unknown): AdminJobRunPage {
  const value = record(body, "jobRuns");
  const cursor = value.nextCursor;
  if (cursor !== null && (typeof cursor !== "string" || cursor === "")) {
    throw new ShapeError("nextCursor");
  }
  return { runs: list(value.runs, "runs").map(toJobRun), nextCursor: cursor };
}

function toJobRun(item: unknown): AdminJobRun {
  const value = record(item, "run");
  const attempt = count(value.attempt, "run.attempt");
  if (attempt === 0) throw new ShapeError("run.attempt");
  // 結果は画面が意味で分ける値なので、知っている 3 つだけを受ける（system.md の 2）
  if (typeof value.result !== "string" || !RESULTS.has(value.result)) {
    throw new ShapeError("run.result");
  }
  const id = text(value.id, "run.id");
  const jobId = text(value.jobId, "run.jobId");
  if (id === "" || jobId === "") throw new ShapeError("run.id");
  return {
    id,
    jobId,
    type: text(value.type, "run.type"),
    attempt,
    result: value.result as AdminJobRunResult,
    errorKind: value.errorKind === null ? null : text(value.errorKind, "run.errorKind"),
    startedAt: time(value.startedAt, "run.startedAt"),
    finishedAt: time(value.finishedAt, "run.finishedAt"),
  };
}

function toJobRunTotals(body: unknown): AdminJobRunTotals[] {
  const value = record(body, "summary");
  const totals = new Map<string, AdminJobRunTotals>();
  for (const item of list(value.buckets, "buckets")) {
    const bucket = record(item, "bucket");
    time(bucket.start, "bucket.start");
    const type = text(bucket.type, "bucket.type");
    const row = totals.get(type) ?? {
      type,
      succeeded: 0,
      retrying: 0,
      gaveUp: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
    row.succeeded += count(bucket.succeeded, "bucket.succeeded");
    row.retrying += count(bucket.retrying, "bucket.retrying");
    row.gaveUp += count(bucket.gaveUp, "bucket.gaveUp");
    row.totalDurationMs += count(bucket.totalDurationMs, "bucket.totalDurationMs");
    row.maxDurationMs = Math.max(
      row.maxDurationMs,
      count(bucket.maxDurationMs, "bucket.maxDurationMs"),
    );
    totals.set(type, row);
  }
  return [...totals.values()];
}

function toBacklog(item: unknown): AdminBacklog {
  const value = record(item, "backlog");
  const oldestPendingAt = nullableTime(value.oldestPendingAt, "backlog.oldestPendingAt");
  return {
    name: text(value.name, "backlog.name"),
    pending: count(value.pending, "backlog.pending"),
    oldestPendingAt,
    lastProgressAt: nullableTime(value.lastProgressAt, "backlog.lastProgressAt"),
    // 前の版の sendo は、次の 4 つを返さない（system.md の 3）
    perRunCount: optionalCount(value.perRunCount, "backlog.perRunCount"),
    delayAfterMinutes: optionalCount(value.delayAfterMinutes, "backlog.delayAfterMinutes"),
    waitedSince:
      value.waitedSince === undefined
        ? oldestPendingAt
        : nullableTime(value.waitedSince, "backlog.waitedSince"),
    state:
      value.state === undefined || value.state === null ? null : text(value.state, "backlog.state"),
  };
}

function toHealthEvents(body: unknown): AdminHealthEvent[] {
  const value = record(body, "healthEvents");
  const cursor = value.nextCursor;
  if (cursor !== null && (typeof cursor !== "string" || cursor === "")) {
    throw new ShapeError("healthEvents.nextCursor");
  }
  return list(value.events, "healthEvents.events").map(toHealthEvent);
}

function toHealthEvent(item: unknown): AdminHealthEvent {
  const value = record(item, "healthEvent");
  const id = text(value.id, "healthEvent.id");
  if (id === "") throw new ShapeError("healthEvent.id");
  return {
    id,
    metric: text(value.metric, "healthEvent.metric"),
    target: text(value.target, "healthEvent.target"),
    state: text(value.state, "healthEvent.state"),
    lastState: text(value.lastState, "healthEvent.lastState"),
    startedAt: time(value.startedAt, "healthEvent.startedAt"),
    lastBadAt: time(value.lastBadAt, "healthEvent.lastBadAt"),
    endedAt: nullableTime(value.endedAt, "healthEvent.endedAt"),
    worstValue:
      value.worstValue === null ? null : count(value.worstValue, "healthEvent.worstValue"),
    unit: value.unit === null ? null : text(value.unit, "healthEvent.unit"),
    description: toHealthDescription(value.description),
  };
}

function toJobQueueType(item: unknown): AdminJobQueueType {
  const value = record(item, "jobQueue");
  return {
    type: text(value.type, "jobQueue.type"),
    unclaimedDue: count(value.unclaimedDue, "jobQueue.unclaimedDue"),
    oldestUnclaimedDueAt: nullableTime(value.oldestUnclaimedDueAt, "jobQueue.oldestUnclaimedDueAt"),
    unclaimedScheduled: count(value.unclaimedScheduled, "jobQueue.unclaimedScheduled"),
    claimedPending: count(value.claimedPending, "jobQueue.claimedPending"),
    claimedDue: count(value.claimedDue, "jobQueue.claimedDue"),
  };
}

function toRunningJob(item: unknown): AdminRunningJob {
  const value = record(item, "running");
  const attempt = count(value.attempt, "running.attempt");
  if (attempt === 0) throw new ShapeError("running.attempt");
  return {
    type: text(value.type, "running.type"),
    attempt,
    startedAt: time(value.startedAt, "running.startedAt"),
  };
}

function toStorage(item: unknown): AdminStorage {
  const value = record(item, "storage");
  return {
    usedBytes: count(value.usedBytes, "storage.usedBytes"),
    limitBytes: count(value.limitBytes, "storage.limitBytes"),
    databaseBytes: count(value.databaseBytes, "storage.databaseBytes"),
  };
}

function toMemory(item: unknown): AdminMemory {
  const value = record(item, "memory");
  return {
    rssBytes: count(value.rssBytes, "memory.rssBytes"),
    heapUsedBytes: count(value.heapUsedBytes, "memory.heapUsedBytes"),
  };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ShapeError(what);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new ShapeError(what);
  return value;
}

/** 名前や種類。知らない値も、空の文字も受ける（画面は意味で分けず、出すだけ。system.md の 2） */
function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new ShapeError(what);
  return value;
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ShapeError(what);
  }
  return value;
}

/** 説明の文の上限（code point の数。docs/decisions/system.md の 8） */
export const DESCRIPTION_MAX_CODE_POINTS = 500;

/**
 * sendo の説明の文（docs/decisions/system.md の 7、8）。文字列は 500 code point で切る（文字の途中で切らない。
 * 切った印は付けない）。空・空白だけの文字列、ほかの型、項目のない応答（前の版の sendo）は、応答を失敗に
 * せずに null にする
 */
export function toHealthDescription(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let result = "";
  let points = 0;
  for (const char of value) {
    if (points === DESCRIPTION_MAX_CODE_POINTS) break;
    result += char;
    points += 1;
  }
  // 切ったあとに空白だけになる文も、中身のない行を足さないよう null にする
  return result.trim() === "" ? null : result;
}

/** ないか null なら null。前の版の sendo が返さない数に使う */
function optionalCount(value: unknown, what: string): number | null {
  return value === undefined || value === null ? null : count(value, what);
}

function time(value: unknown, what: string): number {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new ShapeError(what);
  return ms;
}

function nullableTime(value: unknown, what: string): number | null {
  return value === null ? null : time(value, what);
}
