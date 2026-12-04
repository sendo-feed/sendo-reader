/**
 * 名前と説明を打って作るタグの、入力の決まり（docs/decisions/tags.md の 4）。
 * sendo の docs/decisions/tags.md の 4（sendo の `src/db/tags.ts` の `parseTagInput`）と同じ決まりにする。
 * sendo が変えたら、ここと test/tag-input.test.ts を直す。名前と説明は、送る前に画面と core の両方が確かめる。
 *
 * 前後の空白を除いてから測り、名前は 1〜64、説明は 0〜140 コードポイント。どちらも制御文字か対に
 * なっていないサロゲートを含まない。上限ちょうどは通す。
 */

/** 名前の長さの上限（前後の空白を除いたコードポイントの数） */
export const MAX_TAG_NAME_LENGTH = 64;
/** 説明の長さの上限（前後の空白を除いたコードポイントの数） */
export const MAX_TAG_DESCRIPTION_LENGTH = 140;

/** 確かめて整えた名前と説明。説明がなければ空文字 */
export interface TagInput {
  name: string;
  description: string;
}

/** 外れたところ：どの欄の、何が外れたか */
export interface TagInputProblem {
  field: "name" | "description";
  reason: "empty" | "too_long" | "control";
}

const CONTROL_OR_LONE_SURROGATE =
  /[\p{Cc}]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** 名前と説明を確かめて整える。外れていれば、外れたところを返す（名前を先に見る） */
export function parseTagInput(name: string, description: string): TagInput | TagInputProblem {
  const trimmedName = name.trim();
  const trimmedDescription = description.trim();
  const length = (text: string) => [...text].length;
  if (length(trimmedName) === 0) return { field: "name", reason: "empty" };
  if (length(trimmedName) > MAX_TAG_NAME_LENGTH) return { field: "name", reason: "too_long" };
  if (CONTROL_OR_LONE_SURROGATE.test(trimmedName)) return { field: "name", reason: "control" };
  if (length(trimmedDescription) > MAX_TAG_DESCRIPTION_LENGTH) {
    return { field: "description", reason: "too_long" };
  }
  if (CONTROL_OR_LONE_SURROGATE.test(trimmedDescription)) {
    return { field: "description", reason: "control" };
  }
  return { name: trimmedName, description: trimmedDescription };
}

/** parseTagInput の結果が外れたところか */
export function isTagInputProblem(value: TagInput | TagInputProblem): value is TagInputProblem {
  return "reason" in value;
}
