import { type ApiError, errorFromBody, type SendoApi } from "../../api/client";
import type { Executor } from "../../db/database";
import { requestResync } from "../../db/synced";
import type { ArticleTag, Bell, SavedPage } from "../../models";

/**
 * 操作ごとのファイル（このディレクトリ）が持つ、1 つの操作の決まりの形と、その間で使う道具。
 * 操作の一覧と表は table.ts、表を引いて呼ぶ窓口は ../ops.ts。
 */

/** 1 つの操作の決まり。O はその操作の型（Operation のうち、kind が 1 つのもの） */
export interface OpSpec<O extends { kind: string }> {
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
