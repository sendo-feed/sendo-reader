/**
 * 購読の取得の状態（sendo の購読の status、lastErrorCode、relocationCandidate）を確かめて、core の中の形
 * （FeedFetchState）にする。差分同期の購読の項目（sync-contract.ts）と、GET /feeds・POST /feeds の応答の購読が使う
 * （docs/decisions/dashboard-issues.md の 5）。
 *
 * - 3 つの項目は、どれも必ずある（lastErrorCode と relocationCandidate は null もある）。なければ、形の違う応答にする
 * - status と lastErrorCode は、知らない値も文字のまま受ける
 * - 候補の URL は toSafeHttpUrl を通し、通らなければ候補ごと null。候補のサイトの URL は、null か通らなければ、
 *   サイトの URL だけを null にする
 *
 * 型の違う値は、ほかの項目と同じく、応答の形が正しくないとして ApiError（server）を投げる。
 */

import type { FeedFetchState, RelocationCandidate } from "../models";
import { toSafeHttpUrl } from "../url";
import type { components } from "./schema.gen";
import { type Fields, shapeChecks, type Unchecked } from "./shape";

type Schemas = components["schemas"];
/** 取得の状態の項目（GET /feeds・POST /feeds の購読と、差分同期の購読で同じ形） */
type FetchStateSource = Pick<
  Schemas["Feed"] | Schemas["SyncFeed"],
  "status" | "lastErrorCode" | "relocationCandidate"
>;

const { record, text, nullableText } = shapeChecks(
  (field) => `sendo の購読の応答の形が正しくない：${field}`,
);

/**
 * row は購読の項目（形を確かめた object）。field は失敗の文に出す、その購読の場所（例：feeds[0]）
 */
export function parseFeedFetchState(row: Record<string, unknown>, field: string): FeedFetchState {
  const value = row as Fields<FetchStateSource>;
  const status = text(value.status, `${field}.status`);
  const lastErrorCode = nullableText(value.lastErrorCode, `${field}.lastErrorCode`);
  return {
    status,
    lastErrorCode,
    relocationCandidate: parseCandidate(value.relocationCandidate, `${field}.relocationCandidate`),
  };
}

function parseCandidate(
  value: Unchecked<FetchStateSource["relocationCandidate"]>,
  field: string,
): RelocationCandidate | null {
  if (value === null) return null;
  const row = record(value, field);
  const url = toSafeHttpUrl(text(row.url, `${field}.url`));
  const title = nullableText(row.title, `${field}.title`);
  const siteUrl = nullableText(row.siteUrl, `${field}.siteUrl`);
  if (url === null) return null;
  return { url, title, siteUrl: toSafeHttpUrl(siteUrl) };
}
