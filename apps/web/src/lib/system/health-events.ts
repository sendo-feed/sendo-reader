import { truncate } from "../format";
import { formatDuration } from "./duration";

/**
 * 健全性の指標の直近の記録（Recent issues）の書き方（docs/decisions/system.md の 7）。呼び名は sendo の決定
 * （system-status.md の 12）と同じで、管理者への知らせの題にも同じ言葉が出る。指標の名前と単位は sendo から
 * 来た文字なので、知らない値はそのままの文字で出す
 */

/** 知っている指標の短い呼び名 */
const METRICS: Record<string, string> = {
  "backlog-delay": "Backlog delay",
  "storage-usage": "Storage usage",
  "job-queue-delay": "Job queue delay",
  "job-gave-up": "Job gave up",
  "job-lease-expired": "Job lease expired",
  memory: "Memory",
  "article-intake": "Article intake",
  "feed-fetch-failure": "Feed fetch failure",
  "external-service": "External service",
  "sampling-stall": "Sampling stalled",
};

/** 1 のときに単数にする単位 */
const COUNTED_UNITS: Record<string, string> = { runs: "run", requests: "request" };

export function metricLabel(metric: string): string {
  // Object.prototype の名前（constructor など）を引かないよう、自分の項目だけを見る
  return Object.hasOwn(METRICS, metric) ? (METRICS[metric] as string) : truncate(metric, 64);
}

/**
 * いちばん悪かった値。数はどの単位でも 3 桁ごとに区切る（ほかの表と同じく、ブラウザーの言語の書き方）。
 * minutes は Waited と同じ書き方、percent は「91%」、mebibytes は「1,600 MiB」、runs と requests は数と単位で
 * 1 なら単数。知らない単位は数と単位をそのまま、単位がなければ数だけ、値がなければ「—」
 */
export function formatWorst(value: number | null, unit: string | null): string {
  if (value === null) return "—";
  if (unit === "minutes") return formatDuration(value * 60_000);
  const number = value.toLocaleString();
  if (unit === null || unit === "") return number;
  if (unit === "percent") return `${number}%`;
  if (unit === "mebibytes") return `${number} MiB`;
  if (Object.hasOwn(COUNTED_UNITS, unit)) {
    return `${number} ${value === 1 ? (COUNTED_UNITS[unit] as string) : unit}`;
  }
  return `${number} ${truncate(unit, 64)}`;
}
