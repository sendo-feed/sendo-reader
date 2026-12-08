import { ApiError } from "../../api/client";
import { toBell } from "../../api/sync-contract";
import type { BellTarget } from "../../bells";
import type { OpSpec } from "./spec";
import { check, noLocalChange, nothingToUndo } from "./spec";

/**
 * ベルを付ける ／ 外す（sendo の docs/decisions/notifications.md の 1〜7）。ベルは購読と言葉の組で、
 * 購読だけのベルは words が null、言葉だけのベルは feedId が null。付けるときの bellId は、この端末が
 * 決めた小文字の UUID（オフラインで付けて外しても、外す相手を指せる）。外すときは、押したときに
 * 手元に見えていたベルの ID と、そのベルの組。at は付けた時刻（送るまで手元に見せる作った時刻）
 */
export type SetBellOp = { kind: "setBell"; bellId: string; on: boolean; at: number } & BellTarget;

export const setBell: OpSpec<SetBellOp> = {
  // 購読と言葉の組。購読だけの組はフィードの ID（前の版の setFeedBell と同じ鍵）
  key: (op) => `${op.feedId ?? ""}${op.words === null ? "" : ` ${op.words.matchKey}`}`,
  // まとめない。付けてすぐ外したのを外すだけにすると、ほかの端末が同じ組に付けた、まだ取り込んで
  // いないベルが sendo に残る（付ければ sendo のベルの ID が返り、外す操作をそれに付け替えられる）
  merge: null,
  // 操作キューの行を、手元に見えるベル（db/bells.ts）が重ねて読む。届いた行は上書きしない
  applyLocally: noLocalChange,
  send: async (op, { client }) => {
    if (op.on) {
      // 201 は付けた、200 は同じ組のベルがもうある（ほかの端末で付けた、前に送って応答だけ
      // 失った）。どちらも応答のベルを正とする
      const data = check(
        await client.POST("/bells", {
          body: {
            id: op.bellId,
            ...(op.feedId === null ? {} : { feedId: op.feedId }),
            ...(op.words === null ? {} : { words: op.words.words }),
          },
        }),
      );
      return { bell: toBell(data?.bell) };
    }
    try {
      check(await client.DELETE("/bells/{id}", { params: { path: { id: op.bellId } } }));
    } catch (error) {
      // 付ける前に外した（sendo にない ID）。外したかった状態になっている
      if (!(error instanceof ApiError && error.kind === "not_found")) throw error;
    }
    return {};
  },
  undo: nothingToUndo,
};
