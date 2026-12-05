import { brokenResponse, type FakeSendo } from "./fake-sendo";

/*
 * わざと壊した応答を試すテストの道具。偽の sendo が作った応答（OpenAPI の型どおり）の JSON を書き換え、
 * brokenResponse で返させる。偽の sendo の状態は型どおりのまま、応答だけを壊す
 */

/**
 * route（"GET /admin/status" の形）への成功の応答（2xx で JSON の本文のあるもの）の JSON を edit で
 * 書き換えた、壊した応答にする。edit の戻り値が新しい本文になる。誤りの応答と、JSON でない応答（本文の
 * ない 204、画像など）は替えずに返す（failNext で注入した失敗は、書き換えの前に返る）。戻すときは
 * server.breakResponses(route, null)
 */
export function breakResponseBody(
  server: FakeSendo,
  route: string,
  edit: (body: Record<string, unknown>) => unknown,
): void {
  server.breakResponses(route, async (response) =>
    !response.ok || response.headers.get("content-type") !== "application/json"
      ? response
      : brokenResponse(response.status, edit((await response.json()) as Record<string, unknown>)),
  );
}

/**
 * route の応答の一覧 listKey の行に、行の ID ごとの patch の項目を重ねる（知らない状態にする、など）。
 * 並びと件数は偽の sendo が決めたまま。patch の値が undefined の項目は、行から消す
 */
export function breakRows(
  server: FakeSendo,
  route: string,
  listKey: string,
  patches: Record<string, Record<string, unknown>>,
): void {
  breakResponseBody(server, route, (body) => ({
    ...body,
    [listKey]: (body[listKey] as Record<string, unknown>[]).map((row) => {
      const patch = patches[String(row.id)];
      return patch === undefined ? row : withPatch(row, patch);
    }),
  }));
}

/** 同期の応答（GET /sync）の table（記事か購読）の行に、breakRows と同じく patch を重ねる */
export function breakSyncRows(
  server: FakeSendo,
  table: "articles" | "feeds",
  patches: Record<string, Record<string, unknown>>,
): void {
  breakRows(server, "GET /sync", table, patches);
}

function withPatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...target, ...patch };
  for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key];
  return next;
}
