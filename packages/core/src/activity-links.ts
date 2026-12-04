/**
 * 元の記事を開いたことと、本文のリンクを押したこと（docs/decisions/activity.md の 6）。
 *
 * ここには URL の整え方と、閲覧の中のリンクのイベント ID（閲覧のイベント ID と URL の SHA-256 から作る
 * UUID の版 8）を置く。積むのは ReaderCore の recordLinkOpen（操作キューでは、同じイベント ID のリンクは
 * 最初のものを残す）。
 */

/** 積む URL の長さの上限（文字。sendo の activityLinkUrlChars と同じ） */
export const MAX_LINK_URL_CHARS = 2048;

/** リンクの種類。元の記事を開く操作は original、本文の中のリンクは body */
export type LinkKind = "original" | "body";

/**
 * URL を `URL` で整えた文字列にする。http ／ https でないもの、読めないもの、整えて 2,048 文字を
 * 超えるものは null（積まない）
 */
export function normalizeLinkUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const href = parsed.href;
  return href.length <= MAX_LINK_URL_CHARS ? href : null;
}

/**
 * 閲覧の中で開いたリンクのイベント ID。閲覧のイベント ID と整えた URL の組の SHA-256 から作る
 * UUID（版 8）で、同じ組なら同じ ID になる
 */
export async function linkEventId(viewEventId: string, url: string): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([viewEventId, url]));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data)).slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
