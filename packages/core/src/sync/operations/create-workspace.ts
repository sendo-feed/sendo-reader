import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";
import { undoWorkspaceChange } from "./undo-workspace";

/** ワークスペースを作る。ID はこの端末が決める */
export type CreateWorkspaceOp = {
  kind: "createWorkspace";
  workspaceId: string;
  name: string;
  at: number;
};

export const createWorkspace: OpSpec<CreateWorkspaceOp, "workspace"> = {
  key: (op) => op.workspaceId,
  merge: null,
  applyLocally: async (tx, op) => {
    await tx.run(
      "insert into workspaces (id, name, created_at) values (?, ?, ?) on conflict (id) do nothing",
      [op.workspaceId, op.name, op.at],
    );
  },
  send: async (op, { client }) => {
    check(await client.POST("/workspaces", { body: { id: op.workspaceId, name: op.name } }));
    return {};
  },
  undo: (op, context) => undoWorkspaceChange(op.workspaceId, context),
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["workspaces", "feeds"],
  rejectionNotice: "workspace",
};
