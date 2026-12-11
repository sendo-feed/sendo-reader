import type { ReaderClient } from "@sendo-reader/core/web";

/**
 * 画面の部品から同期を頼む口（Sync now のボタン、手元にない記事を開いたとき、設定で sendo の状態を変えたあと）。
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export interface SyncReader {
  readonly client: Pick<ReaderClient, "syncNow">;
}

/** 同期を頼み、終わるまで待つ。届かなければ投げる */
export async function syncNow(reader: SyncReader): Promise<void> {
  await reader.client.syncNow();
}

/** 同期を頼み、待たない。届かなくても知らせない（同期の様子に出る） */
export function requestSync(reader: SyncReader): void {
  void reader.client.syncNow().catch(() => {});
}
