import type { AdminSample, AdminSamples } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  axisMax,
  backlogNames,
  backlogSeries,
  buildSeries,
  jobQueueSeries,
  jobTypes,
  nearestTime,
  periodRange,
  sampleTimes,
  valueAt,
} from "../src/lib/system/system-charts";

const MINUTE = 60_000;
/** 区切りにそろった時刻（UNIX 時間の 0 から 10 分の倍数） */
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function sample(minutes: number, values: Partial<AdminSample> = {}): AdminSample {
  return {
    takenAt: BASE + minutes * MINUTE,
    backlogs: [],
    jobQueue: [],
    storage: { usedBytes: 0, limitBytes: 0, databaseBytes: 0 },
    memory: { rssBytes: minutes, heapUsedBytes: 0 },
    ...values,
  };
}

function samplesOf(stepMinutes: number, list: AdminSample[]): AdminSamples {
  return { since: BASE, until: BASE + 24 * 60 * MINUTE, stepMinutes, samples: list };
}

const rss = (s: AdminSample) => s.memory.rssBytes;

describe("期間の端", () => {
  test("今から期間の長さだけ前から、今まで", () => {
    expect(periodRange("24h", BASE)).toEqual({ since: BASE - 24 * 60 * MINUTE, until: BASE });
    expect(periodRange("7d", BASE).since).toBe(BASE - 7 * 24 * 60 * MINUTE);
    expect(periodRange("30d", BASE).since).toBe(BASE - 30 * 24 * 60 * MINUTE);
  });
});

describe("線の作り方", () => {
  test("隣り合う区切りの標本はつなぎ、区切りが 1 つ欠けたら切る", () => {
    const series = buildSeries(
      "RSS",
      samplesOf(10, [sample(0), sample(10), sample(20), sample(40), sample(50)]),
      rss,
    );
    expect(series.segments.map((segment) => segment.map((point) => point.v))).toEqual([
      [0, 10, 20],
      [40, 50],
    ]);
  });

  test("間引いた標本は、時刻の差が開いても、隣り合う区切りならつなぐ", () => {
    // 20 分の区切り：[0,20) の 0 分と、[20,40) の 30 分（区切りの中のいちばん早いものが 30 分だった）。
    // 時刻の差は 30 分あるが、区切りは隣り合う。次は [40,60) の 40 分
    const series = buildSeries("RSS", samplesOf(20, [sample(0), sample(30), sample(40)]), rss);
    expect(series.segments).toHaveLength(1);
  });

  test("間引いた標本で、区切りが 1 つ欠けたら、時刻の差が小さく見えても切る", () => {
    // 20 分の区切り：[0,20) の 10 分、[20,40) は標本なし、[40,60) の 40 分。差は 30 分だが、欠けがある
    const series = buildSeries("RSS", samplesOf(20, [sample(10), sample(40)]), rss);
    expect(series.segments.map((segment) => segment.length)).toEqual([1, 1]);
  });

  test("前後のどちらともつながらない標本は、1 点のまとまりにする（点で描く）", () => {
    const series = buildSeries("RSS", samplesOf(10, [sample(0), sample(30), sample(60)]), rss);
    expect(series.segments.map((segment) => segment.length)).toEqual([1, 1, 1]);
  });

  test("標本がなければ、線もない", () => {
    expect(buildSeries("RSS", samplesOf(10, []), rss).segments).toEqual([]);
  });
});

describe("積み残しとジョブの表", () => {
  const backlog = (name: string, pending: number) => ({
    name,
    pending,
    oldestPendingAt: null,
    lastProgressAt: null,
    perRunCount: null,
    delayAfterMinutes: null,
    waitedSince: null,
    state: null,
  });
  const queue = (type: string, unclaimedDue: number, claimedDue: number) => ({
    type,
    unclaimedDue,
    oldestUnclaimedDueAt: null,
    unclaimedScheduled: 0,
    claimedPending: 0,
    claimedDue,
  });

  test("仕組みがない標本（sendo が仕組みを足す前）は描かず、そこで線を切る", () => {
    const samples = samplesOf(10, [
      sample(0, { backlogs: [backlog("feed-fetch", 1)] }),
      sample(10, { backlogs: [backlog("feed-fetch", 2), backlog("new", 5)] }),
      sample(20, { backlogs: [backlog("feed-fetch", 3), backlog("new", 6)] }),
    ]);
    expect(backlogNames(samples)).toEqual(["feed-fetch", "new"]);
    expect(backlogSeries(samples, "new").segments).toEqual([
      [
        { t: BASE + 10 * MINUTE, v: 5 },
        { t: BASE + 20 * MINUTE, v: 6 },
      ],
    ]);
    expect(backlogSeries(samples, "feed-fetch").segments[0]).toHaveLength(3);
  });

  test("途中で消えてまた出てくる仕組みは、消えている間で線を切る", () => {
    const samples = samplesOf(10, [
      sample(0, { backlogs: [backlog("flaky", 1)] }),
      sample(10, { backlogs: [backlog("flaky", 2)] }),
      sample(20, { backlogs: [] }),
      sample(30, { backlogs: [backlog("flaky", 4)] }),
      sample(40, { backlogs: [backlog("flaky", 5)] }),
    ]);
    expect(
      backlogSeries(samples, "flaky").segments.map((segment) => segment.map((point) => point.v)),
    ).toEqual([
      [1, 2],
      [4, 5],
    ]);
  });

  test("標本があってジョブの種類がなければ 0 として描き、線を切らない", () => {
    const samples = samplesOf(10, [
      sample(0, { jobQueue: [queue("fetch-feed", 4, 1)] }),
      sample(10, { jobQueue: [] }),
      sample(20, { jobQueue: [queue("fetch-feed", 2, 0)] }),
    ]);
    expect(jobTypes(samples)).toEqual(["fetch-feed"]);
    const [due, retry] = jobQueueSeries(samples, "fetch-feed");
    expect(due?.segments.map((segment) => segment.map((point) => point.v))).toEqual([[4, 0, 2]]);
    expect(retry?.segments.map((segment) => segment.map((point) => point.v))).toEqual([[1, 0, 0]]);
  });
});

describe("目盛りと、指した時刻", () => {
  test("縦の目盛りは、いちばん大きい値まで。すべて 0 なら 1", () => {
    const zero = buildSeries("RSS", samplesOf(10, [sample(0)]), rss);
    expect(axisMax([zero])).toBe(1);
    const some = buildSeries("RSS", samplesOf(10, [sample(0), sample(10), sample(20)]), rss);
    expect(axisMax([zero, some])).toBe(20);
    expect(axisMax([])).toBe(1);
  });

  test("指した時刻に近い標本の時刻と、その時刻の値。欠けた線は null", () => {
    const full = buildSeries("A", samplesOf(10, [sample(0), sample(10), sample(20)]), rss);
    const gap = buildSeries("B", samplesOf(10, [sample(0), sample(20)]), rss);
    expect(nearestTime([full, gap], BASE + 12 * MINUTE)).toBe(BASE + 10 * MINUTE);
    expect(valueAt(full, BASE + 10 * MINUTE)).toBe(10);
    expect(valueAt(gap, BASE + 10 * MINUTE)).toBeNull();
    expect(nearestTime([], BASE)).toBeNull();
    expect(sampleTimes([gap, full])).toEqual([BASE, BASE + 10 * MINUTE, BASE + 20 * MINUTE]);
  });
});
