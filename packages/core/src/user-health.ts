import type { ActivityWorkspace } from "./activity-summary";
import { toHealthDescription } from "./admin";
import { ApiError, errorFromBody, type SendoApi } from "./api/client";

/**
 * Dashboard の Issues のタブ（docs/decisions/dashboard-issues.md）が使う、利用者の健全性の指標の今の判定（sendo の
 * GET /api/v1/health。sendo の docs/decisions/user-health.md の 6・7）。
 *
 * sendo のその時の判定なので、ネットワークが要り、結果は手元の DB に置かない（dashboard-issues.md の 8）。同期と
 * 同じ API の窓口（api/client.ts）を通し、タイムアウト、中断、失敗の分け方を揃える。指標の API のない古い sendo
 * なら ApiError（not_found）、入力を断られたら ApiError（invalid、status 400）。
 *
 * 応答は外から来たデータとして、ここで形を確かめる。指標の名前、状態、単位、対象の名前は、知らない値も文字のまま
 * 受ける。説明の文は、System の画面の今の判定と同じに受ける（500 文字で切り、空や空白だけ、ほかの型は null）。
 * 時刻はミリ秒の数にする。知らない項目は無視する
 */

/** 読む範囲 */
export interface UserHealthQuery {
  /** 絞るワークスペース（1〜100 個）。省くと絞らない（All） */
  workspaceIds?: readonly string[] | undefined;
}

/** 指標の、ok でない対象（sendo の user-health.md の 6） */
export interface UserHealthTarget {
  /** 購読の指標ではフィード ID、ベルの指標ではベルの ID。知らない形の値もそのまま */
  target: string;
  /** critical・warning・unknown（知らない値もそのまま） */
  state: string;
  value: number | null;
  unit: string | null;
  /** sendo の説明の文。ない・空・形が違うときは null */
  description: string | null;
}

/** 指標ごとの今の判定。sendo が決め、reader は出すだけにする */
export interface UserHealthMetric {
  metric: string;
  /** ok・warning・critical・unknown（知らない値もそのまま） */
  state: string;
  value: number | null;
  unit: string | null;
  /** 判定した時刻。返さなければ null */
  judgedAt: number | null;
  description: string | null;
  /** ok でない対象（sendo が返した順。悪い順、値の大きい順、名前の順） */
  targets: UserHealthTarget[];
}

export interface UserHealth {
  /** 指標ごとの今の判定（sendo が返した順） */
  health: UserHealthMetric[];
  /**
   * 渡したワークスペースのうち、本人の有効なものに当たったもの（名前の順）。絞らなかったときは null。当たった
   * ものがなければ空
   */
  workspaces: ActivityWorkspace[] | null;
}

/** 1 回で渡せるワークスペースの数（sendo の user-health.md の 7） */
export const MAX_HEALTH_WORKSPACES = 100;

export async function readUserHealth(
  api: SendoApi,
  query: UserHealthQuery,
  signal?: AbortSignal,
): Promise<UserHealth> {
  const { data, error, response } = await api.client(signal).GET("/health", {
    params: {
      query: {
        ...(query.workspaceIds !== undefined && { workspaceIds: query.workspaceIds.join(",") }),
      },
    },
  });
  if (data === undefined) throw errorFromBody(response.status, error);
  return toUserHealth(data);
}

class ShapeError extends ApiError {
  constructor(what: string) {
    super("server", `sendo の利用者の健全性の指標の応答の形が違う（${what}）`);
  }
}

function toUserHealth(body: unknown): UserHealth {
  const value = record(body, "health");
  return {
    health: list(value.health, "health").map(toMetric),
    workspaces:
      value.workspaces === null ? null : list(value.workspaces, "workspaces").map(toWorkspace),
  };
}

function toMetric(item: unknown): UserHealthMetric {
  const value = record(item, "metric");
  return {
    metric: text(value.metric, "metric.metric"),
    state: text(value.state, "metric.state"),
    value: value.value === null ? null : count(value.value, "metric.value"),
    unit: value.unit === null ? null : text(value.unit, "metric.unit"),
    judgedAt: value.judgedAt === null ? null : time(value.judgedAt, "metric.judgedAt"),
    description: toHealthDescription(value.description),
    targets: list(value.targets, "metric.targets").map(toTarget),
  };
}

function toTarget(item: unknown): UserHealthTarget {
  const value = record(item, "target");
  return {
    target: text(value.target, "target.target"),
    state: text(value.state, "target.state"),
    value: value.value === null ? null : count(value.value, "target.value"),
    unit: value.unit === null ? null : text(value.unit, "target.unit"),
    description: toHealthDescription(value.description),
  };
}

function toWorkspace(item: unknown): ActivityWorkspace {
  const value = record(item, "workspace");
  const id = text(value.id, "workspace.id");
  if (id === "") throw new ShapeError("workspace.id");
  return { id, name: text(value.name, "workspace.name") };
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
