import type { OpSpec } from "./spec";
import { check, noLocalChange } from "./spec";

/** デフォルトのワークスペースを切り替える */
export type SetDefaultWorkspaceOp = { kind: "setDefaultWorkspace"; workspaceId: string };

export const setDefaultWorkspace: OpSpec<SetDefaultWorkspaceOp> = {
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
  // 手元の行は書き換えていない。断られたときは、queue.ts が応答だけで戻す（ここは呼ばない）
  undo: async () => {},
};
