import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createPositionWriter } from "../src/lib/list/position-writer";

/** にせものの window。beforeunload を聞いているリスナーを持つ */
function setup() {
  const listeners = new Set<() => void>();
  let writes = 0;
  const writer = createPositionWriter(() => writes++, {
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
  });
  const unload = () => {
    for (const listener of [...listeners]) listener();
  };
  return { writer, listeners, unload, writes: () => writes };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test("動いてから 250ms 動かなければ書き、beforeunload を聞くのをやめる", () => {
  const { writer, listeners, writes } = setup();
  writer.moved();
  vi.advanceTimersByTime(249);
  writer.moved();
  vi.advanceTimersByTime(249);
  expect(writes()).toBe(0);
  expect(listeners.size).toBe(1);
  vi.advanceTimersByTime(1);
  expect(writes()).toBe(1);
  expect(listeners.size).toBe(0);
});

test("待っている間に読み込み直されたら、そのときに 1 回だけ書く", () => {
  const { writer, listeners, unload, writes } = setup();
  writer.moved();
  vi.advanceTimersByTime(100);
  unload();
  expect(writes()).toBe(1);
  expect(listeners.size).toBe(0);
  // タイマーは止めてあるので、あとから書き直さない
  vi.advanceTimersByTime(1000);
  expect(writes()).toBe(1);
});

test("待っていないときは beforeunload を聞かない", () => {
  const { listeners, writes } = setup();
  expect(listeners.size).toBe(0);
  expect(writes()).toBe(0);
});

test("ほかの道で書いて待つのをやめたら、タイマーでも読み込み直しでも書かない", () => {
  const { writer, listeners, unload, writes } = setup();
  writer.moved();
  writer.cancel();
  expect(listeners.size).toBe(0);
  unload();
  vi.advanceTimersByTime(1000);
  expect(writes()).toBe(0);
});
