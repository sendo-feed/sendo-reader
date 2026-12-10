import { afterEach, describe, expect, test } from "vitest";
import {
  clearImageCache,
  IMAGE_CACHE_NAME,
  imageCacheTimestampWritten,
} from "../../src/web/image-cache";

/**
 * 画像のキャッシュの期限の記録（src/web/image-cache-timestamps.ts）。記録は、Service Worker の Workbox
 * （workbox-expiration 7.4.1 の CacheTimestampsModel）が書く形のまま、ここで書く。Workbox が書いた記録を
 * 消せることは、apps/web/e2e/images.spec.ts で確かめる。Service Worker がキャッシュから出してから時刻を書く
 * までの間に、まとめて消し終える順は、e2e では起こせないので、ここで、本番と同じ順（キャッシュにあると
 * 確かめる → まとめて消す → 時刻を書く → imageCacheTimestampWritten）に呼んで確かめる
 */

const DB_NAME = "workbox-expiration";
const STORE = "cache-entries";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Workbox と同じに、期限の記録の DB を開く（なければ表を作る） */
function openAsWorkbox(): Promise<IDBDatabase> {
  const open = indexedDB.open(DB_NAME, 1);
  open.onupgradeneeded = () => {
    const store = open.result.createObjectStore(STORE, { keyPath: "id" });
    store.createIndex("cacheName", "cacheName", { unique: false });
    store.createIndex("timestamp", "timestamp", { unique: false });
  };
  return request(open);
}

/** Workbox が画像を使った時刻を書くのと同じに、記録を書く */
async function writeTimestamp(url: string, cacheName = IMAGE_CACHE_NAME): Promise<void> {
  const absolute = new URL(url, location.href).href;
  const db = await openAsWorkbox();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).put({
    id: `${cacheName}|${absolute}`,
    url: absolute,
    cacheName,
    timestamp: Date.now(),
  });
  await new Promise((resolve) => {
    tx.oncomplete = resolve;
  });
  db.close();
}

/** 記録にある、キャッシュの名前と、もとの URL（`url=`） */
async function timestamps(): Promise<string[]> {
  const db = await openAsWorkbox();
  const entries = (await request(db.transaction(STORE).objectStore(STORE).getAll())) as {
    cacheName: string;
    url: string;
  }[];
  db.close();
  return entries
    .map((entry) => `${entry.cacheName} ${new URL(entry.url).searchParams.get("url")}`)
    .sort();
}

const imageUrl = (name: string) => `/api/v1/images?url=${name}&sig=x`;

async function putImage(name: string): Promise<void> {
  const cache = await caches.open(IMAGE_CACHE_NAME);
  await cache.put(imageUrl(name), new Response("image"));
}

async function databaseExists(): Promise<boolean> {
  return (await indexedDB.databases()).some((db) => db.name === DB_NAME);
}

afterEach(async () => {
  await caches.delete(IMAGE_CACHE_NAME);
  await request(indexedDB.deleteDatabase(DB_NAME));
});

describe("画像のキャッシュの期限の記録", () => {
  test("まとめて消すと、画像のキャッシュの記録だけを消す", async () => {
    await putImage("a");
    await putImage("b");
    await writeTimestamp(imageUrl("a"));
    await writeTimestamp(imageUrl("b"));
    await writeTimestamp(imageUrl("other"), "other-cache");

    await clearImageCache();
    expect(await caches.has(IMAGE_CACHE_NAME)).toBe(false);
    expect(await timestamps()).toEqual(["other-cache other"]);
  });

  test("記録の DB がなければ、まとめて消しても DB を作らない", async () => {
    await putImage("a");
    await clearImageCache();
    expect(await databaseExists()).toBe(false);
  });

  test("記録の DB はあっても表がなければ、何もしない", async () => {
    await request(indexedDB.open(DB_NAME, 1)).then((db) => db.close());
    await clearImageCache();
    const db = await request(indexedDB.open(DB_NAME));
    expect([...db.objectStoreNames]).toEqual([]);
    expect(db.version).toBe(1);
    db.close();
  });

  test("時刻を書いたあと、画像がキャッシュにあれば、記録を残す", async () => {
    await putImage("a");
    await writeTimestamp(imageUrl("a"));
    await imageCacheTimestampWritten(new URL(imageUrl("a"), location.href).href);
    expect(await timestamps()).toEqual([`${IMAGE_CACHE_NAME} a`]);
  });

  test("キャッシュから出したあと、時刻を書く前にまとめて消し終えても、書いた記録を残さない", async () => {
    // 画像をキャッシュから出した（Service Worker）。時刻を書く前に、ログアウトでまとめて消し終えた
    await putImage("a");
    await putImage("b");
    await writeTimestamp(imageUrl("a"));
    await writeTimestamp(imageUrl("b"));
    const url = new URL(imageUrl("a"), location.href).href;
    expect(await caches.match(url, { cacheName: IMAGE_CACHE_NAME })).toBeDefined();
    await clearImageCache();
    expect(await timestamps()).toEqual([]);

    // そのあとで、出した画像の時刻を書く
    await writeTimestamp(imageUrl("a"));
    await imageCacheTimestampWritten(url);
    expect(await timestamps()).toEqual([]);
    // 確かめるときに、消したキャッシュを作り直さない
    expect(await caches.has(IMAGE_CACHE_NAME)).toBe(false);
  });

  test("応答に Vary があっても、キャッシュにある画像の記録は残す", async () => {
    const cache = await caches.open(IMAGE_CACHE_NAME);
    // Workbox は、画像の要求（Accept 付き）と一緒に入れる
    await cache.put(
      new Request(imageUrl("a"), { headers: { accept: "image/avif" } }),
      new Response("image", { headers: { vary: "Accept" } }),
    );
    await writeTimestamp(imageUrl("a"));
    await imageCacheTimestampWritten(new URL(imageUrl("a"), location.href).href);
    expect(await timestamps()).toEqual([`${IMAGE_CACHE_NAME} a`]);
  });

  test("消したあとに入れた次の人の画像の記録は残す", async () => {
    await putImage("a");
    await writeTimestamp(imageUrl("a"));
    await clearImageCache();

    await putImage("b");
    await writeTimestamp(imageUrl("b"));
    await imageCacheTimestampWritten(new URL(imageUrl("b"), location.href).href);
    expect(await timestamps()).toEqual([`${IMAGE_CACHE_NAME} b`]);
  });
});
