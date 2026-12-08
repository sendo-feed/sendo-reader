import type { Executor } from "../../db/database";
import { MAX_MARK_READ_IDS } from "./mark-read";
import type { OpSpec } from "./spec";
import { check } from "./spec";

/** ワークスペースの記事をまとめて既読にする */
export type MarkWorkspaceReadOp = {
  kind: "markWorkspaceRead";
  /** 操作時に有効だった購読。所属や選択が変わっても入れ替えない。 */
  subscriptionIds: string[];
  articleIds: string[];
  /** さらに日時で絞った場合は null。選んだ記事 ID だけを送る。 */
  cursor: string | null;
  /** 送信済みで、同期の確定状態を待っている。 */
  acknowledged?: true;
  /** 送る前の差分で Sendo 側でも既読を確認した記事。 */
  serverReadArticleIds?: string[];
  at: number;
};

export const markWorkspaceRead: OpSpec<MarkWorkspaceReadOp> = {
  key: () => "workspaces",
  merge: null,
  applyLocally: async (tx, op) => {
    await tx.run(
      `update articles set read_at = ?1, read_synced = 0
         where read_at is null and id in (select value from json_each(?2))
           and (?3 is null or feed_id in (
             select id from feeds where subscription_id in (select value from json_each(?3))
           ))`,
      [
        op.at,
        JSON.stringify(op.articleIds),
        op.cursor === null ? null : JSON.stringify(op.subscriptionIds),
      ],
    );
  },
  send: async (op, { client }) => {
    const cursor = op.cursor;
    const ids = cursor === null ? op.articleIds : op.subscriptionIds;
    for (let i = 0; i < ids.length; i += MAX_MARK_READ_IDS) {
      const batch = ids.slice(i, i + MAX_MARK_READ_IDS);
      check(
        await client.POST("/articles/mark-read", {
          body: cursor === null ? { ids: batch } : { subscriptionIds: batch, cursor },
        }),
      );
    }
    return {};
  },
  undo: async (op, { write }) => {
    await write(async (tx) => {
      await dropWorkspaceReadOverlay(tx, op);
    });
  },
};

/** 同期が Sendo の確定状態を受け取れるよう、送信を終えた操作の分だけ楽観表示を外す。 */
export async function dropWorkspaceReadOverlay(
  tx: Executor,
  op: MarkWorkspaceReadOp,
): Promise<boolean> {
  const rows = await tx.all<{ id: string }>(
    `update articles set read_at = null, read_synced = 1
     where read_at = ? and read_synced = 0 and id in (select value from json_each(?))
     returning id`,
    [op.at, JSON.stringify(op.articleIds)],
  );
  return rows.length > 0;
}
