import type { AdminCurrentHealth, AdminCurrentHealthTarget } from "@sendo-reader/core";
import { truncate } from "../format";
import { metricLabel } from "./health-events";

/**
 * System の画面の Health（docs/decisions/system.md の 8）の書き方。sendo が決めた指標ごとの今の判定を、数えて
 * 書くだけにし、判定し直さない。指標の名前、状態、対象は sendo から来た文字なので、知らない値はそのままの文字で
 * 出す（64 文字で切る）
 */

/** 知っている状態の言葉と色のクラス。Recent issues の State と同じ言葉と色にする */
const STATES: Record<string, { label: string; tone: string }> = {
  critical: { label: "Critical", tone: "danger" },
  warning: { label: "Warning", tone: "warning" },
  ok: { label: "OK", tone: "success" },
  unknown: { label: "Unknown", tone: "muted" },
};

/** 状態のバッジ。知らない値は、そのままの文字で色を付けない */
export function healthStateBadge(state: string): { label: string; tone: string } {
  // Object.prototype の名前（constructor など）を引かないよう、自分の項目だけを見る
  return Object.hasOwn(STATES, state)
    ? (STATES[state] as { label: string; tone: string })
    : { label: truncate(state, 64), tone: "plain" };
}

/**
 * 全体の結論の 1 行。数は、危険、注意、unknown、知らない状態（other）の順に、0 でないものだけを「 · 」で並べる。
 * すべて ok なら All clear、悪いものも知らない状態もなく、ok と unknown があれば No issues に unknown の数を添え、
 * すべて unknown なら数だけにする。色は、危険があれば赤、危険がなく注意があれば黄、All clear は緑で、ほかは付けない。
 * 指標が 1 つもなければ区画ごと出さない（決定の 8）ので、空の一覧では呼ばない
 */
export function healthConclusion(health: readonly AdminCurrentHealth[]): {
  text: string;
  tone: "danger" | "warning" | "success" | "plain";
} {
  let critical = 0;
  let warning = 0;
  let unknown = 0;
  let other = 0;
  let ok = 0;
  for (const item of health) {
    if (item.state === "critical") critical++;
    else if (item.state === "warning") warning++;
    else if (item.state === "unknown") unknown++;
    else if (item.state === "ok") ok++;
    else other++;
  }
  const counts = [
    critical > 0 ? `${critical} critical` : null,
    warning > 0 ? `${warning} ${warning === 1 ? "warning" : "warnings"}` : null,
    unknown > 0 ? `${unknown} unknown` : null,
    other > 0 ? `${other} other` : null,
  ].filter((part): part is string => part !== null);
  const tone = critical > 0 ? "danger" : warning > 0 ? "warning" : "plain";
  if (critical > 0 || warning > 0 || other > 0) return { text: counts.join(" · "), tone };
  if (unknown === 0) return { text: "All clear", tone: "success" };
  if (ok === 0) return { text: counts.join(" · "), tone };
  return { text: ["No issues", ...counts].join(" · "), tone };
}

/** 名前を並べる対象の数。残りは「+2」のように数で出す */
const NAMED_TARGETS = 3;

/**
 * 対象の一覧の書き方。unknown 以外の対象（critical、warning、知らない状態）の名前を、sendo が返した順に 3 つまで
 * 「, 」で並べ、残りは「+2」にする。unknown の対象は、名前を出さずに数を「 · 」で添える。一覧が空なら null
 */
export function healthTargets(targets: readonly AdminCurrentHealthTarget[]): string | null {
  const named = targets.filter((target) => target.state !== "unknown");
  const unknown = targets.length - named.length;
  const parts: string[] = [];
  if (named.length > 0) {
    const names = named
      .slice(0, NAMED_TARGETS)
      .map((target) => truncate(target.target, 64))
      .join(", ");
    const rest = named.length - NAMED_TARGETS;
    parts.push(rest > 0 ? `${names} +${rest}` : names);
  }
  if (unknown > 0) parts.push(`${unknown} unknown`);
  return parts.length === 0 ? null : parts.join(" · ");
}

/**
 * 押したときの移り先（要素の id）。区画のない指標（article-intake、feed-fetch-failure、external-service）と、
 * 知らない指標は押せない
 */
const DESTINATIONS: Record<string, string> = {
  "backlog-delay": "system-backlogs",
  "job-queue-delay": "system-queue",
  "storage-usage": "system-resources",
  memory: "system-resources",
  "job-gave-up": "system-job-runs",
  "job-lease-expired": "system-failed-runs",
  "sampling-stall": "system-collected",
};

export function healthDestination(metric: string): string | null {
  return Object.hasOwn(DESTINATIONS, metric) ? (DESTINATIONS[metric] as string) : null;
}

/** 判定した時刻を出すか。集めた時刻と違うとき（最後の標本や見張りの判定）だけ出す */
export function showJudgedAt(judgedAt: number | null, collectedAt: number): judgedAt is number {
  return judgedAt !== null && judgedAt !== collectedAt;
}

/** sendo の説明の文の一覧の 1 行（決定の 8） */
export interface HealthDescription {
  /** 呼び名と対象を「 · 」でつないだもの。対象を分けない指標は呼び名だけ */
  heading: string;
  text: string;
}

/**
 * sendo の説明の文の一覧。説明の文のある指標を sendo が返した順に並べる。対象の一覧が空でない指標は、説明の文の
 * ある対象ごとに、sendo が返した対象の順に 1 行にし、指標の説明の文は使わない（先頭の対象と同じ文のため）。
 * 対象の一覧が空の指標は、指標の説明の文で 1 行にする。状態では絞らず、sendo が説明の文を返したものだけを出す。
 * 対象の名前は 64 文字で切り、空なら呼び名だけにする
 */
export function healthDescriptions(health: readonly AdminCurrentHealth[]): HealthDescription[] {
  const rows: HealthDescription[] = [];
  for (const item of health) {
    const label = metricLabel(item.metric);
    if (item.targets.length === 0) {
      if (item.description !== null) rows.push({ heading: label, text: item.description });
      continue;
    }
    for (const target of item.targets) {
      if (target.description === null) continue;
      rows.push({
        heading: target.target === "" ? label : `${label} · ${truncate(target.target, 64)}`,
        text: target.description,
      });
    }
  }
  return rows;
}
