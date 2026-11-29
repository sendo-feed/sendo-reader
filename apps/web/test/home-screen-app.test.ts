import { describe, expect, it } from "vitest";
import {
  isAppleHomeScreenApp,
  leavesToSystemBack,
  SYSTEM_BACK_EDGE,
} from "../src/lib/home-screen-app";

describe("isAppleHomeScreenApp", () => {
  it("standalone で、タッチの点が 2 つ以上なら、ホーム画面のアプリ", () => {
    expect(isAppleHomeScreenApp({ standalone: true, maxTouchPoints: 5 })).toBe(true);
  });

  it("standalone でないか、タッチの点が 1 つ以下なら、ホーム画面のアプリではない", () => {
    expect(isAppleHomeScreenApp({ standalone: false, maxTouchPoints: 5 })).toBe(false);
    expect(isAppleHomeScreenApp({ maxTouchPoints: 5 })).toBe(false);
    // Mac の Safari の Dock のアプリ
    expect(isAppleHomeScreenApp({ standalone: true, maxTouchPoints: 0 })).toBe(false);
    expect(isAppleHomeScreenApp({ standalone: true, maxTouchPoints: 1 })).toBe(false);
  });
});

describe("leavesToSystemBack", () => {
  it("ホーム画面のアプリでは、左端の帯の中から始めた指を OS に任せる", () => {
    expect(leavesToSystemBack(0, true)).toBe(true);
    expect(leavesToSystemBack(SYSTEM_BACK_EDGE - 1, true)).toBe(true);
  });

  it("帯の幅ちょうどと、その外は、記事のスワイプとして受ける", () => {
    expect(leavesToSystemBack(SYSTEM_BACK_EDGE, true)).toBe(false);
    expect(leavesToSystemBack(200, true)).toBe(false);
  });

  it("ホーム画面のアプリでなければ、左端からでも記事のスワイプとして受ける", () => {
    expect(leavesToSystemBack(0, false)).toBe(false);
  });
});
