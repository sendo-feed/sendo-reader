import type { Article } from "@sendo-reader/core";
import { RowSwipe } from "../gestures";
import { reducedMotion } from "../layout.svelte";
import { prefs } from "../prefs.svelte";

/** 行のスワイプで付け外しするもの */
export type RowField = "readAt" | "starredAt";

/** 行のスワイプ（`use:rowSwipe`）に渡すもの */
export interface RowSwipeOptions {
  article: Article;
  /** 操作するところまで動かして離した。その記事の既読かスターを付け外しする */
  toggle: (article: Article, field: RowField) => void;
}

/** 離したあと、行が元の位置に戻るまで（ミリ秒）。CSS の transition と揃える */
const SETTLE = 200;

/** その向き（dx が正なら右へ）のスワイプに割り当てた操作（設定で変えられる） */
function swipeAction(dx: number) {
  return dx > 0 ? prefs.value.swipes.listRight : prefs.value.swipes.listLeft;
}

/**
 * 一覧の行を、指で横にスワイプする（ArticleListRow.svelte の `use:rowSwipe`）。割り当ては設定で変えられる
 * （既定は、右でスター、左で既読・未読）。縦に動かし始めたら、一覧を動かすだけにする（行は touch-action:
 * pan-y）。しきい値と判定は gestures.ts の RowSwipe。動いている間の見た目は、行の data 属性で出す
 * （class は Svelte が書き直すため）
 */
export function rowSwipe(node: HTMLElement, options: RowSwipeOptions) {
  let current = options;
  const motion = new RowSwipe();
  /** 指で触れている間。この間の contextmenu（長く押したとき）は止める */
  let touching = false;

  /**
   * 指で長く押したときに、ブラウザが出すリンクのメニューを止める（Android の Chrome は
   * -webkit-touch-callout を見ない）。マウスの右クリックは、ブラウザの既定のメニューに任せる
   */
  function onContextMenu(event: MouseEvent) {
    const pointer = (event as PointerEvent).pointerType;
    if (touching || pointer === "touch" || pointer === "pen") event.preventDefault();
  }

  /** 離したあと、行を元の位置に戻し終えるまでの待ち */
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  function reset() {
    clearTimeout(settleTimer);
    motion.reset();
    delete node.dataset.swiping;
    delete node.dataset.armed;
    delete node.dataset.settling;
    node.style.removeProperty("--swipe");
  }

  /**
   * 指を離した。行を、なめらかに元の位置へ戻す（一瞬で戻すと、動きが硬く見える）。
   * 戻るまでは、下に出した操作（色と文字）も残し、何をしたかが分かるようにする
   */
  function settle() {
    if (node.dataset.swiping === undefined || reducedMotion()) return reset();
    motion.reset();
    node.dataset.settling = "";
    node.style.setProperty("--swipe", "0px");
    settleTimer = setTimeout(reset, SETTLE);
  }

  function onStart(event: TouchEvent) {
    // 戻している最中に触れたら、戻し終えたことにして、新しく始める
    if (node.dataset.settling !== undefined) reset();
    touching = true;
    if (!motion.start(event)) return reset();
  }

  function onMove(event: TouchEvent) {
    const move = motion.move(event);
    if (move === null || move.kind === "wait") return;
    if (move.kind === "vertical") return reset();
    if (move.began) node.dataset.swiping = "";
    const { dx } = move;
    const action = swipeAction(dx);
    // その向きに何も割り当てていなければ、行は動かさない
    if (action === "none") return reset();
    const article = current.article;
    node.dataset.swipe = action;
    node.dataset.swipeSide = dx > 0 ? "start" : "end";
    node.dataset.swipeLabel =
      action === "read"
        ? article.readAt === null
          ? "Mark as read"
          : "Mark as unread"
        : article.starredAt === null
          ? "Save"
          : "Unsave";
    node.style.setProperty("--swipe", `${dx}px`);
    if (move.armed) node.dataset.armed = "";
    else delete node.dataset.armed;
  }

  function onCancel() {
    touching = false;
    settle();
  }

  function onEnd() {
    touching = false;
    const dx = motion.end();
    const action = dx === null ? "none" : swipeAction(dx);
    if (action !== "none") {
      current.toggle(current.article, action === "read" ? "readAt" : "starredAt");
    }
    settle();
  }

  node.addEventListener("touchstart", onStart, { passive: true });
  node.addEventListener("touchmove", onMove, { passive: true });
  node.addEventListener("touchend", onEnd);
  node.addEventListener("touchcancel", onCancel);
  node.addEventListener("contextmenu", onContextMenu);
  return {
    update(next: RowSwipeOptions) {
      current = next;
    },
    destroy() {
      node.removeEventListener("touchstart", onStart);
      node.removeEventListener("touchmove", onMove);
      node.removeEventListener("touchend", onEnd);
      node.removeEventListener("touchcancel", onCancel);
      node.removeEventListener("contextmenu", onContextMenu);
      clearTimeout(settleTimer);
    },
  };
}
