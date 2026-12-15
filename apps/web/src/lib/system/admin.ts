import { createAdminApi } from "@sendo-reader/core";
import { watchedFetch } from "../app/api-version-notice.svelte";
import { sendoUser } from "../app/sendo-user";

/**
 * System の画面（docs/decisions/system.md）が使う、sendo の管理者だけが読める API。sendo のその時の値なので、
 * 手元の DB を通さず、画面から core の API の窓口で直接呼ぶ（system.md の 2）。同じオリジンの /api に送り、
 * セッションのクッキーが付く。版で断られたら知らせる（watchedFetch）。手元のユーザーを名乗る（sendoUser）
 */
export const admin = createAdminApi({ baseUrl: "/api/v1", fetch: watchedFetch, ...sendoUser });
