import type { components } from "../../api/schema.gen";
import type { Executor } from "../../db/database";
import type { UndoContext } from "./spec";
import { check } from "./spec";

/**
 * 購読への操作（moveFeed、renameFeed、setFeedAutoTagging）の undo。sendo の今の購読を読み、
 * 操作が変えた値を restore で置き直す。sendo でもう購読をやめていれば、手元からも消す
 */
export async function undoFeedChange(
  feedId: string,
  { api, write, signal }: UndoContext,
  restore: (tx: Executor, feed: components["schemas"]["FeedListItem"]) => Promise<unknown>,
): Promise<void> {
  const { items } = check(await api.client(signal).GET("/feeds"));
  const feed = items.find((item) => item.id === feedId);
  await write(async (tx) => {
    if (feed === undefined) {
      // sendo でもう購読をやめている。記事は消さない（受信箱から消えた記事は、記事ごとの
      // 消した記録が同期で届く。docs/decisions/local-first.md）
      await tx.run("delete from feeds where id = ?", [feedId]);
    } else {
      await restore(tx, feed);
    }
  });
}
