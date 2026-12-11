import { describe, expect, test } from "vitest";
import { PendingRestore } from "../src/lib/list/list-end-space";

/**
 * 一覧の終わりの余白が付く前に戻して、端で止まった位置を、余白が付いてから戻し直す
 * （docs/decisions/ui.md の 1）。余白が付くまでの間の、利用者の操作や画面の替わりと重なったとき
 */
function setup(max: number[]) {
  let top = 0;
  let valid = true;
  const calls: number[] = [];
  // 付いているスクロールのリスナーの数も数える（待ち終えたら外れているか）
  const events = new (class extends EventTarget {
    listeners = 0;
    override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
      this.listeners += 1;
      super.addEventListener(...args);
    }
    override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>) {
      this.listeners -= 1;
      super.removeEventListener(...args);
    }
  })();
  const pending = new PendingRestore(() => top, events);
  // 一覧の端（余白が付くたびに伸びる）で止まる。届いたら true
  const retry = () => {
    const limit = max.shift() ?? Number.POSITIVE_INFINITY;
    top = Math.min(1000, limit);
    calls.push(top);
    return top >= 1000;
  };
  return {
    pending,
    calls,
    events,
    hold: () => pending.hold(retry, () => valid),
    /** 利用者が動かした（スクロールの知らせが来る） */
    move: (to: number) => {
      top = to;
      events.dispatchEvent(new Event("scroll"));
    },
    invalidate: () => {
      valid = false;
    },
    stop: (limit: number) => {
      top = limit;
    },
  };
}

describe("PendingRestore", () => {
  test("端で止まったままなら、余白が付いたときに戻し直す。届いたら、それ以上は戻さない", () => {
    const { pending, calls, hold, stop } = setup([1000]);
    stop(800);
    hold();
    pending.settle();
    expect(calls).toEqual([1000]);
    pending.settle();
    expect(calls).toEqual([1000]);
  });

  test("戻し直しても、まだ届かなければ、次に余白を測り直したときにもう一度戻す", () => {
    const { pending, calls, hold, stop } = setup([900, 1000]);
    stop(800);
    hold();
    pending.settle();
    pending.settle();
    pending.settle();
    expect(calls).toEqual([900, 1000]);
  });

  test("余白が付く前に利用者が動かしていたら、戻さない", () => {
    const { pending, calls, hold, move, stop } = setup([1000]);
    stop(800);
    hold();
    move(600);
    pending.settle();
    expect(calls).toEqual([]);
  });

  test("余白が付く前に、利用者が離れてから端へ戻ってきていても、戻さない", () => {
    // 離れている間は、余白を測り直さない（settle が呼ばれない）
    const { pending, calls, hold, move, stop } = setup([1000]);
    stop(800);
    hold();
    move(600);
    move(800);
    pending.settle();
    expect(calls).toEqual([]);
  });

  test("端で止まった位置のままのスクロールの知らせ（戻したときのもの）では、捨てない", () => {
    const { pending, calls, hold, move, stop } = setup([1000]);
    stop(800);
    hold();
    move(800);
    pending.settle();
    expect(calls).toEqual([1000]);
  });

  test("1px に満たない位置の違いは、動かしたとみなさない", () => {
    const { pending, calls, hold, move, stop } = setup([1000]);
    stop(800);
    hold();
    move(800.5);
    pending.settle();
    expect(calls).toEqual([1000]);
  });

  test("一覧や画面が替わっていたら（valid が false）、戻さない", () => {
    const { pending, calls, hold, invalidate, stop } = setup([1000]);
    stop(800);
    hold();
    invalidate();
    pending.settle();
    expect(calls).toEqual([]);
  });

  test("clear したら、戻さない（次の restore が始まった）", () => {
    const { pending, calls, hold, stop } = setup([1000]);
    stop(800);
    hold();
    pending.clear();
    pending.settle();
    expect(calls).toEqual([]);
  });

  test("ちょうど 1px 動いたら、動かしたとみなして戻さない", () => {
    const { pending, calls, hold, move, stop } = setup([1000]);
    stop(800);
    hold();
    move(801);
    pending.settle();
    expect(calls).toEqual([]);
  });

  test("戻し直して届いたら、スクロールのリスナーを外す。clear のあとも外れている", () => {
    const first = setup([1000]);
    first.stop(800);
    first.hold();
    expect(first.events.listeners).toBe(1);
    first.pending.settle();
    expect(first.events.listeners).toBe(0);

    const second = setup([1000]);
    second.stop(800);
    second.hold();
    second.pending.clear();
    second.pending.clear();
    expect(second.events.listeners).toBe(0);
  });

  test("戻し直してまだ届かないとき、戻し直したスクロールの知らせがあとから届いても、捨てない", () => {
    const { pending, calls, events, hold, stop } = setup([900, 1000]);
    stop(800);
    hold();
    pending.settle();
    expect(events.listeners).toBe(1);
    // 戻し直した位置（900）のままの知らせ
    events.dispatchEvent(new Event("scroll"));
    pending.settle();
    expect(calls).toEqual([900, 1000]);
    expect(events.listeners).toBe(0);
  });
});
