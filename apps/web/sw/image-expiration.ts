/**
 * 画像のキャッシュを日数（30 日）で捨てる Workbox のプラグイン（docs/decisions/images.md の 3・4）。
 * sw.ts の画像の経路が使う。
 *
 * workbox-expiration の ExpirationPlugin と同じことをするが、期限切れの掃除（CacheExpiration の
 * expireEntries）を、まとめて消したあとにキャッシュを作り直したままにしないものに替える。掃除は、手元の
 * IndexedDB で期限の切れた画像を探してから caches.open でキャッシュを開くので、その間にログアウトや
 * ユーザーの切り替えでキャッシュを消すと、空のキャッシュを作り直して残す。掃除のやり直し（掃除の
 * 途中に頼まれた分）は、消したあとに始まることもある。どの掃除も、終わりに、キャッシュが空なら消す
 * （packages/core/src/web/image-cache.ts の deleteImageCacheIfEmpty）。
 * ExpirationPlugin は、掃除の部品を差し替えられないので、公開の部品（CacheExpiration、
 * registerQuotaErrorCallback）で組み直す。
 *
 * 使った時刻の記録（IndexedDB）も、まとめて消したあとに残さない。画像をキャッシュから出してから、または
 * 入れてから時刻を書くまでの間に、まとめて消す処理（キャッシュを消してから記録を消す）が終わると、書いた
 * 記録だけが前の人の中継の URL と一緒に残る。時刻を書いたあとに、画像がキャッシュになければ記録を消す
 * （packages/core/src/web/image-cache.ts の imageCacheTimestampWritten）。
 *
 * ExpirationPlugin と同じに、
 * - キャッシュから出すときに、使った時刻を書き、掃除を始める（待たない）。応答の Date が日数より古ければ、
 *   出さずに取り直させる
 * - キャッシュに入れたら、使った時刻を書き、掃除をする
 * - 端末の容量が足りなくなったら、キャッシュと時刻の記録をまとめて捨てる
 */
import {
  deleteImageCacheIfEmpty,
  IMAGE_CACHE_NAME,
  imageCacheTimestampWritten,
} from "@sendo-reader/core/web/image-cache";
import { registerQuotaErrorCallback, type WorkboxPlugin } from "workbox-core";
import { CacheExpiration } from "workbox-expiration";

/** 掃除の終わりに、キャッシュが空なら消す（掃除が、消したキャッシュを作り直していたら） */
class ImageCacheExpiration extends CacheExpiration {
  override async expireEntries(): Promise<void> {
    try {
      await super.expireEntries();
    } finally {
      await deleteImageCacheIfEmpty();
    }
  }
}

/** 応答の Date が、日数の上限より新しいか（Date がない、読めないときは新しいとみなす） */
function isFresh(response: Response, maxAgeSeconds: number): boolean {
  const date = response.headers.get("date");
  if (date === null) return true;
  const time = new Date(date).getTime();
  return Number.isNaN(time) || time >= Date.now() - maxAgeSeconds * 1000;
}

/** 画像のキャッシュを日数で捨てるプラグイン */
export function imageExpirationPlugin(maxAgeSeconds: number): WorkboxPlugin {
  const expiration = new ImageCacheExpiration(IMAGE_CACHE_NAME, { maxAgeSeconds });
  registerQuotaErrorCallback(async () => {
    await caches.delete(IMAGE_CACHE_NAME);
    await expiration.delete();
  });
  /** 使った時刻を書く。書くまでの間にまとめて消されていたら、書いた記録を消す */
  const touch = async (url: string): Promise<void> => {
    await expiration.updateTimestamp(url);
    await imageCacheTimestampWritten(url);
  };
  return {
    cachedResponseWillBeUsed: async ({ event, request, cachedResponse }) => {
      if (cachedResponse === undefined || cachedResponse === null) return null;
      void expiration.expireEntries().catch(() => {});
      const timestamped = touch(request.url);
      try {
        event?.waitUntil(timestamped);
      } catch {
        // 応答を返し終えたあとは延ばせない。時刻を書くのは続く
      }
      return isFresh(cachedResponse, maxAgeSeconds) ? cachedResponse : null;
    },
    cacheDidUpdate: async ({ request }) => {
      await touch(request.url);
      await expiration.expireEntries();
    },
  };
}
