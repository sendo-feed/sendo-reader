import { describe, expect, test } from "vitest";
import { formatDuration } from "../src/lib/format";

const MINUTE = 60_000;

describe("長さ（System の画面の Waited。docs/decisions/system.md の 3）", () => {
  test.each([
    [-5 * MINUTE, "<1m"],
    [0, "<1m"],
    [59_999, "<1m"],
    [MINUTE, "1m"],
    [45 * MINUTE + 59_999, "45m"],
    [59 * MINUTE, "59m"],
    [60 * MINUTE, "1h"],
    [80 * MINUTE, "1h 20m"],
    [120 * MINUTE, "2h"],
    [24 * 60 * MINUTE - 1, "23h 59m"],
    [24 * 60 * MINUTE, "1d"],
    [27 * 60 * MINUTE + 30 * MINUTE, "1d 3h"],
    [10080 * MINUTE, "7d"],
  ])("%d ms は %s（分に切り捨てる）", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});
