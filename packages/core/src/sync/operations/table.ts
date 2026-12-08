import { type CreateFolderOp, createFolder } from "./create-folder";
import { type CreateWorkspaceOp, createWorkspace } from "./create-workspace";
import { type DeleteFolderOp, deleteFolder } from "./delete-folder";
import { type DeleteWorkspaceOp, deleteWorkspace } from "./delete-workspace";
import { type MarkReadOp, markRead } from "./mark-read";
import { type MarkWorkspaceReadOp, markWorkspaceRead } from "./mark-workspace-read";
import { type MoveFeedOp, moveFeed } from "./move-feed";
import { type MoveFeedToWorkspaceOp, moveFeedToWorkspace } from "./move-feed-to-workspace";
import { type RecordActivityOp, recordActivity } from "./record-activity";
import { type RecordArticleOpensOp, recordArticleOpens } from "./record-article-opens";
import { type RenameFeedOp, renameFeed } from "./rename-feed";
import { type RenameFolderOp, renameFolder } from "./rename-folder";
import { type RenameWorkspaceOp, renameWorkspace } from "./rename-workspace";
import { type SetArticleStateOp, setArticleState } from "./set-article-state";
import { type SetArticleTagOp, setArticleTag } from "./set-article-tag";
import { type SetBellOp, setBell } from "./set-bell";
import { type SetDefaultWorkspaceOp, setDefaultWorkspace } from "./set-default-workspace";
import { type SetFeedAutoTaggingOp, setFeedAutoTagging } from "./set-feed-auto-tagging";
import { type SetSavedPageOp, setSavedPage } from "./set-saved-page";
import { type SetSettingsOp, setSettings } from "./set-settings";
import type { OpSpec } from "./spec";
import { type UnsubscribeOp, unsubscribe } from "./unsubscribe";

/**
 * 手元にすぐ反映して、あとで sendo に送る操作の一覧と、操作ごとの決まりの表
 * （docs/decisions/local-first.md、sendo の sync.md）。
 *
 * 1 つの操作は、このディレクトリの 1 つのファイルに置く。そのファイルが、操作の型（手元の DB の
 * pending_ops.payload に積む JSON の形）と、OpSpec（spec.ts）の項目を持つ：重ねる鍵（key）、まとめ方
 * （merge）、手元への反映（applyLocally）、送り方（send）、断られたときの戻し方（undo）。ここでは
 * kind で分けない。表を引いて呼ぶのは ../ops.ts、積む・まとめる・送る順は ../queue.ts。
 *
 * どの操作も、何度送っても同じ結果になる（冪等）ようにする。送ったかどうか分からないままやり直しても
 * 壊れない。
 *
 * 操作を足すときに直す場所：
 * 1. このディレクトリに、操作のファイルを足す（型と OpSpec）
 * 2. このファイルの Operation に型を、OP_TABLE に項目を足す。どちらかだけだと型の検査で落ちる
 * 3. ワークスペースへの操作なら、WorkspaceOperation と WORKSPACE_KINDS にも足す（どちらかだけだと
 *    型の検査で落ちる。同期の頼み方と、断られたときに知らせる表が変わる）
 * 4. 積む側（../../reader/ の書き込みのファイルのメソッドと、../../reader.ts の 1 行の窓口）を足し、
 *    断られたときに知らせる表（../queue.ts の push の changed）を見直す
 *
 * 表にない kind の行に出会うことがある。版の違うタブが混ざると（docs/decisions/local-first.md の 5）、
 * 手元の DB は共有され、新しい版のタブが足した kind の操作を、古い版のタブが代表になって読む（kind を
 * 足すだけではスキーマの版は上がらない）。そのときは、手元に重ね直す（applyLocally）ときは何もせず、
 * 送る（send）ときは同期をその行で止める（ApiError ではない失敗を投げる。行も、あとの操作も残し、送る
 * 順を入れ替えない）。新しい版に読み込み直したタブが代表になれば送られる。
 *
 * 前の版で積んだ操作が、手元の DB に残ったまま新しい版で送られる。操作の型（JSON の形）と kind の
 * 名前は変えない。形を変えたくなったら、新しい kind を足し、古い kind は読めるまま残す
 * （recordArticleOpens のように）。前の版の行を送るテストは test/pending-op-rows.test.ts。
 */
export type Operation =
  | SetArticleStateOp
  | MarkReadOp
  | MarkWorkspaceReadOp
  | CreateFolderOp
  | RenameFolderOp
  | DeleteFolderOp
  | MoveFeedOp
  | RenameFeedOp
  | SetFeedAutoTaggingOp
  | WorkspaceOperation
  | UnsubscribeOp
  | SetSavedPageOp
  | SetBellOp
  | RecordArticleOpensOp
  | RecordActivityOp
  | SetArticleTagOp
  | SetSettingsOp;

/** ワークスペースへの操作 */
export type WorkspaceOperation =
  | CreateWorkspaceOp
  | RenameWorkspaceOp
  | SetDefaultWorkspaceOp
  | DeleteWorkspaceOp
  | MoveFeedToWorkspaceOp;

const WORKSPACE_KINDS: Record<WorkspaceOperation["kind"], true> = {
  createWorkspace: true,
  renameWorkspace: true,
  setDefaultWorkspace: true,
  deleteWorkspace: true,
  moveFeedToWorkspace: true,
};

export function isWorkspaceOperation(op: Operation): op is WorkspaceOperation {
  return Object.hasOwn(WORKSPACE_KINDS, op.kind);
}

/** 種類ごとの決まりの表。Operation のどの種類にも、ちょうど 1 つの項目がある */
type OpTable = { [K in Operation["kind"]]: OpSpec<Extract<Operation, { kind: K }>> };

const OP_TABLE: OpTable = {
  setArticleState,
  markRead,
  markWorkspaceRead,
  createFolder,
  renameFolder,
  deleteFolder,
  moveFeed,
  renameFeed,
  setFeedAutoTagging,
  createWorkspace,
  renameWorkspace,
  setDefaultWorkspace,
  deleteWorkspace,
  moveFeedToWorkspace,
  unsubscribe,
  setSavedPage,
  setBell,
  recordArticleOpens,
  recordActivity,
  setArticleTag,
  setSettings,
};

/**
 * 操作の種類の決まりを引く。表にない kind（新しい版のタブが積んだもの）なら undefined
 */
export function specOf<O extends Operation>(op: O): OpSpec<O> | undefined {
  if (!Object.hasOwn(OP_TABLE, op.kind)) return undefined;
  // 表の型は種類ごとに対応しているが、TypeScript は op.kind から引いた項目を O に結び付けられない
  return OP_TABLE[op.kind] as unknown as OpSpec<O>;
}
