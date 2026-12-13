import { ApiError } from "../../api/client";
import type { OpSpec } from "./spec";
import { check, nothingAfterSend, resync, undoByRequest } from "./spec";

/** 購読をやめる */
export type UnsubscribeOp = { kind: "unsubscribe"; feedId: string };

export const unsubscribe: OpSpec<UnsubscribeOp, null> = {
  key: (op) => op.feedId,
  merge: null,
  applyLocally: async (tx, op) => {
    await tx.run("delete from feeds where id = ?", [op.feedId]);
    // sendo は、購読をやめたフィードの記事のうち、スターのないものを受信箱から消す。手元でも先に
    // 同じように消しておく（自分の操作の楽観的な反映。同期では、記事ごとの消した記録が届いた
    // ときにだけ消す。docs/decisions/local-first.md）
    await tx.run("delete from articles where feed_id = ? and starred_at is null", [op.feedId]);
    // sendo は、購読をやめると、その購読のベルを外す（言葉だけのベルは残る）。手元でも先に外す
    await tx.run("delete from bells where feed_id = ?", [op.feedId]);
  },
  send: async (op, { client }) => {
    try {
      check(await client.DELETE("/feeds/{id}", { params: { path: { id: op.feedId } } }));
    } catch (error) {
      if (!(error instanceof ApiError && error.kind === "not_found")) throw error;
    }
    return {};
  },
  undo: resync,
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};
