import { EndPull, endPullOffset, reachedEndSpace, singleTouch } from "../gestures";
import { layout, reducedMotion } from "../layout.svelte";

/** 一覧の終わりの欄（`use:endPull`）に渡すもの */
export interface EndPullOptions {
  /** 一覧を替えるたびに替わる値（替わったら、引いた分を戻す） */
  opened: number;
  /** 読み切って、新しい記事を読み込める（読み切った後のスワイプで読み込む） */
  showNew: () => boolean;
  /** 最後の行が見出しを通り過ぎたあとも、そのまま進める距離（px） */
  extra: () => number;
  /** 新しい記事を読み込む（ArticleList の reload） */
  loadNew: () => void;
}

/**
 * 一覧の末尾で指を上に動かした分だけ、終わりの欄（footer）を引く。読み切った後のスワイプで、新しい
 * 記事を読み込む（ArticleListEnd.svelte の `use:endPull`）。しきい値と判定は gestures.ts の EndPull。
 * 読み切った指の動きがそのまま続いても開かず、末尾で始めた次のスワイプを待つ
 */
export function endPull(footer: HTMLElement, options: EndPullOptions) {
  const listNode = footer.closest<HTMLElement>(".article-list");
  if (listNode === null) return;
  let current = options;

  const motion = new EndPull();
  let scrollRoot: Element | null = null;

  function release() {
    motion.reset();
    scrollRoot = null;
    footer.removeAttribute("data-end-dragging");
    footer.style.removeProperty("--end-pull");
  }

  function onStart(event: TouchEvent) {
    release();
    const touch = singleTouch(event);
    if (touch === null) return;
    scrollRoot = layout.pageScroll ? document.scrollingElement : listNode;
    if (scrollRoot === null) return;
    const remaining = scrollRoot.scrollHeight - scrollRoot.clientHeight - scrollRoot.scrollTop;
    const canContinue =
      layout.pageScroll && current.showNew() && reachedEndSpace(remaining, current.extra());
    if (!canContinue && reducedMotion()) return;
    motion.start(touch, remaining, canContinue);
  }

  function onMove(event: TouchEvent) {
    const root = scrollRoot;
    if (!motion.active || root === null) return;
    const move = motion.move(event, () => {
      const limit = root.scrollHeight - root.clientHeight;
      return { limit, remaining: limit - root.scrollTop };
    });
    if (move.kind === "release") return release();
    if (move.kind === "wait" || reducedMotion()) return;
    footer.toggleAttribute("data-end-dragging", move.distance > 0);
    // 最初は指に付いていき、引くほど抵抗を強くする。見出しに隠れない高さまで
    footer.style.setProperty("--end-pull", `${endPullOffset(move.distance)}px`);
  }

  function onEnd() {
    const loadNew = motion.end() && current.showNew();
    release();
    if (loadNew) current.loadNew();
  }

  listNode.addEventListener("touchstart", onStart, { passive: true });
  listNode.addEventListener("touchmove", onMove, { passive: true });
  listNode.addEventListener("touchend", onEnd);
  listNode.addEventListener("touchcancel", release);
  return {
    update(next: EndPullOptions) {
      current = next;
      release();
    },
    destroy() {
      release();
      listNode.removeEventListener("touchstart", onStart);
      listNode.removeEventListener("touchmove", onMove);
      listNode.removeEventListener("touchend", onEnd);
      listNode.removeEventListener("touchcancel", release);
    },
  };
}
