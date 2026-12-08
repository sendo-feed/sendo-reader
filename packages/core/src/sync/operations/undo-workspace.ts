import { putWorkspace, putWorkspaceDefault } from "../../db/workspaces";
import type { UndoContext } from "./spec";
import { check } from "./spec";

/**
 * ワークスペースへの操作（createWorkspace、renameWorkspace、deleteWorkspace）の undo。sendo の今の
 * ワークスペースとデフォルトの印を読み、手元に置き直す。sendo になければ、手元からも消す
 */
export async function undoWorkspaceChange(
  workspaceId: string,
  { api, write, signal }: UndoContext,
): Promise<void> {
  const { items } = check(await api.client(signal).GET("/workspaces"));
  const current = items.find((workspace) => workspace.id === workspaceId);
  await write(async (tx) => {
    if (current === undefined) {
      await tx.run("delete from workspaces where id = ?", [workspaceId]);
      // 失効した移動を取り除き、その後で有効な未送信操作を重ね直す。
      await tx.run("update feeds set workspace_id = synced_workspace_id where workspace_id = ?", [
        workspaceId,
      ]);
    } else {
      await putWorkspace(tx, { ...current, createdAt: Date.parse(current.createdAt) });
    }
    await putWorkspaceDefault(tx, items.find((workspace) => workspace.isDefault)?.id ?? null);
  });
}
