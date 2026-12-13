import { toArticleTag } from "../../api/sync-contract";
import { putArticleTag, removeManualArticleTag } from "../../db/tags";
import type { OpSpec } from "./spec";
import { check, noLocalChange, nothingToUndo, undoByRequest } from "./spec";

/** 記事のタグへの手の操作。on／off は手で付ける／外す、auto は手直しを取り消す */
export type ArticleTagState = "on" | "off" | "auto";

/**
 * 記事のタグを手で付ける（on）／外す（off）／手直しを取り消して自動に戻す（auto）
 * （docs/decisions/tags.md の 3）。手元の行は書き換えず、手元の見え方（db/tags.ts）が、組ごとに
 * 最後に積んだ操作を、届いた行の上に重ねて読む
 */
export type SetArticleTagOp = {
  kind: "setArticleTag";
  articleId: string;
  tagId: string;
  state: ArticleTagState;
};

export const setArticleTag: OpSpec<SetArticleTagOp, null> = {
  key: (op) => `${op.articleId} ${op.tagId}`,
  // 次が手の付け外し（PUT で状態をそのまま送る）なら、次だけにまとめてよい。
  // 次が取り消しならまとめない。付けてから取り消したのを取り消すだけにすると、sendo に自動で
  // 付いていた行が残り、付いていないものとして見せる決まり（tags.md の 3）と食い違う
  merge: (previous, next) => {
    const same = previous.articleId === next.articleId && previous.tagId === next.tagId;
    return same && next.state !== "auto" ? next : null;
  },
  applyLocally: noLocalChange,
  send: async (op, { client }) => {
    const path = { id: op.articleId, tagId: op.tagId };
    if (op.state === "auto") {
      // 手直しのない組は、sendo が何も変えずに 204 を返す（何度送っても同じ）
      check(await client.DELETE("/articles/{id}/tags/{tagId}", { params: { path } }));
      return {};
    }
    const data = check(
      await client.PUT("/articles/{id}/tags/{tagId}", {
        params: { path },
        body: { on: op.state === "on" },
      }),
    );
    return { articleTag: toArticleTag(data?.articleTag) };
  },
  undo: nothingToUndo,
  // 操作を外すと重ねるものがなくなるので、次の同期を待たずに、手元の行を sendo の状態にする
  // （docs/decisions/tags.md の 3）。取り消しの応答には中身がないので、手で付け外しした行だけを消す
  // （自動の行は、送る前に届いた sendo の今の状態）
  afterSend: async (tx, op, sent) => {
    if (sent.articleTag !== undefined) await putArticleTag(tx, sent.articleTag);
    else await removeManualArticleTag(tx, op.articleId, op.tagId);
    return {};
  },
  sentTables: ["tags"],
  undoByResponse: undoByRequest,
  rejectedTables: ["tags"],
  rejectionNotice: null,
};
