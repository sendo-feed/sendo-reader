/**
 * 購読の取得の状態（sendo の購読の status、lastErrorCode、relocationCandidate）を確かめて、core の中の形
 * （FeedFetchState）にする。差分同期の購読の項目（sync-contract.ts）と、GET /feeds・POST /feeds の応答の購読が使う
 * （docs/decisions/dashboard-issues.md の 5）。
 *
 * - status がなければ、受け取っていない（undefined）。項目を配る前の sendo が相手でも止めない
 * - status と lastErrorCode は、知らない値も文字のまま受ける
 * - 候補の URL は toSafeHttpUrl を通し、通らなければ候補ごと null。候補のサイトの URL は、null か通らなければ、
 *   サイトの URL だけを null にする
 *
 * 型の違う値は、ほかの項目と同じく、応答の形が正しくないとして ApiError（server）を投げる。
 */

import type { FeedFetchState, RelocationCandidate } from "../models";
import { toSafeHttpUrl } from "../url";
import { ApiError } from "./errors";

/** row は購読の項目。field は失敗の文に出す、その購読の場所（例：feeds[0]） */
export function parseFeedFetchState(
  row: Record<string, unknown>,
  field: string,
): FeedFetchState | undefined {
  if (row.status === undefined) return undefined;
  const status = text(row.status, `${field}.status`);
  const lastErrorCode =
    row.lastErrorCode === undefined || row.lastErrorCode === null
      ? null
      : text(row.lastErrorCode, `${field}.lastErrorCode`);
  return {
    status,
    lastErrorCode,
    relocationCandidate: parseCandidate(row.relocationCandidate, `${field}.relocationCandidate`),
  };
}

function parseCandidate(value: unknown, field: string): RelocationCandidate | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw invalid(field);
  const row = value as Record<string, unknown>;
  const url = toSafeHttpUrl(text(row.url, `${field}.url`));
  const title = nullableText(row.title, `${field}.title`);
  const siteUrl = nullableText(row.siteUrl, `${field}.siteUrl`);
  if (url === null) return null;
  return { url, title, siteUrl: toSafeHttpUrl(siteUrl) };
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw invalid(field);
  return value;
}

function nullableText(value: unknown, field: string): string | null {
  return value === undefined || value === null ? null : text(value, field);
}

function invalid(field: string): ApiError {
  return new ApiError("server", `sendo の購読の応答の形が正しくない：${field}`);
}
