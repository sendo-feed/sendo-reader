import { effectiveWorkspaceDefault } from "../../db/workspaces";
import type { OpSpec } from "./spec";
import { check } from "./spec";
import { undoWorkspaceChange } from "./undo-workspace";

/** ワークスペースを消す（デフォルトのものと、購読の入っているものは消せない） */
export type DeleteWorkspaceOp = { kind: "deleteWorkspace"; workspaceId: string };

export const deleteWorkspace: OpSpec<DeleteWorkspaceOp> = {
  key: (op) => op.workspaceId,
  merge: null,
  applyLocally: async (tx, op, pendingId) => {
    if (op.workspaceId === (await effectiveWorkspaceDefault(tx, pendingId))) return;
    await tx.run(
      `update workspaces set deleted_locally = 1 where id = ?1
         and not exists (select 1 from feeds where workspace_id = ?1)`,
      [op.workspaceId],
    );
  },
  send: async (op, { client }) => {
    check(await client.DELETE("/workspaces/{id}", { params: { path: { id: op.workspaceId } } }));
    return {};
  },
  undo: (op, context) => undoWorkspaceChange(op.workspaceId, context),
};
