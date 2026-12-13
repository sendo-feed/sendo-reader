import { errorFromBody, type SendoApi } from "../../api/client";
import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";

/** フォルダを作る。ID は reader が決めた小文字の UUID（../ops.ts の FOLDER_ID_PATTERN） */
export type CreateFolderOp = { kind: "createFolder"; folderId: string; name: string; at: number };

export const createFolder: OpSpec<CreateFolderOp, null> = {
  key: (op) => op.folderId,
  merge: null,
  applyLocally: async (tx, op) => {
    await tx.run(
      "insert into folders (id, name, created_at) values (?, ?, ?) on conflict (id) do nothing",
      [op.folderId, op.name, op.at],
    );
  },
  send: async (op, { api, client, signal }) => {
    // 手元で決めた ID で作る。201 は作った、200 は同じ ID のフォルダがもうある（前に送って
    // 応答だけ失った）。どちらも手元の ID のまま使える（名前がほかの端末で変わっていれば、
    // その変更は同期で届く）
    const { error, response } = await client.POST("/folders", {
      body: { id: op.folderId, name: op.name },
    });
    if (response.ok) return {};
    const failure = errorFromBody(response.status, error);
    if (failure.code === "folder_exists") {
      // 同じ名前の別のフォルダがある（別の端末で作った）。それにまとめる
      const existing = await findFolderByName(api, op.name, signal);
      if (existing !== null) return { remap: { from: op.folderId, to: existing } };
    }
    // その ID は使えない（folder_id_taken：消したフォルダか、ほかの人のフォルダが使っている）
    // など。受け付けられなかった操作として、手元からも消す（undo）
    throw failure;
  },
  undo: async (op, { write }) => {
    // sendo にはないフォルダ。手元からも消す
    await write(async (tx) => {
      await tx.run("delete from folders where id = ?", [op.folderId]);
      await tx.run("update feeds set folder_id = null where folder_id = ?", [op.folderId]);
    });
  },
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["folders", "feeds", "articles"],
  rejectionNotice: null,
};

async function findFolderByName(
  api: SendoApi,
  name: string,
  signal: AbortSignal,
): Promise<string | null> {
  const { items } = check(await api.client(signal).GET("/folders"));
  return items.find((item) => item.name === name)?.id ?? null;
}
