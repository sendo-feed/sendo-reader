import { ApiError } from "@sendo-reader/core";
import { describe, expect, test, vi } from "vitest";
import { AdminEntry, type WakeEvents } from "../src/lib/admin-entry.svelte";

class FakeWake {
  #handlers: { online: () => void; visible: () => void } | null = null;
  readonly events: WakeEvents = (handlers) => {
    this.#handlers = handlers;
    return () => {
      this.#handlers = null;
    };
  };
  fire(): void {
    this.#handlers?.online();
  }
  front(): void {
    this.#handlers?.visible();
  }
  get listeners(): number {
    return this.#handlers === null ? 0 : 1;
  }
}

/** 呼ばれるたびに、テストが答えを決める問い合わせ */
function controllableAsk() {
  const calls: {
    signal: AbortSignal;
    resolve: (value: boolean) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const ask = (signal: AbortSignal) =>
    new Promise<boolean>((resolve, reject) => calls.push({ signal, resolve, reject }));
  return { ask, calls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("System の画面の入口", () => {
  test("答えを待つ間は出さず、管理者なら出す。管理者でなければ出さない", async () => {
    const { ask, calls } = controllableAsk();
    const entry = new AdminEntry(ask, new FakeWake().events);
    const stop = entry.start();
    expect(calls).toHaveLength(1);
    expect(entry.visible).toBe(false);
    calls[0]?.resolve(true);
    await settle();
    expect(entry.visible).toBe(true);
    stop();

    const other = new AdminEntry(async () => false, new FakeWake().events);
    other.start();
    await settle();
    expect(other.visible).toBe(false);
  });

  test("聞けなければ出さず、つながったら聞き直す。答えを受け取れたあとは、つながっても聞き直さない", async () => {
    const online = new FakeWake();
    const { ask, calls } = controllableAsk();
    const entry = new AdminEntry(ask, online.events);
    const stop = entry.start();
    calls[0]?.reject(new ApiError("network", "届かない"));
    await settle();
    expect(entry.visible).toBe(false);

    online.fire();
    expect(calls).toHaveLength(2);
    // 聞いている途中に、もう一度つながっても重ねない
    online.fire();
    expect(calls).toHaveLength(2);
    calls[1]?.resolve(true);
    await settle();
    expect(entry.visible).toBe(true);

    online.fire();
    expect(calls).toHaveLength(2);
    stop();
  });

  test("画面が前に出たら聞き直し、管理者でなくなっていたら消す。聞いている途中なら重ねない", async () => {
    const wake = new FakeWake();
    const { ask, calls } = controllableAsk();
    const entry = new AdminEntry(ask, wake.events);
    const stop = entry.start();
    wake.front();
    expect(calls).toHaveLength(1);
    calls[0]?.resolve(true);
    await settle();
    expect(entry.visible).toBe(true);

    wake.front();
    expect(calls).toHaveLength(2);
    // 答えを待つ間は、前の答えのまま
    expect(entry.visible).toBe(true);
    calls[1]?.resolve(false);
    await settle();
    expect(entry.visible).toBe(false);
    stop();
  });

  test("ユーザーが替わったら（start し直す）、前の答えを捨てて聞き直し、遅れた前の答えは使わない", async () => {
    const online = new FakeWake();
    const { ask, calls } = controllableAsk();
    const entry = new AdminEntry(ask, online.events);
    const stopFirst = entry.start();
    calls[0]?.resolve(true);
    await settle();
    expect(entry.visible).toBe(true);

    // 前のユーザーの 2 回目の問い合わせが遅れている間に、ユーザーが替わる
    stopFirst();
    expect(entry.visible).toBe(false);
    const stopSecond = entry.start();
    expect(calls).toHaveLength(2);
    expect(entry.visible).toBe(false);
    calls[1]?.resolve(false);
    await settle();
    expect(entry.visible).toBe(false);
    stopSecond();
    expect(online.listeners).toBe(0);
  });

  test("止めたら、聞いている途中の問い合わせを中断し、あとから届いた答えも使わない", async () => {
    const online = new FakeWake();
    const { ask, calls } = controllableAsk();
    const entry = new AdminEntry(ask, online.events);
    const stop = entry.start();
    stop();
    expect(calls[0]?.signal.aborted).toBe(true);
    calls[0]?.resolve(true);
    await settle();
    expect(entry.visible).toBe(false);
    online.fire();
    expect(calls).toHaveLength(1);
  });

  test("中断された問い合わせの失敗では、聞き直しの印を付けない", async () => {
    const online = new FakeWake();
    const ask = vi.fn(
      (signal: AbortSignal) =>
        new Promise<boolean>((_, reject) =>
          signal.addEventListener("abort", () => reject(new ApiError("network", "中断した"))),
        ),
    );
    const entry = new AdminEntry(ask, online.events);
    const stopFirst = entry.start();
    stopFirst();
    await settle();
    const stopSecond = entry.start();
    expect(ask).toHaveBeenCalledTimes(2);
    online.fire();
    expect(ask).toHaveBeenCalledTimes(2);
    stopSecond();
  });
});
