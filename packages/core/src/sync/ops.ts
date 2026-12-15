import type { ApiError, SendoApi } from "../api/client";
import type { Executor } from "../db/database";
import { getSetting, setSetting } from "../db/settings";
import type { Table } from "../models";
import type { MarkReadScope } from "./operations/mark-read";
import { type AfterSend, check, type RejectionNotice, type SendResult } from "./operations/spec";
import { type Operation, specOf } from "./operations/table";

/**
 * 手元にすぐ反映して、あとで sendo に送る操作の窓口（docs/decisions/local-first.md、sendo の sync.md）。
 *
 * 操作ごとの「鍵・まとめ方・手元への反映・送り方・戻し方・知らせる表」は operations/ の操作ごとのファイルにあり、
 * operations/table.ts の表で種類から引く（操作を足すときに直す場所も、そこの先頭のコメント）。ここは
 * 表を引いて呼ぶだけで、kind で分けない。ほかに、フォルダの ID の付け替えなど、操作をまたぐ
 * 道具を持つ。積む・まとめる・送るのは queue.ts、差分同期（取り込み）は pull.ts。
 */
export type { MarkReadScope } from "./operations/mark-read";
export { dropWorkspaceReadOverlay } from "./operations/mark-workspace-read";
export type { ArticleTagState } from "./operations/set-article-tag";
export type { AfterSend, RejectionNotice, SendResult } from "./operations/spec";
export {
  isWorkspaceOperation,
  type Operation,
  WORKSPACE_KINDS,
  type WorkspaceOperation,
} from "./operations/table";

/**
 * フォルダの ID の形（小文字の UUID）。手元で作るフォルダの ID は reader が決め、そのまま sendo に
 * 送る（sendo の POST /folders は、クライアントが決めた ID を受ける）。オフラインで作っても、
 * sendo に届いたあとも、同じ ID で使える
 */
export const FOLDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const FOLDER_ID_REMAPS_KEY = "local.folderIdRemaps";

/**
 * 手元で作ったフォルダの ID から、まとめた先（sendo にあった、同じ名前のフォルダ）の ID への対応
 */
export async function getFolderIdRemaps(db: Executor): Promise<Record<string, string>> {
  const raw = await getSetting(db, FOLDER_ID_REMAPS_KEY);
  return raw === null ? {} : (JSON.parse(raw) as Record<string, string>);
}

/** 同じものへの操作をまとめるときの鍵 */
export function keyOf(op: Operation): string {
  return knownSpecOf(op).key(op);
}

/**
 * 列の最後にある同じ鍵の操作に、新しい操作をまとめられるならまとめた操作を返す。
 * 種類が違えばまとめない。同じ種類なら、その種類の決まり（OpSpec の merge）に従う
 */
export function merge(previous: Operation, next: Operation): Operation | null {
  if (previous.kind !== next.kind) return null;
  return specOf(next)?.merge?.(previous as typeof next, next) ?? null;
}

/** 操作を手元の DB に当てる。同期で届いた行の上に、まだ送り終えていない操作を重ねるときにも使う */
export async function applyLocally(tx: Executor, op: Operation, pendingId?: number): Promise<void> {
  // 表にない kind（新しい版のタブが積んだもの）は、手元に重ねない（operations/table.ts）
  await specOf(op)?.applyLocally(tx, op, pendingId);
}

/** まとめて既読の範囲を、articles の条件にする */
export function scopeCondition(scope: MarkReadScope): [string, string[]] {
  if ("feedId" in scope) return ["feed_id = ?", [scope.feedId]];
  if ("folderId" in scope) {
    return ["feed_id in (select id from feeds where folder_id = ?)", [scope.folderId]];
  }
  return ["1 = 1", []];
}

/** sendo の今のデフォルトのワークスペースの ID（GET /workspaces）。デフォルトの印の付いた項目がなければ null */
export async function readWorkspaceDefault(
  api: SendoApi,
  signal?: AbortSignal,
): Promise<string | null> {
  const { items } = check(await api.client(signal).GET("/workspaces"));
  return items.find((workspace) => workspace.isDefault === true)?.id ?? null;
}

/** 操作を sendo に送る。失敗したら ApiError を投げる。signal で中断する（ログアウトなど） */
export async function send(api: SendoApi, op: Operation, signal: AbortSignal): Promise<SendResult> {
  // 表にない kind は送れない。ApiError ではない失敗で、同期をこの行で止める（operations/table.ts）
  return knownSpecOf(op).send(op, { api, client: api.client(signal), signal });
}

/**
 * sendo が受け付けなかった（やり直しても変わらない）操作の、手元への反映を戻す。
 * 戻す先は sendo の今の状態にする。通信が要るものは、ここで読み直す。
 *
 * 戻し方が決まっていないもの（sendo が状態を変えずに断ったので、次の差分にも載らないもの）は、
 * 次の同期で最初から取り直す（手元の行は、取り直し終えるまで残す）。
 */
export async function undo(
  api: SendoApi,
  op: Operation,
  error: ApiError,
  write: (fn: (tx: Executor) => Promise<void>) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  await knownSpecOf(op).undo(op, { api, error, write, signal });
}

/**
 * sendo が受け付けたあと、操作の行を消すのと同じトランザクションで手元に書く。
 * 表にない kind は送れない（send が先に投げる）ので、ここには来ない
 */
export function afterSend(
  tx: Executor,
  op: Operation,
  sent: SendResult,
  pending: { id: number; rev: number },
): Promise<AfterSend> {
  return knownSpecOf(op).afterSend(tx, op, sent, pending);
}

/** sendo が受け付けたあとに、変わったと知らせる表 */
export function sentTablesOf(op: Operation): readonly Table[] {
  return knownSpecOf(op).sentTables;
}

/** 断られたとき、応答だけで手元を戻せるなら、戻す書き込み。戻せないなら null（undo を呼ぶ） */
export function undoByResponse(
  op: Operation,
  error: ApiError,
): ((tx: Executor) => Promise<void>) | null {
  return knownSpecOf(op).undoByResponse(op, error);
}

/** 断られて戻したあとに、変わったと知らせる表 */
export function rejectedTablesOf(op: Operation): readonly Table[] {
  return knownSpecOf(op).rejectedTables;
}

/** 断られたことを、同期の様子のどの失敗として画面に出すか。出さないか、表にない kind なら null */
export function rejectionNoticeOf(op: Operation): RejectionNotice | null {
  return specOf(op)?.rejectionNotice ?? null;
}

/** 表にある kind の決まり。表にない kind なら、ApiError ではない失敗を投げる */
function knownSpecOf<O extends Operation>(op: O) {
  const spec = specOf(op);
  if (spec === undefined) throw new Error(`この版の reader が知らない操作です: ${String(op.kind)}`);
  return spec;
}

export async function remapFolderId(tx: Executor, from: string, to: string): Promise<void> {
  if (from === to) return;
  // 画面がまとめる前の ID を持ったままでも使えるよう、付け替えを覚えておく（代表のタブが替わっても残る）
  const remaps = await getFolderIdRemaps(tx);
  remaps[from] = to;
  await setSetting(tx, FOLDER_ID_REMAPS_KEY, JSON.stringify(remaps));
  // 同期ですでに届いていれば、まとめる前のほうを消す
  await tx.run("delete from folders where id = ? and exists (select 1 from folders where id = ?)", [
    from,
    to,
  ]);
  await tx.run("update folders set id = ? where id = ?", [to, from]);
  await tx.run("update feeds set folder_id = ? where folder_id = ?", [to, from]);
  await tx.run(
    `update pending_ops set payload = json_set(payload, '$.folderId', ?1),
       key = case key when ?2 then ?1 else key end
     where json_extract(payload, '$.folderId') = ?2`,
    [to, from],
  );
  await tx.run(
    `update pending_ops set payload = json_set(payload, '$.scope.folderId', ?1),
       key = case key when ?2 then ?1 else key end
     where json_extract(payload, '$.scope.folderId') = ?2`,
    [to, from],
  );
}

/**
 * 操作を捨てずに残し、あとで送り直す失敗（届かない、サーバーの不具合、セッションが切れた、版が合わないと
 * 断られた、名乗ったユーザーと違うと断られた）。版が合わないときと、ユーザーが違うときは、sendo は何も
 * 書き込んでいないので、そろえばそのまま送れる（docs/decisions/local-first.md の 6・7）。user_mismatch は、
 * ほかの 409（conflict。操作を捨てる）とは別の種類にしてある（api/errors.ts）
 */
export function isRetryable(error: ApiError): boolean {
  return (
    error.kind === "network" ||
    error.kind === "server" ||
    error.kind === "unauthorized" ||
    error.kind === "api_version" ||
    error.kind === "user_mismatch"
  );
}
