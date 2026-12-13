import { ApiError } from "../../api/client";
import type { OpSpec } from "./spec";
import { check, nothingAfterSend, resync, undoByRequest } from "./spec";

/** フォルダを消す。入っていたフィードはフォルダなしになる */
export type DeleteFolderOp = { kind: "deleteFolder"; folderId: string };

export const deleteFolder: OpSpec<DeleteFolderOp, null> = {
  key: (op) => op.folderId,
  merge: null,
  applyLocally: async (tx, op) => {
    await tx.run("delete from folders where id = ?", [op.folderId]);
    await tx.run("update feeds set folder_id = null where folder_id = ?", [op.folderId]);
  },
  send: async (op, { client }) => {
    try {
      check(await client.DELETE("/folders/{id}", { params: { path: { id: op.folderId } } }));
    } catch (error) {
      // すでにない。消したかった状態になっている
      if (!(error instanceof ApiError && error.kind === "not_found")) throw error;
    }
    return {};
  },
  undo: resync,
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};
