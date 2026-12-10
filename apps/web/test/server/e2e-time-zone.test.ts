import { describe, expect, it } from "vitest";
import { timeZoneAt } from "../../playwright.config";

// ブラウザーの時刻をずらして流すときのタイムゾーン（playwright.config.ts の timeZoneAt。Issue #592）
describe("timeZoneAt", () => {
  const at = (iso: string) => new Date(iso);
  /** そのタイムゾーンの時:分（Node の Intl は GMT を付けない「-01:17」の形で受ける） */
  const localTime = (timeZone: string, now: Date) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: timeZone.replace(/^GMT/, ""),
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);

  it("渡さなければ、ふだんどおりの地域で動く", () => {
    expect(timeZoneAt(undefined)).toBeUndefined();
    expect(timeZoneAt("")).toBeUndefined();
  });

  it("いまの時刻が、渡した時刻になるずれを作る", () => {
    const now = at("2026-12-10T01:33:20Z");
    expect(timeZoneAt("00:16", now)).toBe("GMT-01:17");
    expect(timeZoneAt("12:00", now)).toBe("GMT+10:27");
    for (const time of ["00:00", "00:01", "00:16", "00:39", "12:00", "23:59"]) {
      expect(localTime(timeZoneAt(time, now) ?? "", now)).toBe(time);
    }
  });

  it("ずれは -12:00 から +11:59 の間にそろえる。ちょうど同じ時刻なら GMT+00:00", () => {
    expect(timeZoneAt("01:33", at("2026-12-10T01:33:59Z"))).toBe("GMT+00:00");
    expect(timeZoneAt("12:00", at("2026-12-10T00:00:00Z"))).toBe("GMT-12:00");
    expect(timeZoneAt("11:59", at("2026-12-10T00:00:00Z"))).toBe("GMT+11:59");
    expect(timeZoneAt("00:00", at("2026-12-10T23:59:00Z"))).toBe("GMT+00:01");
  });

  it("時:分 の形でなければ、流す前に落とす", () => {
    for (const time of ["0016", "24:00", "00:60", "0:1", "noon"]) {
      expect(() => timeZoneAt(time)).toThrow(/E2E_LOCAL_TIME/);
    }
  });
});
