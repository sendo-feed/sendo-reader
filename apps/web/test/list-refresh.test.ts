// 引いて更新のコントローラー（list-refresh.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PULL_REFRESH } from "../src/lib/gestures";
import { REFRESH_SYNC_TIMEOUT_MS } from "../src/lib/list/list-refresh.svelte";
import { ListRefreshLike } from "./list-refresh-parts.svelte";

/**
 * 一覧の先頭で下に引いて更新する（#606 で ArticleList.svelte から分けた）。部品と同じく、一覧の欄に付けた
 * attach に、触れる → 動かす → 離す を届けて始める。引いた長さのしきい値は gestures.test.ts で確かめている。
 * 引いた長さは指より少し遅れて付いてくるので、しきい値を超えるだけ大きく引く
 */
const FAR = Math.ceil(PULL_REFRESH / 0.6) + 20;

/** 同期の答え（届くまで待たせる） */
function sync() {
  let finish: (() => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  let calls = 0;
  const client = {
    syncNow: () => {
      calls += 1;
      return new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    },
  };
  return {
    client,
    calls: () => calls,
    finish: () => finish?.(),
    fail: (error: Error) => fail?.(error),
  };
}

let view: ListRefreshLike;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  view.destroy();
  vi.useRealTimers();
});

describe("引いて更新", () => {
  test("引いたら手元をすぐ読み直し、同期が届いたら、もう一度読み直して終える", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.pull(FAR);
    expect(view.refresh.refreshing).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.reloads).toBe(1);
    expect(synced.calls()).toBe(1);

    synced.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.reloads).toBe(2);
    expect(view.refresh.refreshing).toBe(false);
  });

  test("同期が 8 秒で終わらなくても、8 秒で手元を読み直して更新を終える（止まらない）", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(REFRESH_SYNC_TIMEOUT_MS - 1);
    expect(view.refresh.refreshing).toBe(true);
    expect(view.reloads).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(view.reloads).toBe(2);
    expect(view.refresh.refreshing).toBe(false);

    // 終えたあとは、もう一度引ける
    view.pull(FAR);
    expect(view.refresh.refreshing).toBe(true);
    expect(synced.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(synced.calls()).toBe(2);
  });

  test("同期が失敗しても、手元を読み直して終える", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    synced.fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(view.reloads).toBe(2);
    expect(view.refresh.refreshing).toBe(false);
  });

  test("同期を待っている間に読み進めたら、2 回目は読み直さない（位置を先頭に戻さない）", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    view.top = false;
    synced.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.reloads).toBe(1);
    expect(view.refresh.refreshing).toBe(false);
  });

  test("同期を待っている間に別の一覧に移ったら、2 回目は読み直さない（移った先を巻き込まない）", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    view.generation += 1;
    synced.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.reloads).toBe(1);
  });

  test("手元を読み直せなかったら、同期せずに終える。やり直せば、もう一度引ける", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.failNext = new Error("db gone");
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.refresh.refreshing).toBe(false);
    expect(synced.calls()).toBe(0);

    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    expect(synced.calls()).toBe(1);
  });

  test("更新している間に、もう一度引いても、重ねて更新しない", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.reloads).toBe(1);
    expect(synced.calls()).toBe(1);
  });

  test("しきい値に届かずに離したら、更新しない。引いた長さは 0 に戻る", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.pull(Math.floor(PULL_REFRESH / 0.6) - 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.refresh.refreshing).toBe(false);
    expect(view.refresh.pull).toBe(0);
    expect(view.reloads).toBe(0);
  });

  test("一覧が先頭になければ、引いても更新しない", async () => {
    const synced = sync();
    view = new ListRefreshLike(synced.client);
    view.top = false;
    view.pull(FAR);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.reloads).toBe(0);
  });
});
