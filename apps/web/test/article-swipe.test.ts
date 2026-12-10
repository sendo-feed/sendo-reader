// スワイプのコントローラー（article-swipe.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { afterEach, describe, expect, test } from "vitest";
import { ARTICLE_SWIPE } from "../src/lib/gestures";
import { type Point, SwipeViewLike, touchEvent } from "./article-view-parts.svelte";

/**
 * 記事の画面（ArticleView）で、指で記事を横にスワイプする動き（#605）。しきい値と判定は gestures.test.ts で
 * 確かめているので、ここは、判定を受けて記事をずらし、離したら操作するところを確かめる。部品と同じく、
 * touchstart で start を呼び、そのあとの動きは触れ始めた要素に届ける（article-view-parts.svelte.ts）
 */

/** 外へ流す・元に戻す動きが終わるのを待つ（動きの時間は 0） */
const settled = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** start から、横に dx 動かして、少し止めてから離す（はじいたことにはしない） */
function drag(view: SwipeViewLike, dx: number, start: Point = [100, 300]): EventTarget {
  const target = view.touch(start, 0);
  const [x, y] = start;
  const sign = Math.sign(dx);
  target.dispatchEvent(
    touchEvent("touchmove", [[x + sign * 15, y + 1]], [[x + sign * 15, y + 1]], 16),
  );
  target.dispatchEvent(touchEvent("touchmove", [[x + dx, y + 2]], [[x + dx, y + 2]], 200));
  return target;
}

function release(target: EventTarget, at: Point, timeStamp = 400): void {
  target.dispatchEvent(touchEvent("touchend", [], [at], timeStamp));
}

let view: SwipeViewLike;
afterEach(() => view.destroy());

describe("記事のスワイプ", () => {
  test("右へ操作するところまで動かして離したら、一覧を後ろに見せ、外へ流してから一覧に戻る", async () => {
    view = new SwipeViewLike();
    view.open("a");
    const target = drag(view, ARTICLE_SWIPE + 20);
    expect(view.swipe.dragging).toBe(true);
    expect(view.swipe.dragX).toBe(ARTICLE_SWIPE + 20);
    expect(view.calls).toEqual(["peek:true"]);

    release(target, [100 + ARTICLE_SWIPE + 20, 302]);
    expect(view.swipe.settling).toBe(true);
    await settled();
    expect(view.calls).toEqual(["peek:true", "back"]);
    expect(view.swipe.settling).toBe(false);
    expect(view.swipe.dragX).toBe(0);
    expect(view.swipe.moved).toBe(false);
  });

  test("左へ動かして離したら、外へ流して次の記事に移り、次の記事を反対の側から入れる", async () => {
    view = new SwipeViewLike();
    view.open("a");
    view.stepTo = "b";
    const target = drag(view, -(ARTICLE_SWIPE + 20));
    release(target, [100 - ARTICLE_SWIPE - 20, 302]);
    await settled();
    expect(view.calls).toEqual(["step:1"]);
    expect(view.articleId).toBe("b");
    expect(view.swipe.dragX).toBe(0);
    expect(view.swipe.settling).toBe(false);
  });

  test("操作するところの手前で離したら、何もせず元の位置に戻す", async () => {
    view = new SwipeViewLike();
    view.open("a");
    const target = drag(view, ARTICLE_SWIPE - 1);
    release(target, [100 + ARTICLE_SWIPE - 1, 302]);
    await settled();
    expect(view.calls).toEqual(["peek:true", "peek:false"]);
    expect(view.swipe.dragX).toBe(0);
    expect(view.swipe.settling).toBe(false);
  });

  test("保存を割り当てた向きでは、記事を少しだけ動かして空いたところに印を出し、離したら切り替えて戻す", async () => {
    view = new SwipeViewLike();
    view.swipes = { articleLeft: "star", articleRight: "open" };
    view.open("a");
    const target = drag(view, -300);
    expect(view.swipe.swipeHint).toBe("star");
    // 開いたまま行う操作は、これより先へ動かさない
    expect(view.swipe.dragX).toBe(-112);
    release(target, [-200, 302]);
    await settled();
    expect(view.calls).toEqual(["star"]);
    expect(view.swipe.swipeHint).toBeNull();
    expect(view.swipe.dragX).toBe(0);
  });

  test("元のサイトを割り当てた向きでは、離したイベントの中で開く。リンクのない記事では何もしない", async () => {
    view = new SwipeViewLike();
    view.swipes = { articleLeft: "none", articleRight: "open" };
    view.open("a");
    let target = drag(view, 150);
    expect(view.swipe.swipeHint).toBe("open");
    release(target, [250, 302]);
    expect(view.calls).toEqual(["openOriginal"]);
    await settled();

    view.link = null;
    target = drag(view, 150);
    // 割り当てのない向きと同じく、手ごたえだけ
    expect(view.swipe.dragX).toBe(0);
    release(target, [250, 302]);
    await settled();
    expect(view.calls).toEqual(["openOriginal"]);
  });

  test("一覧を持たない記事の画面では、次・前の記事へ移らない", async () => {
    view = new SwipeViewLike();
    view.standalone = true;
    view.open("a");
    const target = drag(view, -150);
    expect(view.swipe.dragging).toBe(false);
    release(target, [-50, 302]);
    await settled();
    expect(view.calls).toEqual([]);
  });

  test("外へ流している間に記事が替わったら、スワイプの操作はやめて元の位置に置く", async () => {
    view = new SwipeViewLike();
    view.open("a");
    const target = drag(view, -150);
    release(target, [-50, 302]);
    // キーボードで次の記事に移った
    view.open("c");
    await settled();
    expect(view.calls).toEqual([]);
    expect(view.swipe.dragX).toBe(0);
    expect(view.swipe.settling).toBe(false);
  });

  test("動かしている途中で記事が替わったら、元の位置に戻し、古い本文の指はもう受けない", async () => {
    view = new SwipeViewLike();
    view.open("a");
    const target = drag(view, 150);
    view.open("b");
    await settled();
    expect(view.swipe.dragX).toBe(0);
    expect(view.calls).toEqual(["peek:true", "peek:false"]);
    release(target, [250, 302]);
    await settled();
    expect(view.calls).toEqual(["peek:true", "peek:false"]);
  });

  test("縦に読み進める動きと、文字を選んでいる間と、始めてはいけない所からの指では、記事を動かさない", async () => {
    view = new SwipeViewLike();
    view.open("a");
    let target = view.touch([100, 300]);
    const move = touchEvent("touchmove", [[104, 360]], [[104, 360]], 16);
    target.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(false);
    release(target, [104, 400]);

    view.selecting = true;
    target = drag(view, 150);
    expect(view.swipe.dragging).toBe(false);
    release(target, [250, 302]);
    view.selecting = false;

    view.canStart = false;
    target = drag(view, 150);
    expect(view.swipe.dragging).toBe(false);
    release(target, [250, 302]);
    await settled();
    expect(view.calls).toEqual([]);
    expect(view.swipe.dragX).toBe(0);
  });

  test("離したあとの動きの間に触れても、次のスワイプは受けない", async () => {
    view = new SwipeViewLike();
    view.open("a");
    view.stepTo = "b";
    let target = drag(view, -150);
    release(target, [-50, 302]);
    expect(view.swipe.settling).toBe(true);
    target = drag(view, 150);
    expect(view.swipe.dragging).toBe(false);
    release(target, [250, 302]);
    await settled();
    expect(view.calls).toEqual(["step:1"]);
    expect(view.swipe.settling).toBe(false);
  });

  test("2 本目の指が触れたら、動かしていた記事を元に戻す", async () => {
    view = new SwipeViewLike();
    view.open("a");
    drag(view, 150);
    view.swipe.start({
      touches: [
        { clientX: 250, clientY: 302, identifier: 0 },
        { clientX: 50, clientY: 302, identifier: 1 },
      ],
      changedTouches: [{ clientX: 50, clientY: 302, identifier: 1 }],
      timeStamp: 300,
      target: new EventTarget(),
      preventDefault: () => {},
    });
    await settled();
    expect(view.swipe.dragX).toBe(0);
    expect(view.calls).toEqual(["peek:true", "peek:false"]);
  });
});
