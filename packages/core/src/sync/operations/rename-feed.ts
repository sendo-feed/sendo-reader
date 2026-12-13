import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";
import { undoFeedChange } from "./undo-feed";

/** 購読の表示名を変える（null は表示名を外す） */
export type RenameFeedOp = { kind: "renameFeed"; feedId: string; displayName: string | null };

export const renameFeed: OpSpec<RenameFeedOp, null> = {
  key: (op) => op.feedId,
  merge: (previous, next) => (previous.feedId === next.feedId ? next : null),
  applyLocally: async (tx, op) => {
    await tx.run("update feeds set display_name = ? where id = ?", [op.displayName, op.feedId]);
  },
  send: async (op, { client }) => {
    check(
      await client.PATCH("/feeds/{id}", {
        params: { path: { id: op.feedId } },
        body: { displayName: op.displayName },
      }),
    );
    return {};
  },
  undo: (op, context) =>
    undoFeedChange(op.feedId, context, (tx, feed) =>
      tx.run("update feeds set display_name = ? where id = ?", [feed.displayName ?? null, feed.id]),
    ),
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};
