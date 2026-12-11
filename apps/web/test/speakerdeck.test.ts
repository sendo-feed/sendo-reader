import { describe, expect, test } from "vitest";
import {
  DEFAULT_SLIDE_ASPECT_RATIO,
  MAX_SLIDE_ASPECT_RATIO,
  MIN_SLIDE_ASPECT_RATIO,
  slideAspectRatio,
} from "../src/lib/embeds/speakerdeck";

/** Speaker Deck のスライドの枠の縦横比（docs/decisions/embeds.md の 13） */
describe("slideAspectRatio", () => {
  test("表紙の画像の幅 ÷ 高さにする（4:3 と 16:9）", () => {
    expect(slideAspectRatio(1024, 768)).toBe(4 / 3);
    expect(slideAspectRatio(1920, 1080)).toBe(16 / 9);
  });

  test("0.5 と 3 ちょうどは通す", () => {
    expect(MIN_SLIDE_ASPECT_RATIO).toBe(0.5);
    expect(MAX_SLIDE_ASPECT_RATIO).toBe(3);
    expect(slideAspectRatio(500, 1000)).toBe(0.5);
    expect(slideAspectRatio(3000, 1000)).toBe(3);
  });

  test.each([
    ["0.5 より小さい", 499, 1000],
    ["3 より大きい", 3001, 1000],
    ["幅が 0（読めていない）", 0, 0],
    ["高さが 0", 100, 0],
    ["幅が 0", 0, 100],
    ["負の値", -100, 100],
    ["NaN", Number.NaN, 100],
    ["無限", Number.POSITIVE_INFINITY, 100],
  ])("%s ときは 16:9", (_, width, height) => {
    expect(slideAspectRatio(width, height)).toBe(DEFAULT_SLIDE_ASPECT_RATIO);
    expect(DEFAULT_SLIDE_ASPECT_RATIO).toBe(16 / 9);
  });
});
