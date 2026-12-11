import { describe, expect, test } from "vitest";
import { formatWorst, metricLabel } from "../src/lib/system/health-events";

/*
 * Recent issues の Metric と Worst の書き方（docs/decisions/system.md の 7）。数の区切りはブラウザーの言語の
 * 書き方に従うので、テストでは英語の書き方と同じになるかを、同じ関数（toLocaleString）の結果と比べて確かめる
 */

describe("Metric の呼び名", () => {
  test.each([
    ["backlog-delay", "Backlog delay"],
    ["storage-usage", "Storage usage"],
    ["job-queue-delay", "Job queue delay"],
    ["job-gave-up", "Job gave up"],
    ["job-lease-expired", "Job lease expired"],
    ["memory", "Memory"],
    ["article-intake", "Article intake"],
    ["feed-fetch-failure", "Feed fetch failure"],
    ["external-service", "External service"],
    ["sampling-stall", "Sampling stalled"],
  ])("%s は %s", (metric, label) => {
    expect(metricLabel(metric)).toBe(label);
  });

  test("知らない名前は文字のまま（64 文字で切る）。Object.prototype の名前を引かない", () => {
    expect(metricLabel("disk-free")).toBe("disk-free");
    expect(metricLabel("constructor")).toBe("constructor");
    expect(metricLabel("x".repeat(80))).toBe(`${"x".repeat(64)}…`);
    expect(metricLabel("x".repeat(64))).toBe("x".repeat(64));
  });
});

describe("Worst の書き方", () => {
  const n = (value: number) => value.toLocaleString();

  test("minutes は Waited と同じ書き方", () => {
    expect(formatWorst(45, "minutes")).toBe("45m");
    expect(formatWorst(80, "minutes")).toBe("1h 20m");
    expect(formatWorst(0, "minutes")).toBe("<1m");
  });

  test("percent は数に % を付ける", () => {
    expect(formatWorst(91, "percent")).toBe("91%");
    expect(formatWorst(0, "percent")).toBe("0%");
  });

  test("mebibytes は 3 桁ごとに区切った数に MiB を付ける", () => {
    expect(formatWorst(1600, "mebibytes")).toBe(`${n(1600)} MiB`);
    expect(formatWorst(1536, "mebibytes")).toBe(`${n(1536)} MiB`);
  });

  test("runs と requests は 1 なら単数、そのほかは複数", () => {
    expect(formatWorst(1, "runs")).toBe("1 run");
    expect(formatWorst(3, "runs")).toBe("3 runs");
    expect(formatWorst(0, "runs")).toBe("0 runs");
    expect(formatWorst(1, "requests")).toBe("1 request");
    expect(formatWorst(1200, "requests")).toBe(`${n(1200)} requests`);
  });

  test("知らない単位は数と単位をそのまま（単位は 64 文字で切る）。単位がなければ数だけ、値がなければ —", () => {
    expect(formatWorst(12, "items")).toBe("12 items");
    expect(formatWorst(1, "items")).toBe("1 items");
    expect(formatWorst(5000, null)).toBe(n(5000));
    expect(formatWorst(5000, "")).toBe(n(5000));
    expect(formatWorst(null, "percent")).toBe("—");
    expect(formatWorst(3, "u".repeat(80))).toBe(`3 ${"u".repeat(64)}…`);
    // Object.prototype の名前を単位として受けても、単数の決まりに当てない
    expect(formatWorst(1, "constructor")).toBe("1 constructor");
  });
});
