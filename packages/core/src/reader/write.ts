/**
 * 書き込みの共通の手順：操作を 1 つ、手元にすぐ反映して操作キューに積み、変わった表を知らせる。送るのは同期。
 * 書き込みのファイル（./article-writes.ts、./feed-writes.ts）から使う。
 *
 * 入れ物（./context.ts）の決まりに従う。ログインしていなければ投げ、書き込みが DB の列で待っている間にログインし
 * 直したら、前のアカウントの操作を積まない。
 */
import type { Table } from "../models";
import type { Operation } from "../sync/ops";
import { type CoreContext, throwIfSessionEnded } from "./context";

export async function writeOperation(
  ctx: CoreContext,
  op: Operation,
  tables: readonly Table[],
): Promise<void> {
  ctx.requireSignedIn();
  const session = ctx.session;
  await ctx.db.transaction(async (tx) => {
    // 書き込みが DB の列で待っている間にログインし直したら、前のアカウントの操作を積まない
    throwIfSessionEnded(session);
    await ctx.enqueue(tx, op);
  });
  if (tables.length > 0) ctx.emit(new Set(tables));
}
