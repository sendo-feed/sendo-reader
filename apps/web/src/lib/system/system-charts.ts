import type { AdminRange, AdminSample, AdminSamples } from "@sendo-reader/core";

/**
 * System の画面のグラフ（docs/decisions/system.md の 4）。sendo の標本から、グラフの線を作る。
 * 画面の部品（components/system/LineChart.svelte）は、ここで作った線を描くだけにする。
 */

/** 選べる期間（system.md の 4。既定は 24h） */
export const PERIODS = ["24h", "7d", "30d"] as const;
export type Period = (typeof PERIODS)[number];
export const DEFAULT_PERIOD: Period = "24h";

const HOUR = 3_600_000;
const PERIOD_MS: Record<Period, number> = {
  "24h": 24 * HOUR,
  "7d": 7 * 24 * HOUR,
  "30d": 30 * 24 * HOUR,
};

/** 期間の端。開いたときと期間を選んだときに 1 回だけ決め、グラフ、集計、一覧で同じものを使う */
export function periodRange(period: Period, now = Date.now()): AdminRange {
  return { since: now - PERIOD_MS[period], until: now };
}

/** 線の 1 点（時刻はミリ秒） */
export interface Point {
  t: number;
  v: number;
}

/** 1 本の線。欠けたところで切り、続いた点のまとまり（segments）で持つ。1 点だけのまとまりは点で描く */
export interface Series {
  name: string;
  segments: Point[][];
}

/**
 * 標本から 1 本の線を作る。pick が null を返した標本（その仕組みがない標本）は描かない。
 * 標本を sendo が使った間隔の区切り（UNIX 時間の 0 から数える）に割り当て、隣り合う区切りに値がなければ
 * 線を切る（間引いた標本は区切りの中のいちばん早いものなので、時刻の差では欠けを見分けられない）
 */
export function buildSeries(
  name: string,
  samples: AdminSamples,
  pick: (sample: AdminSample) => number | null,
): Series {
  const stepMs = samples.stepMinutes * 60_000;
  const segments: Point[][] = [];
  let current: Point[] = [];
  let lastBucket: number | null = null;
  for (const sample of samples.samples) {
    const value = pick(sample);
    const bucket = Math.floor(sample.takenAt / stepMs);
    if (value === null) {
      if (current.length > 0) segments.push(current);
      current = [];
      lastBucket = null;
      continue;
    }
    if (lastBucket !== null && bucket - lastBucket > 1 && current.length > 0) {
      segments.push(current);
      current = [];
    }
    current.push({ t: sample.takenAt, v: value });
    lastBucket = bucket;
  }
  if (current.length > 0) segments.push(current);
  return { name, segments };
}

/** 標本に出てくる仕組みの名前（初めて出た順） */
export function backlogNames(samples: AdminSamples): string[] {
  return unique(samples.samples.flatMap((sample) => sample.backlogs.map((item) => item.name)));
}

/** 標本に出てくる仕事の種類（初めて出た順） */
export function jobTypes(samples: AdminSamples): string[] {
  return unique(samples.samples.flatMap((sample) => sample.jobQueue.map((item) => item.type)));
}

/** 仕組みの待っている数。その仕組みがない標本（sendo が仕組みを足す前など）は描かない */
export function backlogSeries(samples: AdminSamples, name: string): Series {
  return buildSeries(
    "Pending",
    samples,
    (sample) => sample.backlogs.find((item) => item.name === name)?.pending ?? null,
  );
}

/**
 * ジョブの表の、時期の来た行の数を 2 本で。sendo は行のない種類を標本に載せないので、標本があって
 * その種類がなければ 0
 */
export function jobQueueSeries(samples: AdminSamples, type: string): Series[] {
  const find = (sample: AdminSample) => sample.jobQueue.find((item) => item.type === type);
  return [
    buildSeries("Due", samples, (sample) => find(sample)?.unclaimedDue ?? 0),
    buildSeries("Retry due", samples, (sample) => find(sample)?.claimedDue ?? 0),
  ];
}

export function storageSeries(samples: AdminSamples): Series[] {
  return [
    buildSeries("Used", samples, (sample) => sample.storage.usedBytes),
    buildSeries("Limit", samples, (sample) => sample.storage.limitBytes),
    buildSeries("Database file", samples, (sample) => sample.storage.databaseBytes),
  ];
}

export function memorySeries(samples: AdminSamples): Series[] {
  return [
    buildSeries("RSS", samples, (sample) => sample.memory.rssBytes),
    buildSeries("Heap used", samples, (sample) => sample.memory.heapUsedBytes),
  ];
}

/** 縦の目盛りの上端。0 から、期間の中のいちばん大きい値まで。すべて 0 なら 1 */
export function axisMax(series: readonly Series[]): number {
  let max = 0;
  for (const line of series) {
    for (const segment of line.segments) {
      for (const point of segment) max = Math.max(max, point.v);
    }
  }
  return max === 0 ? 1 : max;
}

/** 線の上を指したとき、その時刻に近い標本の時刻（どの線の点でもよい）。点がなければ null */
export function nearestTime(series: readonly Series[], t: number): number | null {
  let best: number | null = null;
  for (const line of series) {
    for (const segment of line.segments) {
      for (const point of segment) {
        if (best === null || Math.abs(point.t - t) < Math.abs(best - t)) best = point.t;
      }
    }
  }
  return best;
}

/** その時刻の、線の値。その時刻に点がなければ null（欠け、または仕組みがない） */
export function valueAt(line: Series, t: number): number | null {
  for (const segment of line.segments) {
    for (const point of segment) if (point.t === t) return point.v;
  }
  return null;
}

/** 標本の時刻をすべて、古い順に（キーボードで指す時刻を動かすときに使う） */
export function sampleTimes(series: readonly Series[]): number[] {
  const times = new Set<number>();
  for (const line of series) {
    for (const segment of line.segments) for (const point of segment) times.add(point.t);
  }
  return [...times].sort((a, b) => a - b);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
