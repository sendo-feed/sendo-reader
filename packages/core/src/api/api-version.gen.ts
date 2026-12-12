// pnpm --filter @sendo-reader/core api:generate で作る。手で直さない（写した openapi.json の info.version）

/** 画面が前提にする sendo の API の版。すべてのリクエストに Sendo-Api-Version のヘッダーで付ける */
export const SENDO_API_VERSION = "2";
