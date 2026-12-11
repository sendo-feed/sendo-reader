// まとめて既読（mark-all.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { ApiError } from "@sendo-reader/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { UNDO_LIMIT } from "../src/lib/reader/mark-all.svelte";
import { article, FakeElement, feed, ReaderLike } from "./reader-parts.svelte";

/**
 * 開いている一覧のまとめて既読と、その取り消し（#607 で Reader.svelte から分けた）。Reader.svelte と同じく、
 * A で確かめの窓を開き、窓のボタン（MarkAll の run）で既読にし、知らせの Undo（MarkAll の undo）で取り消す
 * （reader-parts.svelte.ts）
 */

/** 待っている読み書きを流す（時計は止めてあるので、時計を 0 だけ進めて流す） */
const flush = () => vi.advanceTimersByTimeAsync(0);

let reader: ReaderLike;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("HTMLElement", FakeElement);
  reader = new ReaderLike();
  reader.feeds = [feed("f1"), feed("f2")];
  reader.unread = { total: 3, feeds: new Map([["f1", 3]]), folders: new Map() };
  reader.client.articles = [article("a", 3), article("b", 2), article("c", 1)];
  reader.flush();
});

afterEach(() => {
  reader.destroy();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A を押して確かめの窓を開き、Mark all as read を押す。既読にした ids を返させる */
async function markAll(ids: string[]): Promise<void> {
  reader.press("A");
  expect(reader.marks.confirmOpen).toBe(true);
  const running = reader.marks.run();
  expect(reader.marks.confirmOpen).toBe(false);
  reader.client.markAllCalls.at(-1)?.resolve(ids);
  await running;
}

describe("まとめて既読を取り消す", () => {
  test("既読にした数を知らせ、Undo で同じ記事を未読に戻す", async () => {
    await markAll(["a", "b", "c"]);
    expect(reader.client.markAllCalls[0]?.scope).toEqual({ all: true });
    expect(reader.toast.current).toEqual({
      message: "3 件を既読にしました。",
      undo: ["a", "b", "c"],
      reloadKey: null,
    });

    await reader.marks.undo();
    expect(reader.client.setReadManyCalls).toEqual([{ ids: ["a", "b", "c"], read: false }]);
    expect(reader.toast.current).toEqual({
      message: "3 件を未読に戻しました。",
      undo: null,
      reloadKey: null,
    });
    // 取り消しの知らせには Undo を出さないので、もう一度押しても何もしない
    await reader.marks.undo();
    expect(reader.client.setReadManyCalls).toHaveLength(1);
  });

  test("未読に戻せなかったら知らせる。知らせが消える前なら、やり直せない（知らせが替わる）", async () => {
    await markAll(["a"]);
    reader.client.failUndo = true;
    await reader.marks.undo();
    expect(reader.toast.current?.message).toBe("未読に戻せませんでした。");
    expect(reader.toast.current?.undo).toBeNull();
  });

  test(`${UNDO_LIMIT} 件ちょうどまでは取り消せ、1 件でも超えたら取り消しを出さない`, async () => {
    const ids = Array.from({ length: UNDO_LIMIT + 1 }, (_, i) => `x${i}`);
    await markAll(ids.slice(0, UNDO_LIMIT));
    expect(reader.toast.current?.undo).toHaveLength(UNDO_LIMIT);

    await markAll(ids);
    expect(reader.toast.current).toEqual({
      message: `${UNDO_LIMIT + 1} 件を既読にしました。`,
      undo: null,
      reloadKey: null,
    });
  });

  test("取り消せる知らせは 10 秒で消え、消えたあとは取り消せない", async () => {
    await markAll(["a"]);
    await vi.advanceTimersByTimeAsync(10_000 - 1);
    expect(reader.toast.current?.undo).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reader.toast.current).toBeNull();
    await reader.marks.undo();
    expect(reader.client.setReadManyCalls).toEqual([]);
  });

  test("一覧の終わりから既読にしたら、書き終えてから一覧を読み直し、取り消したあとも読み直す", async () => {
    await reader.show();
    expect(reader.next?.label).toBe("Mark all as read");
    reader.next?.go();
    reader.client.markAllCalls[0]?.resolve(["a", "b", "c"]);
    await flush();
    expect(reader.reloads).toBe(1);
    expect(reader.toast.current?.reloadKey).toBe(reader.queryKey);

    await reader.marks.undo();
    expect(reader.reloads).toBe(2);
  });

  test("一覧の終わりから既読にして、取り消す前に別の一覧に移ったら、取り消しても移った先を読み直さない", async () => {
    await reader.show();
    reader.next?.go();
    reader.client.markAllCalls[0]?.resolve(["a", "b", "c"]);
    await flush();
    expect(reader.reloads).toBe(1);

    reader.view = { kind: "starred" };
    reader.flush();
    await reader.show();
    await reader.marks.undo();
    expect(reader.client.setReadManyCalls).toHaveLength(1);
    expect(reader.reloads).toBe(1);
  });
});

describe("ワークスペースが替わったとき", () => {
  test("既読にしている間に替わったら、前の範囲の結果を知らせない", async () => {
    reader.press("A");
    const running = reader.marks.run();
    reader.workspaceIds = ["w1"];
    reader.flush();
    reader.client.markAllCalls[0]?.resolve(["a"]);
    await running;
    expect(reader.toast.current).toBeNull();
  });

  test("替わったら、確かめの窓と取り消しの知らせを閉じる", async () => {
    await markAll(["a"]);
    reader.press("A");
    expect(reader.marks.confirmOpen).toBe(true);
    reader.workspaceIds = ["w1"];
    reader.flush();
    expect(reader.marks.confirmOpen).toBe(false);
    expect(reader.toast.current).toBeNull();
  });

  test("ワークスペースを選んでいるときは、その範囲の購読だけを、同期の位置を添えて既読にする。追いついていなければ知らせる", async () => {
    reader.workspaceIds = ["w1"];
    reader.workspaceReadCursor = "cursor-1";
    reader.feeds = [
      { ...feed("f1"), subscriptionId: "s1" },
      { ...feed("f2"), subscriptionId: "s2" },
    ];
    reader.view = { kind: "feed", id: "f1" };
    reader.flush();
    reader.press("A");
    const running = reader.marks.run({ publishedBefore: 1000 });
    expect(reader.client.markAllCalls[0]?.options).toEqual({
      publishedBefore: 1000,
      workspaceIds: ["w1"],
      subscriptionIds: ["s1"],
      expectedCursor: "cursor-1",
    });
    reader.client.markAllCalls[0]?.reject(
      new ApiError("conflict", "not yet", 409, "sync_incomplete"),
    );
    await running;
    expect(reader.toast.current?.message).toBe("同期が完了してから既読にしてください。");
  });

  test("未読のない一覧では、A を押しても確かめの窓を開かない", () => {
    reader.unread = { total: 0, feeds: new Map(), folders: new Map() };
    reader.flush();
    reader.press("A");
    expect(reader.marks.confirmOpen).toBe(false);
  });
});
