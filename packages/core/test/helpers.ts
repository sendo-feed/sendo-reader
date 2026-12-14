import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { type Database, ReaderCore, wrapSqliteWasm } from "../src";
import { COMPLETE_CURSOR_KEY, CURSOR_KEY } from "../src/db/synced";
import type { DataClearReason } from "../src/reader";
import { cursorWithout, FakeSendo } from "./fake-sendo";

let sqlite3: Awaited<ReturnType<typeof sqlite3InitModule>> | undefined;

/** 本番と同じ sqlite-wasm を、Node のメモリーの DB で開く */
export async function openMemoryDb(): Promise<Database> {
  sqlite3 ??= await sqlite3InitModule();
  return wrapSqliteWasm(new sqlite3.oo1.DB(":memory:"));
}

/** 偽の sendo と、それにつないだ ReaderCore を用意する（既定では、既定のユーザーでログインしておく） */
export async function setup(
  options: {
    signIn?: boolean;
    onDataCleared?: (reason: DataClearReason) => Promise<void>;
    /** 同期のあとに先読みを頼む数（本番の Web は DEFAULT_PREFETCH_CONTENTS）。既定は 0 */
    prefetchContents?: number;
    /** core が sendo に送る fetch を包む（偽の sendo の答えが core に返る時機をテストから見るとき）。既定は包まない */
    wrapFetch?: (server: FakeSendo) => typeof fetch;
  } = {},
) {
  const server = new FakeSendo();
  const db = await openMemoryDb();
  const core = await ReaderCore.open({
    db,
    baseUrl: "https://sendo.test/api/v1",
    fetch: options.wrapFetch?.(server) ?? server.fetch,
    now: () => server.now,
    ...(options.onDataCleared === undefined ? {} : { onDataCleared: options.onDataCleared }),
    ...(options.prefetchContents === undefined
      ? {}
      : { prefetchContents: options.prefetchContents }),
  });
  if (options.signIn ?? true) {
    server.signInAs();
    await core.restoreSession();
  }
  return { server, db, core };
}

export const DAY = 24 * 60 * 60 * 1000;

/**
 * 手元のカーソル（同期の続きと、最後まで同期し終えたカーソル）から、表の位置を外す。その表を同期に足す前の
 * sendo で同期した端末の、手元に残ったカーソルを作る（本番の操作では作れないので、直接書き換える）
 */
export async function forgetCursorPositions(
  db: Database,
  tables: Parameters<typeof cursorWithout>[1],
): Promise<void> {
  for (const key of [CURSOR_KEY, COMPLETE_CURSOR_KEY]) {
    const [row] = await db.all<{ value: string }>("select value from settings where key = ?", [
      key,
    ]);
    if (row === undefined) continue;
    await db.run("update settings set value = ? where key = ?", [
      cursorWithout(row.value, tables),
      key,
    ]);
  }
}

/**
 * 今の sendo の /sync の応答の、続きのない空のページ（reader が頼む項目と、必ず返す印を含む）。
 * 決まった本文を返す sendo を作るときに、ここに重ねる
 */
export const EMPTY_SYNC_PAGE = {
  cursor: "c",
  hasMore: false,
  folders: [],
  feeds: [],
  articles: [],
  settings: [],
  savedPages: [],
  workspaces: [],
  bells: [],
  tags: [],
  articleTags: [],
  defaultWorkspaceOnSubscribe: true,
} as const;
