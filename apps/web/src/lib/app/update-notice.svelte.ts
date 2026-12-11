import type { AppUpdateNotice } from "./app-update";

/** 新しい版の知らせ。Dismiss の状態は画面のメモリーにだけ持つ（docs/decisions/ui.md の 5） */
class UpdateNotice {
  visible = $state<AppUpdateNotice | null>(null);

  show(notice: AppUpdateNotice | null): void {
    this.visible = notice;
  }

  dismiss(): void {
    this.visible = null;
  }
}

export const updateNotice = new UpdateNotice();

/** 画面の上に出す知らせ（1 つだけ出す） */
export type TopNotice = "leaveStalled" | "versionMismatch" | "apiVersion";

/**
 * どの知らせを出すか（docs/decisions/ui.md の 5）。画面の上には、このタブがいま使えないことを言う知らせを
 * 先に、なければ sendo に送れないことを言う知らせ（apiVersion）を出す。新しい版の知らせ（画面の下）は、
 * 送れないことを言う知らせとは一緒に出し、このタブが使えないことを言う知らせの間と、読み込み直すと消える
 * ものを出している画面では出さない
 */
export function selectNotice(state: {
  leaveStalled: boolean;
  versionMismatch: boolean;
  apiVersion: boolean;
  update: AppUpdateNotice | null;
  canReload: boolean;
}): { top: TopNotice | null; update: AppUpdateNotice | null } {
  const top = state.leaveStalled
    ? "leaveStalled"
    : state.versionMismatch
      ? "versionMismatch"
      : state.apiVersion
        ? "apiVersion"
        : null;
  const blocked = top !== null && top !== "apiVersion";
  return { top, update: blocked || !state.canReload ? null : state.update };
}

/** ホーム画面のアプリとして開いているか（iOS の Safari は navigator.standalone で分かる） */
export function isStandalone(): boolean {
  return (
    matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}
