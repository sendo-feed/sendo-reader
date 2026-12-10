/**
 * 画像のキャッシュ（docs/decisions/images.md の 3・4）。sendo が中継した画像（GET /api/v1/images）の
 * 成功した応答を、Service Worker が、画面のファイルとは別の名前のキャッシュに入れる
 * （apps/web/sw/sw.ts）。ここには、その名前と上限、消す・減らす処理を置く。
 *
 * - 日数（30 日）で捨てるのは、Service Worker の中の Workbox が行う
 * - 容量（100MB）で捨てるのは、ここで行う（Workbox は、件数と日数でしか捨てられない）
 * - ログアウトとユーザーの切り替えでは、手元の DB と一緒に、まとめて消す。Workbox が別に持つ期限の記録
 *   （使った時刻と中継の URL）も一緒に消す（./image-cache-timestamps.ts）
 * - 消したあとに、消す前に取りにいき始めた画像が遅れて届いても、キャッシュに入れない。
 *   そのために「世代」の印を持つ（下の IMAGE_CACHE_GENERATION）
 * - 画像のキャッシュを開く処理（Workbox の期限切れの掃除、容量で捨てる処理）は、終わりに、キャッシュが
 *   空なら消す（deleteImageCacheIfEmpty）。caches.open は、消したキャッシュを空のまま作り直すので、
 *   まとめて消したあとに開くと残ってしまう
 */

import { deleteCacheTimestamps, deleteCacheTimestampUnlessCached } from "./image-cache-timestamps";

/** キャッシュの名前。Service Worker と、消す側とで同じものを使う */
export const IMAGE_CACHE_NAME = "sendo-images";

/** Service Worker がキャッシュする相手（画像の中継の入口）。URL の中身は読まない */
export const IMAGE_CACHE_URL_PATTERN = /\/api\/v1\/images\?/;

/** キャッシュに置く日数の上限（秒）。sendo の Cache-Control と同じ 30 日 */
export const IMAGE_CACHE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** キャッシュの容量の上限（バイト） */
export const IMAGE_CACHE_MAX_BYTES = 100 * 1024 * 1024;

/**
 * 画像のキャッシュの世代の印の置き場所。まとめて消すたびに、中身（世代）を替える。
 *
 * Service Worker は、画像を取りにいき始めたときの世代を覚えておき、キャッシュに入れる前と
 * 入れたあとに、世代が変わっていないかを見る（apps/web/sw/sw.ts のプラグイン）。変わって
 * いたら、消す前に取りにいき始めた画像なので、入れない（入れてしまっていたら消す）。これが
 * ないと、消したあとに遅れて届いた応答が、前の人の画像でキャッシュを作り直してしまう。
 */
export const IMAGE_CACHE_GENERATION = {
  cacheName: "sendo-images-generation",
  url: "/sendo-images-generation",
} as const;

/**
 * 画像のキャッシュをまとめて消す。先に世代を進めてから消す（この順なら、消す前に取りにいき
 * 始めた画像は、どの時点で届いても残らない）。キャッシュを消してから、期限の記録を消す（この順なら、
 * 消している途中に Service Worker が書いた記録も残らない。imageCacheTimestampWritten）。キャッシュの
 * 仕組みがない環境（Node のテストなど）では何もしない
 */
export async function clearImageCache(): Promise<void> {
  if (typeof caches === "undefined") return;
  const marker = await caches.open(IMAGE_CACHE_GENERATION.cacheName);
  await marker.put(IMAGE_CACHE_GENERATION.url, new Response(crypto.randomUUID()));
  await caches.delete(IMAGE_CACHE_NAME);
  await deleteCacheTimestamps(IMAGE_CACHE_NAME);
}

/**
 * Service Worker が画像の期限の記録（使った時刻）を書いたあとに呼ぶ。画像がもうキャッシュになければ
 * （書くまでの間にまとめて消した）、書いた記録を消す（./image-cache-timestamps.ts）
 */
export function imageCacheTimestampWritten(url: string): Promise<void> {
  return deleteCacheTimestampUnlessCached(IMAGE_CACHE_NAME, url);
}

/** 画像のキャッシュの世代（なければ空）。読むだけで、印のキャッシュは作らない */
export async function readImageCacheGeneration(): Promise<string> {
  const marker = await caches.match(IMAGE_CACHE_GENERATION.url, {
    cacheName: IMAGE_CACHE_GENERATION.cacheName,
  });
  return marker === undefined ? "" : await marker.text();
}

/**
 * 画像のキャッシュが空なら消す。キャッシュを開く処理の終わりに呼ぶ。caches.open は、消したキャッシュを
 * 空のまま作り直すので、まとめて消したあと（ログアウト、ユーザーの切り替え）に開くと、空のキャッシュが
 * 残る（docs/decisions/images.md の 4）。消す前に始めた処理が、消したあとに開くこともある
 * （Workbox の期限切れの掃除は、手元の IndexedDB で期限の切れた画像を探してから開く）。
 *
 * 空のキャッシュは、なくても同じ（次に入れるときに作る）なので、まとめて消したかどうかは見ない。空と
 * 確かめてから消すまでの間に画像が入ると、それも消えるが、次に出すときに取り直すだけで済む
 */
export async function deleteImageCacheIfEmpty(): Promise<void> {
  if (!(await caches.has(IMAGE_CACHE_NAME))) return;
  const cache = await caches.open(IMAGE_CACHE_NAME);
  if ((await cache.keys()).length === 0) await caches.delete(IMAGE_CACHE_NAME);
}

/**
 * 画像のキャッシュが上限を超えていたら、キャッシュに入れたのが古いものから捨てる。捨てた数を返す。
 * 容量は、応答の Content-Length（sendo が付ける）を足して数える。なければ、中身の大きさを見る。
 * 並びは、ブラウザのキャッシュが返す順（入れた順）。最後に使った時刻は、ブラウザが持たない。
 */
export async function trimImageCache(maxBytes: number = IMAGE_CACHE_MAX_BYTES): Promise<number> {
  if (typeof caches === "undefined" || !(await caches.has(IMAGE_CACHE_NAME))) return 0;
  // 確かめてから開くまでにまとめて消されると、開いたときに空のまま作り直す。終わりに消す
  try {
    return await trimOpenedImageCache(maxBytes);
  } finally {
    await deleteImageCacheIfEmpty();
  }
}

async function trimOpenedImageCache(maxBytes: number): Promise<number> {
  const cache = await caches.open(IMAGE_CACHE_NAME);
  const requests = await cache.keys();
  const sizes: number[] = [];
  let total = 0;
  for (const request of requests) {
    const response = await cache.match(request);
    const size = response === undefined ? 0 : await sizeOf(response);
    sizes.push(size);
    total += size;
  }
  let removed = 0;
  for (let i = 0; i < requests.length && total > maxBytes; i++) {
    const request = requests[i];
    if (request === undefined) break;
    await cache.delete(request);
    total -= sizes[i] ?? 0;
    removed += 1;
  }
  return removed;
}

async function sizeOf(response: Response): Promise<number> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > 0) return length;
  return (await response.blob()).size;
}
