import type { OpSpec } from "./spec";
import { check, nothingAfterSend, resync, undoByRequest } from "./spec";

/** 記事の既読・スターを変える */
export type SetArticleStateOp = {
  kind: "setArticleState";
  articleId: string;
  read?: boolean;
  starred?: boolean;
  at: number;
};

export const setArticleState: OpSpec<SetArticleStateOp, null> = {
  key: (op) => op.articleId,
  merge: (previous, next) => {
    if (previous.articleId !== next.articleId) return null;
    const merged: SetArticleStateOp = { ...previous, at: next.at };
    if (next.read !== undefined) merged.read = next.read;
    if (next.starred !== undefined) merged.starred = next.starred;
    return merged;
  },
  applyLocally: async (tx, op) => {
    // sendo と同じく、すでにその状態なら時刻は変えない
    const read = op.read === undefined ? null : op.read ? 1 : 0;
    const starred = op.starred === undefined ? null : op.starred ? 1 : 0;
    // 既読・未読を変えたら、最後まで同期し終えたカーソルの範囲から外れる（db/schema.ts）
    await tx.run(
      `update articles set
         read_at = case ?1 when 1 then coalesce(read_at, ?3) when 0 then null else read_at end,
         starred_at = case ?2 when 1 then coalesce(starred_at, ?3) when 0 then null else starred_at end,
         read_synced = case when ?1 is null then read_synced else 0 end
       where id = ?4`,
      [read, starred, op.at, op.articleId],
    );
  },
  send: async (op, { client }) => {
    const body: { read?: boolean; starred?: boolean } = {};
    if (op.read !== undefined) body.read = op.read;
    if (op.starred !== undefined) body.starred = op.starred;
    check(
      await client.PATCH("/articles/{id}", {
        params: { path: { id: op.articleId } },
        body,
      }),
    );
    return {};
  },
  undo: async (op, context) => {
    if (context.error.kind === "not_found") {
      // 記事が受信箱にない（購読をやめた、など）。手元からも消す
      await context.write((tx) => tx.run("delete from articles where id = ?", [op.articleId]));
      return;
    }
    await resync(op, context);
  },
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};
