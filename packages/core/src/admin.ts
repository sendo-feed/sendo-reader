import { ApiError, createSendoApi, errorFromBody, type SendoApiOptions } from "./api/client";

/**
 * System の画面（docs/decisions/system.md）が使う、sendo の管理者だけが読める API
 * （sendo の docs/decisions/system-status.md の 6）。
 *
 * sendo のその時の値なので、ネットワークが要り、結果は手元の DB に置かない（docs/decisions/system.md の 2）。
 * 同期と同じ API の窓口（api/client.ts）を通し、タイムアウト、中断、失敗の分け方を揃える。管理者でなければ
 * ApiError（invalid、status 403、code admin_required）、管理者の API のない古い sendo なら ApiError（not_found）。
 *
 * 応答は外から来たデータとして、ここで形を確かめる。仕組みの名前と仕事の種類は sendo が足していくので、
 * 知っている値に限らず、文字のまま受ける（system.md の 2）。時刻はミリ秒の数にする。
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
  };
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

function toBacklog(item: unknown): AdminBacklog {
  const value = record(item, "backlog");
  return {
    name: text(value.name, "backlog.name"),
    pending: count(value.pending, "backlog.pending"),
    oldestPendingAt: nullableTime(value.oldestPendingAt, "backlog.oldestPendingAt"),
    lastProgressAt: nullableTime(value.lastProgressAt, "backlog.lastProgressAt"),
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

function time(value: unknown, what: string): number {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new ShapeError(what);
  return ms;
}

function nullableTime(value: unknown, what: string): number | null {
  return value === null ? null : time(value, what);
}
