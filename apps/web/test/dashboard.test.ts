import type { ActivitySlot } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  barPercent,
  formatCount,
  formatDepth,
  formatReadingTime,
  isKnownPeriodParam,
  parsePeriod,
  periodParam,
  periodRange,
  resolveScope,
  scopeMessage,
  slotLevel,
  whenGrid,
} from "../src/lib/dashboard/dashboard";

/** Dashboard の画面の、期間・範囲・書き方・When の濃さ（docs/decisions/dashboard.md の 3・4・6・7） */

describe("期間", () => {
  test("URL のクエリの period を読む。Today はクエリに付けず、知らない値は Today", () => {
    expect(parsePeriod(null)).toBe("today");
    expect(parsePeriod("7d")).toBe("7d");
    expect(parsePeriod("30d")).toBe("30d");
    expect(parsePeriod("90d")).toBe("90d");
    expect(parsePeriod("24h")).toBe("today");
    expect(periodParam("today")).toBeNull();
    expect(periodParam("90d")).toBe("90d");
    // 知らない値と、Today を明示した値は、URL を Today の形（期間なし）に置き換える
    expect(isKnownPeriodParam(null)).toBe(true);
    expect(isKnownPeriodParam("7d")).toBe(true);
    expect(isKnownPeriodParam("90d")).toBe(true);
    expect(isKnownPeriodParam("24h")).toBe(false);
    expect(isKnownPeriodParam("today")).toBe(false);
    expect(isKnownPeriodParam("")).toBe(false);
  });

  test("Today は、端末のタイムゾーンの今日の始まりから明日の始まりまで", () => {
    // 2026-12-01 12:00（日本時間）
    expect(periodRange("today", Date.parse("2026-12-01T03:00:00Z"), "Asia/Tokyo")).toEqual({
      since: "2026-12-01T00:00:00+09:00",
      until: "2026-12-02T00:00:00+09:00",
    });
    // 同じ時刻でも、UTC では日付が違う
    expect(periodRange("today", Date.parse("2026-11-30T20:00:00Z"), "UTC")).toEqual({
      since: "2026-11-30T00:00:00+00:00",
      until: "2026-12-01T00:00:00+00:00",
    });
  });

  test("7d・30d・90d は今日を含む日数で、最初の日の始まりから明日の始まりまで", () => {
    const now = Date.parse("2026-12-01T03:00:00Z");
    expect(periodRange("7d", now, "Asia/Tokyo").since).toBe("2026-11-25T00:00:00+09:00");
    expect(periodRange("30d", now, "Asia/Tokyo").since).toBe("2026-11-02T00:00:00+09:00");
    expect(periodRange("90d", now, "Asia/Tokyo")).toEqual({
      since: "2026-09-03T00:00:00+09:00",
      until: "2026-12-02T00:00:00+09:00",
    });
  });

  test("夏時間の切り替わりをまたぐ 7d では、2 つの端の UTC からのずれが違う（24 時間を引いて求めない）", () => {
    // 2026-11-01 にニューヨークの夏時間が終わる。11-03 の昼に 7d
    expect(periodRange("7d", Date.parse("2026-11-03T17:00:00Z"), "America/New_York")).toEqual({
      since: "2026-10-28T00:00:00-04:00",
      until: "2026-11-04T00:00:00-05:00",
    });
    // 切り替わりの日の Today は 25 時間
    const range = periodRange("today", Date.parse("2026-11-01T17:00:00Z"), "America/New_York");
    expect(range).toEqual({
      since: "2026-11-01T00:00:00-04:00",
      until: "2026-11-02T00:00:00-05:00",
    });
    expect(Date.parse(range.until) - Date.parse(range.since)).toBe(25 * 3_600_000);
  });

  test("0 時がない日（夏時間の始まりが 0 時）の始まりは、その日の最初の時刻", () => {
    // 2026-09-06 にチリ（サンティアゴ）の夏時間が始まり、0 時が 1 時になる
    expect(periodRange("today", Date.parse("2026-09-06T15:00:00Z"), "America/Santiago")).toEqual({
      since: "2026-09-06T01:00:00-03:00",
      until: "2026-09-07T00:00:00-03:00",
    });
    // その日を含む 7d の明日の始まりは 0 時。前の日の始まりは、切り替わる前のずれ
    expect(periodRange("7d", Date.parse("2026-09-05T15:00:00Z"), "America/Santiago")).toEqual({
      since: "2026-08-30T00:00:00-04:00",
      until: "2026-09-06T01:00:00-03:00",
    });
  });

  test("期間の端は、読むたびにその時点の日付で求め直す（日付が変わると端も変わる）", () => {
    const before = periodRange("today", Date.parse("2026-12-01T14:59:59Z"), "Asia/Tokyo");
    const after = periodRange("today", Date.parse("2026-12-01T15:00:00Z"), "Asia/Tokyo");
    expect(before.since).toBe("2026-12-01T00:00:00+09:00");
    expect(after.since).toBe("2026-12-02T00:00:00+09:00");
  });
});

describe("範囲", () => {
  const workspaces = [{ id: "a" }, { id: "b" }];
  const input = { inherited: false, ready: true, workspaces };

  test("All はワークスペースを渡さない。選んだものは手元の一覧で絞る", () => {
    expect(resolveScope({ ...input, selected: undefined })).toEqual({ kind: "all" });
    expect(resolveScope({ ...input, selected: ["b", "gone", "a"] })).toEqual({
      kind: "ids",
      ids: ["a", "b"],
    });
  });

  test("0 件選択、すべて消えた、多すぎるときは読まない", () => {
    expect(resolveScope({ ...input, selected: [] })).toEqual({ kind: "none" });
    expect(resolveScope({ ...input, selected: ["gone"] })).toEqual({ kind: "missing" });
    const many = Array.from({ length: 101 }, (_, index) => ({ id: `w${index}` }));
    expect(resolveScope({ ...input, workspaces: many, selected: many.map((w) => w.id) })).toEqual({
      kind: "tooMany",
    });
    // ちょうど 100 個なら読む
    expect(
      resolveScope({
        ...input,
        workspaces: many,
        selected: many.slice(0, 100).map((w) => w.id),
      }),
    ).toMatchObject({ kind: "ids" });
  });

  test("読まない範囲の文。100 個を超えたら、その文を出す", () => {
    const many = Array.from({ length: 101 }, (_, index) => ({ id: `w${index}` }));
    const tooMany = resolveScope({ ...input, workspaces: many, selected: many.map((w) => w.id) });
    expect(scopeMessage(tooMany === "keep" ? null : tooMany)).toBe(
      "選んだワークスペースが多すぎるため、集計できません（100 個まで）。",
    );
    expect(scopeMessage({ kind: "none" })).toBe("ワークスペースを選んでいません。");
    expect(scopeMessage({ kind: "missing" })).toBe("選んだワークスペースがありません。");
    expect(scopeMessage({ kind: "all" })).toBeNull();
    expect(scopeMessage({ kind: "ids", ids: ["a"] })).toBeNull();
    expect(scopeMessage(null)).toBeNull();
  });

  test("照らす前はまだ決まらず（null）、手元の一覧を読み直している間は前の範囲のまま（keep）", () => {
    expect(resolveScope({ ...input, inherited: true, selected: ["a"] })).toBeNull();
    expect(resolveScope({ ...input, ready: false, selected: ["a"] })).toBe("keep");
  });
});

describe("書き方", () => {
  test("読んでいた時間は分に切り捨て、0 は 0m、1 分未満は <1m", () => {
    expect(formatReadingTime(0)).toBe("0m");
    expect(formatReadingTime(1)).toBe("<1m");
    expect(formatReadingTime(59)).toBe("<1m");
    expect(formatReadingTime(60)).toBe("1m");
    expect(formatReadingTime(45 * 60 + 59)).toBe("45m");
    expect(formatReadingTime(80 * 60)).toBe("1h 20m");
    expect(formatReadingTime(2 * 3600)).toBe("2h");
    expect(formatReadingTime(51 * 3600)).toBe("2d 3h");
  });

  test("どこまで読んだかは %、値がなければ —。数は 3 桁ごとに区切る", () => {
    expect(formatDepth(80)).toBe("80%");
    expect(formatDepth(0)).toBe("0%");
    expect(formatDepth(null)).toBe("—");
    expect(formatCount(1234567)).toBe((1234567).toLocaleString());
    expect(formatCount(0)).toBe("0");
  });

  test("Feeds の横棒は 1 位との比で、1 位が 0 ならどれも 0", () => {
    expect(barPercent(30, 60)).toBe(50);
    expect(barPercent(60, 60)).toBe(100);
    expect(barPercent(0, 0)).toBe(0);
  });
});

describe("When", () => {
  const slot = (weekday: number, hour: number, activeSeconds: number): ActivitySlot => ({
    weekday,
    hour,
    views: 1,
    activeSeconds,
  });

  test("記録のない枠は 0 段、ある枠はいちばん長い枠との比で 1〜4 段", () => {
    expect(slotLevel(undefined, 100)).toBe(0);
    expect(slotLevel(slot(1, 0, 0), 100)).toBe(1);
    expect(slotLevel(slot(1, 0, 1), 100)).toBe(1);
    expect(slotLevel(slot(1, 0, 25), 100)).toBe(1);
    expect(slotLevel(slot(1, 0, 26), 100)).toBe(2);
    expect(slotLevel(slot(1, 0, 50), 100)).toBe(2);
    expect(slotLevel(slot(1, 0, 75), 100)).toBe(3);
    expect(slotLevel(slot(1, 0, 76), 100)).toBe(4);
    expect(slotLevel(slot(1, 0, 100), 100)).toBe(4);
  });

  test("いちばん長い枠が 0 なら、記録のある枠はどれも 1 段", () => {
    const grid = whenGrid([slot(1, 0, 0), slot(7, 23, 0)]);
    expect(grid[0]?.[0]?.level).toBe(1);
    expect(grid[6]?.[23]?.level).toBe(1);
    expect(grid[0]?.[1]?.level).toBe(0);
  });

  test("月曜から日曜、0 時から 23 時の 7 × 24。マスの文に曜日・時・読んでいた時間・閲覧の数を出す", () => {
    const grid = whenGrid([{ weekday: 2, hour: 9, views: 1234, activeSeconds: 600 }]);
    expect(grid).toHaveLength(7);
    expect(grid.every((row) => row.length === 24)).toBe(true);
    const cell = grid[1]?.[9];
    expect(cell).toMatchObject({ weekday: 2, hour: 9, level: 4 });
    expect(cell?.label).toBe(`Tue 9:00–9:59：10m、閲覧 ${(1234).toLocaleString()} 回`);
    expect(grid[0]?.[0]?.label).toBe("Mon 0:00–0:59：記録なし");
  });
});
