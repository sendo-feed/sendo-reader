import { effectiveWorkspaceDefault, putWorkspaceDefault } from "../../db/workspaces";
import type { OpSpec } from "./spec";
import { check } from "./spec";
import { undoWorkspaceChange } from "./undo-workspace";

/** ワークスペースを消す（デフォルトのものと、購読の入っているものは消せない） */
export type DeleteWorkspaceOp = { kind: "deleteWorkspace"; workspaceId: string };

export const deleteWorkspace: OpSpec<DeleteWorkspaceOp, "workspace"> = {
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
  afterSend: async (tx, op) => {
    const [removed] = await tx.all<{ deleted_locally: number }>(
      "delete from workspaces where id = ? returning deleted_locally",
      [op.workspaceId],
    );
    return { workspacesChanged: removed?.deleted_locally === 0 };
  },
  sentTables: [],
  // デフォルトのものと、購読の入っているものを消そうとして断られたら、応答だけで戻す（消した印は、
  // 重ね直すときに外れる）。デフォルトだと断られたら、デフォルトの印を付け直す
  undoByResponse: (op, error) => {
    if (error.code === "workspace_is_default") {
      return async (tx) => {
        await putWorkspaceDefault(tx, op.workspaceId);
      };
    }
    if (error.code === "workspace_not_empty") return async () => {};
    return null;
  },
  rejectedTables: ["workspaces", "feeds"],
  rejectionNotice: "workspace",
};
