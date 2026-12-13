import { type ApiError, errorFromBody, type SendoApi } from "../../api/client";
import type { Executor } from "../../db/database";
import { requestResync } from "../../db/synced";
import type { ArticleTag, Bell, SavedPage, Table } from "../../models";

/**
 * 操作ごとのファイル（このディレクトリ）が持つ、1 つの操作の決まりの形と、その間で使う道具。
 * 操作の一覧と表は table.ts、表を引いて呼ぶ窓口は ../ops.ts。
 *
 * 項目はどれも省けない（省くと型の検査で落ちる）。何もしない操作も、noLocalChange、nothingAfterSend、
 * undoByRequest、[] などをはっきり書く。送る順と行の扱いは ../queue.ts が受け持ち、操作ごとに違うことは
 * ここの項目に書く（queue.ts で kind を見て分けない）。
 */

/**
 * 1 つの操作の決まり。O はその操作の型（Operation のうち、kind が 1 つのもの）、N は rejectionNotice
 * （操作のファイルでは書く。table.ts が、ワークスペースへの操作かどうかと合っているかを型で確かめる）
 */
export interface OpSpec<
  O extends { kind: string },
  N extends RejectionNotice | null = RejectionNotice | null,
> {
  /** 同じものへの操作をまとめるときの鍵（手元の DB の pending_ops.key に入る） */
  key: (op: O) => string;
  /**
   * 列の最後にある同じ鍵・同じ種類の操作に、新しい操作をまとめられるならまとめた操作を返す。
   * まとめない操作は null（まとめるのは、上書きしても意味が変わらないものだけ）
   */
  merge: ((previous: O, next: O) => O | null) | null;
  /**
   * 操作を手元の DB に当てる。同期で届いた行の上に、まだ送り終えていない操作を重ねるときにも使う
   * （pendingId はそのときの、この操作の行の ID）
   */
  applyLocally: (tx: Executor, op: O, pendingId?: number) => Promise<void>;
  /** 操作を sendo に送る。失敗したら ApiError を投げる */
  send: (op: O, context: SendContext) => Promise<SendResult>;
  /**
   * sendo が受け付けなかった（やり直しても変わらない）操作の、手元への反映を戻す。
   * 戻す先は sendo の今の状態にする。通信が要るものは、ここで読み直す
   */
  undo: (op: O, context: UndoContext) => Promise<void>;
  /**
   * sendo が受け付けたあと、操作の行を消すのと同じトランザクションで手元に書く（sendo が返した行を置く、など）。
   * pending はこの操作の行（ID と、送り始めたときの rev）
   */
  afterSend: (
    tx: Executor,
    op: O,
    sent: SendResult,
    pending: { id: number; rev: number },
  ) => Promise<AfterSend>;
  /** sendo が受け付けたあとに、変わったと知らせる表 */
  sentTables: readonly Table[];
  /**
   * 断られたとき、応答だけで手元を戻せるなら、戻す書き込みを返す。返したら undo を呼ばず、この書き込みを
   * 操作の行を消すのと同じトランザクションで行う（読み直しに失敗しても、断られた操作を送り直さない）。
   * 応答だけで戻せないなら null を返す（undo を呼ぶ）
   */
  undoByResponse: (op: O, error: ApiError) => ((tx: Executor) => Promise<void>) | null;
  /** 断られて戻したあとに、変わったと知らせる表 */
  rejectedTables: readonly Table[];
  /**
   * 断られたことを、同期の様子（../scheduler.ts の SyncStatus）のどの失敗として画面に出すか。出さないなら null。
   * ワークスペースへの操作は "workspace"（table.ts の型で決まる）
   */
  rejectionNotice: N;
}

/** 断られたことを出す、同期の様子の失敗（workspace は workspaceError、savedPage は savedPageError） */
export type RejectionNotice = "workspace" | "savedPage";

/** afterSend の結果 */
export interface AfterSend {
  /** 操作の行を、afterSend の中で書き換えて残した（queue.ts は消さない） */
  keptRow?: true;
  /** 見えていたワークスペースを消した（workspaces の表を知らせる） */
  workspacesChanged?: boolean;
}

export interface SendContext {
  api: SendoApi;
  client: ReturnType<SendoApi["client"]>;
  signal: AbortSignal;
}

export interface UndoContext {
  api: SendoApi;
  error: ApiError;
  write: (fn: (tx: Executor) => Promise<void>) => Promise<void>;
  signal: AbortSignal;
}

/** 送った結果。手元で作ったフォルダを、sendo にあった同じ名前のフォルダにまとめたら remap を返す */
export type SendResult = {
  remap?: { from: string; to: string };
  savedPage?: SavedPage;
  /** 付けたベル（sendo に同じ組のベルがもうあったら、その ID のベル） */
  bell?: Bell;
  /** 手で付け外しした記事のタグ（sendo の今の行） */
  articleTag?: ArticleTag;
};

/** 受け付けられたあとに、手元に書くことのない操作の afterSend */
export async function nothingAfterSend(): Promise<AfterSend> {
  return {};
}

/** 応答だけでは戻せない操作の undoByResponse（いつも undo を呼ぶ） */
export function undoByRequest(): null {
  return null;
}

/** 手元の行を書き換えない操作の applyLocally（操作キューの行を、手元の見え方が重ねて読む） */
export async function noLocalChange(): Promise<void> {}

/**
 * 戻し方が決まっていない操作の undo（sendo が状態を変えずに断ったので、次の差分にも載らないもの）。
 * 次の同期で最初から取り直す（手元の行は、取り直し終えるまで残す）
 */
export async function resync(_op: unknown, { write }: UndoContext): Promise<void> {
  await write(requestResync);
}

/** 手元の行を書き換えていない操作の undo。操作が消えれば、sendo の状態に戻る */
export async function nothingToUndo(): Promise<void> {}

/** 型付きのクライアント（api/typed-client.ts）の結果から、成功ならデータを返し、失敗なら ApiError を投げる */
export function check<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (result.response.ok && result.data !== undefined) return result.data;
  if (result.response.ok) return undefined as T;
  throw errorFromBody(result.response.status, result.error);
}
