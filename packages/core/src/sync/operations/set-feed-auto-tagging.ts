import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";
import { undoFeedChange } from "./undo-feed";

/**
 * 購読の、自動のタグを付けるかを切り替える（sendo の docs/decisions/auto-tagging.md の 9）。
 * 記事のタグは手元では変えない（sendo が外す・付け直し、同期で届く）
 */
export type SetFeedAutoTaggingOp = {
  kind: "setFeedAutoTagging";
  feedId: string;
  autoTagging: boolean;
};

export const setFeedAutoTagging: OpSpec<SetFeedAutoTaggingOp, null> = {
  key: (op) => op.feedId,
  merge: (previous, next) => (previous.feedId === next.feedId ? next : null),
  applyLocally: async (tx, op) => {
    await tx.run("update feeds set auto_tagging = ? where id = ?", [
      op.autoTagging ? 1 : 0,
      op.feedId,
    ]);
  },
  send: async (op, { client }) => {
    // 今と同じ値なら、sendo は変更番号を進めない（何度送っても同じ）
    check(
      await client.PATCH("/feeds/{id}", {
        params: { path: { id: op.feedId } },
        body: { autoTagging: op.autoTagging },
      }),
    );
    return {};
  },
  undo: (op, context) =>
    undoFeedChange(op.feedId, context, (tx, feed) =>
      tx.run("update feeds set auto_tagging = ? where id = ?", [feed.autoTagging ? 1 : 0, feed.id]),
    ),
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};
