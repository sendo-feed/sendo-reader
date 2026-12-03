/**
 * Dashboard の範囲（docs/decisions/dashboard.md の 3）。Dashboard の画面と、サイドバーの Dashboard の入口の印
 * （docs/decisions/dashboard-issues.md の 7）が使う。印はサイドバーと一緒に静的に読み込むので、Dashboard の画面だけ
 * が使うもの（dashboard.ts）と分ける
 */

/** 範囲（3）。読まない範囲（none・missing・tooMany）は、文だけを出す */
export type DashboardScope =
  | { kind: "all" }
  | { kind: "ids"; ids: readonly string[] }
  /** 0 件選択 */
  | { kind: "none" }
  /** 選んだワークスペースがすべて手元の一覧から消えた */
  | { kind: "missing" }
  /** 送る ID が多すぎる */
  | { kind: "tooMany" };

/** 1 回で渡せるワークスペースの数（sendo の activity.md の 8） */
export const MAX_SCOPE_WORKSPACES = 100;

/**
 * タブの選択を、手元のワークスペースの一覧で絞って、範囲にする（3）。範囲がまだ決まっていない（引き継いだ選択を
 * 照らす前）なら null、同期で手元の一覧を読み直している間の一時の状態なら keep（前の範囲のまま）
 */
export function resolveScope(input: {
  /** タブの選択（undefined は All） */
  selected: readonly string[] | undefined;
  /** 引き継いだ選択を、まだ照らしていない */
  inherited: boolean;
  /** 手元のワークスペースの一覧を読み終えている */
  ready: boolean;
  workspaces: readonly { id: string }[];
}): DashboardScope | "keep" | null {
  if (input.selected === undefined) return { kind: "all" };
  if (input.inherited) return null;
  if (!input.ready) return "keep";
  if (input.selected.length === 0) return { kind: "none" };
  const known = new Set(input.workspaces.map((workspace) => workspace.id));
  const ids = [...new Set(input.selected.filter((id) => known.has(id)))].sort();
  if (ids.length === 0) return { kind: "missing" };
  if (ids.length > MAX_SCOPE_WORKSPACES) return { kind: "tooMany" };
  return { kind: "ids", ids };
}

/** 範囲を比べる鍵（中身が同じなら同じ） */
export function scopeKey(scope: DashboardScope | null): string {
  return JSON.stringify(scope);
}
