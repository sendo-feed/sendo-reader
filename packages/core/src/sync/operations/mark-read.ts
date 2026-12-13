import { ApiError } from "../../api/client";
import type { OpSpec } from "./spec";
import { check, nothingAfterSend, resync, undoByRequest } from "./spec";

/** まとめて既読の範囲 */
export type MarkReadScope = { all: true } | { feedId: string } | { folderId: string };

/** まとめて既読で、1 回に ID で頼める記事の数（sendo の MarkReadRequest の ids の上限） */
export const MAX_MARK_READ_IDS = 90;

/** 範囲（すべて、購読、フォルダ）の記事をまとめて既読にする */
export type MarkReadOp = {
  kind: "markRead";
  scope: MarkReadScope;
  /**
   * 押したときに手元で未読だった記事。手元ではこれだけを既読にする（あとから届いた記事を
   * 巻き込まない。カーソルが古すぎて取り直したあとも、同じ記事を既読に重ね直せる）
   */
  articleIds: string[];
  /**
   * 押したときに、最後まで同期し終えていたカーソル（一度も終えていなければ null）。sendo には、
   * このカーソルまでに未読のまま届いた記事だけを既読にするよう頼む（sync.md の 6）
   */
  cursor: string | null;
  /**
   * articleIds のうち、カーソルの範囲に入らない記事（カーソルのあとに届いた、またはカーソルの
   * あとに手元で既読・未読を変えた）。sendo はカーソルではこれらを既読にしないので、ID で頼む
   */
  extraIds: string[];
  at: number;
};

export const markRead: OpSpec<MarkReadOp, null> = {
  key: (op) =>
    "all" in op.scope ? "all" : "feedId" in op.scope ? op.scope.feedId : op.scope.folderId,
  merge: null,
  applyLocally: async (tx, op) => {
    await tx.run(
      `update articles set read_at = ?, read_synced = 0
       where read_at is null and id in (select value from json_each(?))`,
      [op.at, JSON.stringify(op.articleIds)],
    );
  },
  send: async (op, { client }) => {
    let ids = op.extraIds;
    if (op.cursor !== null) {
      try {
        check(
          await client.POST("/articles/mark-read", { body: { ...op.scope, cursor: op.cursor } }),
        );
      } catch (error) {
        // カーソルを受け付けなかった（sendo の版が変わって読めない、など）。手元で既読にした
        // 記事をすべて ID で頼む（どちらで頼んでも、押したときに手元にあった記事だけになる）
        if (!(error instanceof ApiError && isCursorRejected(error))) throw error;
        ids = op.articleIds;
      }
    }
    // 何度送っても同じ結果になる。途中で届かなくなったら、次は最初から送り直す
    for (let i = 0; i < ids.length; i += MAX_MARK_READ_IDS) {
      check(
        await client.POST("/articles/mark-read", {
          body: { ids: ids.slice(i, i + MAX_MARK_READ_IDS) },
        }),
      );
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

/** まとめて既読のカーソルを sendo が受け付けなかった */
function isCursorRejected(error: ApiError): boolean {
  return error.kind === "cursor_invalid" || error.code === "sync_incomplete";
}
