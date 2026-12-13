import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";
import { undoWorkspaceChange } from "./undo-workspace";

/** ワークスペースの名前を変える */
export type RenameWorkspaceOp = { kind: "renameWorkspace"; workspaceId: string; name: string };

export const renameWorkspace: OpSpec<RenameWorkspaceOp, "workspace"> = {
  key: (op) => op.workspaceId,
  merge: (previous, next) => (previous.workspaceId === next.workspaceId ? next : null),
  applyLocally: async (tx, op) => {
    await tx.run("update workspaces set name = ? where id = ?", [op.name, op.workspaceId]);
  },
  send: async (op, { client }) => {
    check(
      await client.PATCH("/workspaces/{id}", {
        params: { path: { id: op.workspaceId } },
        body: { name: op.name },
      }),
    );
    return {};
  },
  undo: (op, context) => undoWorkspaceChange(op.workspaceId, context),
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["workspaces", "feeds"],
  rejectionNotice: "workspace",
};
