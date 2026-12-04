import { describe, expect, test } from "vitest";
import {
  isTagInputProblem,
  MAX_TAG_DESCRIPTION_LENGTH,
  MAX_TAG_NAME_LENGTH,
  parseTagInput,
} from "../src";

// sendo の src/db/tags.ts の parseTagInput と同じ値で確かめる（docs/decisions/tags.md の 4）
describe("名前と説明を打って作るタグの入力の決まり", () => {
  test("上限は sendo と同じ（名前 64、説明 140 コードポイント）", () => {
    expect(MAX_TAG_NAME_LENGTH).toBe(64);
    expect(MAX_TAG_DESCRIPTION_LENGTH).toBe(140);
  });

  test("前後の空白を除いた値を返す", () => {
    expect(parseTagInput("  Go ", " プログラミング言語の Go\n")).toEqual({
      name: "Go",
      description: "プログラミング言語の Go",
    });
  });

  test("説明は空でよい", () => {
    expect(parseTagInput("Go", "   ")).toEqual({ name: "Go", description: "" });
  });

  test("名前が空か前後の空白だけなら外れる", () => {
    expect(parseTagInput("", "")).toEqual({ field: "name", reason: "empty" });
    expect(parseTagInput(" 　\t", "説明")).toEqual({ field: "name", reason: "empty" });
  });

  test("境界のちょうど：前後の空白を除いて 64 と 140 コードポイントは通し、65 と 141 は外れる", () => {
    // サロゲートの対（絵文字）は 1 コードポイントに数える
    const name64 = `${"😀".repeat(32)}${"a".repeat(32)}`;
    const description140 = "説".repeat(140);
    expect(parseTagInput(` ${name64} `, ` ${description140} `)).toEqual({
      name: name64,
      description: description140,
    });
    expect(parseTagInput(`${name64}a`, "")).toEqual({ field: "name", reason: "too_long" });
    expect(parseTagInput("Go", `${description140}説`)).toEqual({
      field: "description",
      reason: "too_long",
    });
  });

  test("制御文字か対になっていないサロゲートを含めば外れる", () => {
    expect(parseTagInput("G\u0007o", "")).toEqual({ field: "name", reason: "control" });
    expect(parseTagInput("Go\nLang", "")).toEqual({ field: "name", reason: "control" });
    expect(parseTagInput("Go\uD800", "")).toEqual({ field: "name", reason: "control" });
    expect(parseTagInput("Go", "a\u0000b")).toEqual({ field: "description", reason: "control" });
    expect(parseTagInput("Go", "\uDC00x")).toEqual({ field: "description", reason: "control" });
  });

  test("両方が外れていれば、名前を先に返す", () => {
    expect(parseTagInput("", "説".repeat(141))).toEqual({ field: "name", reason: "empty" });
  });

  test("isTagInputProblem で見分ける", () => {
    expect(isTagInputProblem(parseTagInput("Go", ""))).toBe(false);
    expect(isTagInputProblem(parseTagInput("", ""))).toBe(true);
  });
});
