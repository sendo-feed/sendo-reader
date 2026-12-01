import type { AdminCurrentHealth, AdminCurrentHealthTarget } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  healthConclusion,
  healthDestination,
  healthStateBadge,
  healthTargets,
  showJudgedAt,
} from "../src/lib/health-summary";

/* System の画面の Health の書き方（docs/decisions/system.md の 8） */

const item = (metric: string, state: string): AdminCurrentHealth => ({
  metric,
  state,
  value: null,
  unit: null,
  judgedAt: null,
  targets: [],
});

const states = (...values: string[]) => values.map((state, index) => item(`m${index}`, state));

const target = (name: string, state: string): AdminCurrentHealthTarget => ({
  target: name,
  state,
  value: null,
  unit: null,
});

describe("全体の結論", () => {
  test("すべて ok なら All clear（緑）", () => {
    expect(healthConclusion(states(...Array(10).fill("ok")))).toEqual({
      text: "All clear",
      tone: "success",
    });
  });

  test("危険と注意は、危険を先に数え、危険があれば赤", () => {
    expect(healthConclusion(states("ok", "warning", "critical", "ok"))).toEqual({
      text: "1 critical · 1 warning",
      tone: "danger",
    });
    expect(healthConclusion(states("warning", "warning", "critical", "critical"))).toEqual({
      text: "2 critical · 2 warnings",
      tone: "danger",
    });
  });

  test("危険がなく注意があれば黄。unknown と知らない状態の数を、この順に添える", () => {
    expect(healthConclusion(states("degraded", "unknown", "warning", "ok"))).toEqual({
      text: "1 warning · 1 unknown · 1 other",
      tone: "warning",
    });
  });

  test("ok と unknown だけなら No issues に unknown の数を添える", () => {
    expect(healthConclusion(states("ok", "unknown", "ok", "unknown"))).toEqual({
      text: "No issues · 2 unknown",
      tone: "plain",
    });
  });

  test("すべて unknown なら数だけ", () => {
    expect(healthConclusion(states(...Array(10).fill("unknown")))).toEqual({
      text: "10 unknown",
      tone: "plain",
    });
  });

  test("知らない状態があれば、問題がないとは書かず、色を付けない", () => {
    expect(healthConclusion(states("ok", "degraded"))).toEqual({ text: "1 other", tone: "plain" });
    expect(healthConclusion(states("unknown", "degraded"))).toEqual({
      text: "1 unknown · 1 other",
      tone: "plain",
    });
  });
});

describe("状態のバッジ", () => {
  test.each([
    ["critical", "Critical", "danger"],
    ["warning", "Warning", "warning"],
    ["ok", "OK", "success"],
    ["unknown", "Unknown", "muted"],
  ])("%s は %s（%s）", (state, label, tone) => {
    expect(healthStateBadge(state)).toEqual({ label, tone });
  });

  test("知らない値は文字のまま（64 文字で切る）、色を付けない。Object.prototype の名前を引かない", () => {
    expect(healthStateBadge("degraded")).toEqual({ label: "degraded", tone: "plain" });
    expect(healthStateBadge("constructor")).toEqual({ label: "constructor", tone: "plain" });
    expect(healthStateBadge("x".repeat(80)).label).toBe(`${"x".repeat(64)}…`);
  });
});

describe("対象", () => {
  test("一覧が空なら出さない", () => {
    expect(healthTargets([])).toBeNull();
  });

  test("3 つちょうどなら名前だけ、4 つなら 3 つと +1", () => {
    const three = [target("a", "critical"), target("b", "warning"), target("c", "warning")];
    expect(healthTargets(three)).toBe("a, b, c");
    expect(healthTargets([...three, target("d", "warning")])).toBe("a, b, c +1");
  });

  test("unknown の対象は名前を出さずに数を添え、名前がなければ数だけ", () => {
    expect(healthTargets([target("a", "critical"), target("x", "unknown")])).toBe("a · 1 unknown");
    expect(healthTargets([target("x", "unknown"), target("y", "unknown")])).toBe("2 unknown");
  });

  test("知らない状態の対象も名前を出す。長い名前は 64 文字で切る", () => {
    expect(healthTargets([target("x".repeat(80), "paused")])).toBe(`${"x".repeat(64)}…`);
  });
});

describe("移り先", () => {
  test.each([
    ["backlog-delay", "system-backlogs"],
    ["job-queue-delay", "system-queue"],
    ["storage-usage", "system-resources"],
    ["memory", "system-resources"],
    ["job-gave-up", "system-job-runs"],
    ["job-lease-expired", "system-failed-runs"],
    ["sampling-stall", "system-collected"],
  ])("%s は %s", (metric, id) => {
    expect(healthDestination(metric)).toBe(id);
  });

  test.each([
    "article-intake",
    "feed-fetch-failure",
    "external-service",
    "disk-free",
    "constructor",
  ])("%s は押せない", (metric) => {
    expect(healthDestination(metric)).toBeNull();
  });
});

describe("判定した時刻", () => {
  test("集めた時刻と違うときだけ出し、null なら出さない", () => {
    expect(showJudgedAt(1000, 1000)).toBe(false);
    expect(showJudgedAt(500, 1000)).toBe(true);
    expect(showJudgedAt(null, 1000)).toBe(false);
  });
});
