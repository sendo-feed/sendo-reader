import { putWorkspaceDefault } from "../../db/workspaces";
import type { OpSpec } from "./spec";
import { check, noLocalChange } from "./spec";

/** デフォルトのワークスペースを切り替える */
export type SetDefaultWorkspaceOp = { kind: "setDefaultWorkspace"; workspaceId: string };

export const setDefaultWorkspace: OpSpec<SetDefaultWorkspaceOp, "workspace"> = {
  key: (op) => op.workspaceId,
  merge: null,
  // 表示では確定した印の上に、キューに残っている最後の切り替えを重ねる。
  applyLocally: noLocalChange,
  send: async (op, { client }) => {
    check(
      await client.PATCH("/workspaces/{id}", {
        params: { path: { id: op.workspaceId } },
        body: { isDefault: true },
      }),
    );
    return {};
  },
  // 手元の行は書き換えていない。断られたときは、undoByResponse が応答だけで戻す（ここは呼ばない）
  undo: async () => {},
  afterSend: async (tx, op) => {
    await putWorkspaceDefault(tx, op.workspaceId);
    return {};
  },
  sentTables: [],
  // デフォルトの拒否は応答だけで戻せる。読み直しに失敗しても、断られた操作を送り直さない。
  // 切り替える先がもうなければ、手元からも消す
  undoByResponse: (op, error) => async (tx) => {
    if (error.kind === "not_found") {
      await tx.run("delete from workspaces where id = ?", [op.workspaceId]);
    }
  },
  rejectedTables: ["workspaces", "feeds"],
  rejectionNotice: "workspace",
};
