import { describe, expect, test } from "vitest";
import { formatCardDate } from "../src/lib/format";
import { formatDuration } from "../src/lib/system/duration";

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

describe("一覧のページのカードの日付（購読する前のプレビュー）", () => {
  test("日付だけのもの（その日の 0 時 UTC）は、端末のタイムゾーンによらず UTC の暦の日で書く", () => {
    const midnight = Date.parse("2026-11-30T00:00:00Z");
    expect(formatCardDate(midnight, "America/Los_Angeles")).toBe("2026/11/30");
    expect(formatCardDate(midnight, "Asia/Tokyo")).toBe("2026/11/30");
  });

  test("時差のある時刻は、端末のタイムゾーンの暦の日で書く", () => {
    // 日本のサイトの 2026-12-01T08:00+09:00（UTC では 11-30 の 23:00）
    const tokyoMorning = Date.parse("2026-12-01T08:00:00+09:00");
    expect(formatCardDate(tokyoMorning, "Asia/Tokyo")).toBe("2026/12/01");
    expect(formatCardDate(tokyoMorning, "UTC")).toBe("2026/11/30");
    // UTC の 0 時のちょうど 1 ミリ秒あとは、0 時の扱いにしない
    expect(formatCardDate(Date.parse("2026-11-30T00:00:00.001Z"), "America/Los_Angeles")).toBe(
      "2026/11/29",
    );
  });
});
