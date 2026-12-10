/**
 * 画像のキャッシュの期限の記録（docs/decisions/images.md の 3・4）。Service Worker の Workbox
 * （workbox-expiration）は、画像を使った時刻を、キャッシュとは別に IndexedDB に記録し、日数で捨てるのに使う。
 * 記録には画像の中継の URL（`url=` に元の画像の URL が入る）が入るので、ログアウトとユーザーの切り替えでは、
 * キャッシュと一緒に消す（./image-cache.ts の clearImageCache）。
 *
 * workbox-expiration の内部（CacheTimestampsModel）に頼っている。apps/web の workbox-expiration 7.4.1 で確かめた：
 * - DB の名前は `workbox-expiration`、表は `cache-entries`（keyPath は `id`）、キャッシュの名前の索引 `cacheName`
 * - 記録は `{ id: "<キャッシュの名前>|<URL>", url, cacheName, timestamp }`。URL は location を基にした
 *   絶対の URL から `#` 以降を除いたもの
 * 版を上げたら、ここと apps/web/e2e/images.spec.ts の期限の記録のテスト（Workbox が書いた記録を読む）で
 * 確かめ直す。
 *
 * - DB も表もなければ何もしない。DB を作らない（版 1 の空の DB を作ると、Workbox が表を作れなくなる）
 * - 開いた DB は使い終えたら閉じる（Workbox が DB を開き直したり版を上げたりするのを止めない）
 */

const DB_NAME = "workbox-expiration";
const STORE = "cache-entries";
const CACHE_NAME_INDEX = "cacheName";

/** 期限の記録の DB を開く。DB か表がなければ null（作らない） */
function openTimestamps(): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    let missing = false;
    // 版を指定せずに開いて upgradeneeded が来るのは、DB がないときだけ。作らずにやめる
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction?.abort();
    };
    request.onsuccess = () => {
      const db = request.result;
      if (db.objectStoreNames.contains(STORE)) {
        resolve(db);
      } else {
        db.close();
        resolve(null);
      }
    };
    request.onerror = (event) => {
      if (!missing) {
        reject(request.error);
        return;
      }
      event.preventDefault();
      resolve(null);
    };
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

/** 期限の記録の DB の中で、1 つの書き込みのトランザクションを開いて、終わるまで待つ */
async function writeTimestamps(write: (store: IDBObjectStore) => void): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openTimestamps();
  if (db === null) return;
  try {
    const transaction = db.transaction(STORE, "readwrite");
    write(transaction.objectStore(STORE));
    await done(transaction);
  } finally {
    db.close();
  }
}

/** キャッシュの名前が cacheName の、期限の記録をすべて消す（1 つのトランザクションで消す） */
export function deleteCacheTimestamps(cacheName: string): Promise<void> {
  return writeTimestamps((store) => {
    const keys = store.index(CACHE_NAME_INDEX).getAllKeys(IDBKeyRange.only(cacheName));
    keys.onsuccess = () => {
      for (const key of keys.result) store.delete(key);
    };
  });
}

/**
 * url の期限の記録を、キャッシュ cacheName に url がなければ消す。Service Worker が時刻を書いたあとに呼ぶ。
 *
 * 画像をキャッシュから出したあとや入れたあとに時刻を書くまでの間に、まとめて消す（キャッシュを消してから
 * 記録を消す）処理が終わると、書いた記録だけが残る。書いたあとにキャッシュを見て、なければ消す。この順なら、
 * 記録を書いたのがまとめて消す前でも後でも、前の人の記録は残らない。キャッシュを見るだけで、作らない。
 *
 * キャッシュにないと確かめてから消すまでの間に、同じ URL の画像が入って時刻を書くと、その記録も消える。
 * そのときは次に出すときに時刻を書き直す。出さないままなら、日数では捨てず、容量の上限か次にまとめて
 * 消すときまで残る（前の人の記録が残るのではない）
 */
export async function deleteCacheTimestampUnlessCached(
  cacheName: string,
  url: string,
): Promise<void> {
  // 応答に Vary があっても、入れた URL で見る（Workbox は、画像の要求のヘッダーと一緒に入れる）
  if ((await caches.match(url, { cacheName, ignoreVary: true })) !== undefined) return;
  const normalized = new URL(url, self.location.href);
  normalized.hash = "";
  await writeTimestamps((store) => {
    store.delete(`${cacheName}|${normalized.href}`);
  });
}
