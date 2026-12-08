/**
 * 開くとき：DB のマイグレーションを当て、手元に置いた状態（ログインしたユーザー、操作キューの最後の番号、手元で
 * 作ったフォルダの ID の対応）を読む。ReaderCore.open が呼び、読んだ状態を ReaderCore のコンストラクターで入れ物と
 * 分けた先に入れる（入れ物を作る前に DB を読み終えるため。コンストラクターは DB に触れない）。
 */
import type { Database } from "../db/database";
import { migrate } from "../db/schema";
import type { User } from "../models";
import { getFolderIdRemaps } from "../sync/ops";
import { lastPendingId } from "../sync/queue";
import { readStoredUser } from "./login";

/** 開いたときに手元の DB から読んだ状態 */
export interface StoredState {
  user: User | null;
  /** 操作キューの最後の番号 */
  lastOpId: number;
  /** 手元で作ったフォルダの ID から、まとめた先の ID への対応 */
  folderIdRemaps: Record<string, string>;
}

export async function openStoredState(db: Database): Promise<StoredState> {
  await migrate(db);
  return {
    user: await readStoredUser(db),
    lastOpId: await lastPendingId(db),
    folderIdRemaps: await getFolderIdRemaps(db),
  };
}
