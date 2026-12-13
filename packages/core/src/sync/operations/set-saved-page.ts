import { ApiError } from "../../api/client";
import { toSavedPage } from "../../api/sync-contract";
import { putSavedPage, removeSavedPage } from "../../db/saved-pages";
import type { SavedPage } from "../../models";
import type { OpSpec } from "./spec";
import { check, noLocalChange, nothingToUndo, undoByRequest } from "./spec";

/** あとで読むページを置く（page が null なら消す） */
export type SetSavedPageOp = { kind: "setSavedPage"; id: string; page: SavedPage | null };

export const setSavedPage: OpSpec<SetSavedPageOp, "savedPage"> = {
  key: (op) => op.id,
  merge: null,
  // 操作キューの行を visible_saved_pages が読む。同期で届いた行は上書きしない。
  applyLocally: noLocalChange,
  send: async (op, { client }) => {
    if (op.page === null) {
      check(await client.DELETE("/saved/{id}", { params: { path: { id: op.id } } }));
      return {};
    }
    const body = {
      url: op.page.url,
      ...(op.page.title === null ? {} : { title: op.page.title }),
    };
    const savedPage = toSavedPage(check(await client.PUT("/saved", { body }))?.page);
    if (savedPage.id !== op.id || savedPage.url !== op.page.url) {
      throw new ApiError("server", "sendo が別の保存ページを返しました");
    }
    return { savedPage };
  },
  undo: nothingToUndo,
  afterSend: async (tx, op, sent) => {
    if (sent.savedPage === undefined) await removeSavedPage(tx, op.id);
    else await putSavedPage(tx, sent.savedPage);
    return {};
  },
  sentTables: ["savedPages"],
  undoByResponse: undoByRequest,
  rejectedTables: ["savedPages"],
  rejectionNotice: "savedPage",
};
