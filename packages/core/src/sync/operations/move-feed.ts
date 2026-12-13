import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";
import { undoFeedChange } from "./undo-feed";

/** 購読をフォルダに入れる（null はフォルダなし） */
export type MoveFeedOp = { kind: "moveFeed"; feedId: string; folderId: string | null };

export const moveFeed: OpSpec<MoveFeedOp, null> = {
  key: (op) => op.feedId,
  merge: (previous, next) => (previous.feedId === next.feedId ? next : null),
  applyLocally: async (tx, op) => {
    await tx.run("update feeds set folder_id = ? where id = ?", [op.folderId, op.feedId]);
  },
  send: async (op, { client }) => {
    check(
      await client.PATCH("/feeds/{id}", {
        params: { path: { id: op.feedId } },
        body: { folderId: op.folderId },
      }),
    );
    return {};
  },
  undo: (op, context) =>
    undoFeedChange(op.feedId, context, (tx, feed) =>
      tx.run("update feeds set folder_id = ? where id = ?", [feed.folderId, feed.id]),
    ),
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};
