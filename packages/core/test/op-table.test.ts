import { describe, expect, test } from "vitest";
import { type CreateWorkspaceOp, createWorkspace } from "../src/sync/operations/create-workspace";
import { type SetBellOp, setBell } from "../src/sync/operations/set-bell";
import type { OpSpec } from "../src/sync/operations/spec";
import type { OpTable } from "../src/sync/operations/table";
import { WORKSPACE_KINDS } from "../src/sync/ops";

// 操作の表（src/sync/operations/table.ts）の決まりを、型で守っているかを確かめる。型の検査（pnpm typecheck）は、
// 型の誤りを待つ印（ts-expect-error）を付けた行が誤りにならなければ落ちる。振る舞いは、操作ごとのテスト
// （ops.test.ts など）が確かめる

describe("操作の表の型", () => {
  test("知らせる表の項目が欠けた操作は、型で落ちる", () => {
    const { rejectedTables: _rejected, ...withoutRejected } = setBell;
    const { sentTables: _sent, ...withoutSent } = setBell;
    // @ts-expect-error 断られたときに知らせる表（rejectedTables）がない
    const missingRejected: OpSpec<SetBellOp, null> = withoutRejected;
    // @ts-expect-error 受け付けられたときに知らせる表（sentTables）がない
    const missingSent: Pick<OpTable, "setBell"> = { setBell: withoutSent };
    expect([missingRejected, missingSent]).toHaveLength(2);
  });

  test("送ったあとと、応答だけで戻すときの書き込みが欠けた操作は、型で落ちる", () => {
    const { afterSend: _after, ...withoutAfterSend } = setBell;
    const { undoByResponse: _undo, ...withoutUndoByResponse } = setBell;
    // @ts-expect-error 送ったあとの書き込み（afterSend）がない
    const missingAfterSend: Pick<OpTable, "setBell"> = { setBell: withoutAfterSend };
    // @ts-expect-error 応答だけで戻す書き込み（undoByResponse）がない
    const missingUndo: Pick<OpTable, "setBell"> = { setBell: withoutUndoByResponse };
    expect([missingAfterSend, missingUndo]).toHaveLength(2);
  });

  test("ワークスペースへの操作かどうかと、断られたときの知らせが食い違うと、型で落ちる", () => {
    const notWorkspace: OpSpec<CreateWorkspaceOp, null> = {
      ...createWorkspace,
      rejectionNotice: null,
    };
    const asWorkspace: OpSpec<SetBellOp, "workspace"> = {
      ...setBell,
      rejectionNotice: "workspace",
    };
    const workspaceWithoutNotice: Pick<OpTable, "createWorkspace"> = {
      // @ts-expect-error ワークスペースへの操作が、ワークスペースの失敗として知らせない
      createWorkspace: notWorkspace,
    };
    // @ts-expect-error ワークスペースへの操作でないものを、ワークスペースの失敗として知らせる
    const otherAsWorkspace: Pick<OpTable, "setBell"> = { setBell: asWorkspace };
    expect([workspaceWithoutNotice, otherAsWorkspace]).toHaveLength(2);
  });

  test("ワークスペースへの操作の種類は、表から作る", () => {
    expect([...WORKSPACE_KINDS].sort()).toEqual([
      "createWorkspace",
      "deleteWorkspace",
      "moveFeedToWorkspace",
      "renameWorkspace",
      "setDefaultWorkspace",
    ]);
  });
});
