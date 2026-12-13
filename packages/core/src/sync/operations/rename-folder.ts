import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";

/** フォルダの名前を変える */
export type RenameFolderOp = { kind: "renameFolder"; folderId: string; name: string };

export const renameFolder: OpSpec<RenameFolderOp, null> = {
  key: (op) => op.folderId,
  merge: (previous, next) => (previous.folderId === next.folderId ? next : null),
  applyLocally: async (tx, op) => {
    await tx.run("update folders set name = ? where id = ?", [op.name, op.folderId]);
  },
  send: async (op, { client }) => {
    check(
      await client.PATCH("/folders/{id}", {
        params: { path: { id: op.folderId } },
        body: { name: op.name },
      }),
    );
    return {};
  },
  undo: async (op, { api, write, signal }) => {
    const folder = check(await api.client(signal).GET("/folders")).items.find(
      (item) => item.id === op.folderId,
    );
    await write(async (tx) => {
      if (folder === undefined) {
        // sendo でもう消えている。入っていたフィードもフォルダなしに戻す（sendo と同じ決まり）
        await tx.run("delete from folders where id = ?", [op.folderId]);
        await tx.run("update feeds set folder_id = null where folder_id = ?", [op.folderId]);
      } else {
        await tx.run("update folders set name = ? where id = ?", [folder.name, folder.id]);
      }
    });
  },
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};
