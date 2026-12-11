// 記事とフィードの間の移動（reader-moves.svelte.ts）は $derived などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { article, FakeElement, feed, ReaderLike } from "./reader-parts.svelte";

/**
 * 記事とフィードの間の移動（#607 で Reader.svelte から分けた）。Reader.svelte と同じく、キーを表で引いて
 * ReaderMoves の操作を呼ぶ（reader-parts.svelte.ts）
 */

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let reader: ReaderLike;

beforeEach(() => {
  vi.stubGlobal("HTMLElement", FakeElement);
  reader = new ReaderLike();
});

afterEach(() => {
  reader.destroy();
  vi.unstubAllGlobals();
});

describe("次の記事（j）", () => {
  test("開いている記事の次の記事を開く", async () => {
    reader.client.articles = [article("a", 3), article("b", 2), article("c", 1)];
    await reader.show();
    reader.articleId = "a";
    reader.press("j");
    await flush();
    expect(reader.opened).toEqual(["b"]);
    expect(reader.list.cursorId).toBe("b");
  });

  test("一覧の最後の記事で押しても、続きがなければ何もしない（開いている記事も選んでいる記事も替えない）", async () => {
    reader.client.articles = [article("a", 3), article("b", 2), article("c", 1)];
    await reader.show();
    reader.articleId = "c";
    reader.list.cursorId = "c";
    const listed = reader.client.listed.length;

    reader.press("j");
    await flush();
    expect(reader.opened).toEqual([]);
    expect(reader.articleId).toBe("c");
    expect(reader.list.cursorId).toBe("c");
    // 続きがないと分かっているので、読みにも行かない
    expect(reader.client.listed).toHaveLength(listed);
  });

  test("読んだ分の最後の記事で押したら、続きを読んでから次の記事を開く", async () => {
    // 1 回に読む 50 件ちょうどで、続きがあるかもしれない
    reader.client.articles = Array.from({ length: 51 }, (_, i) => article(`a${i}`, 100 - i));
    await reader.show();
    expect(reader.list.articles).toHaveLength(50);
    expect(reader.list.hasMore).toBe(true);
    reader.articleId = "a49";

    reader.press("j");
    await flush();
    expect(reader.client.listed.at(-1)?.after?.id).toBe("a49");
    expect(reader.opened).toEqual(["a50"]);

    // 続きの最後でもう一度押しても、もう続きはないので何もしない
    reader.press("j");
    await flush();
    expect(reader.opened).toEqual(["a50"]);
  });

  test("記事を開いていないときは、選んでいる記事の次を開く。選んでいなければ先頭を開く", async () => {
    reader.client.articles = [article("a", 2), article("b", 1)];
    await reader.show();
    reader.press("j");
    await flush();
    expect(reader.opened).toEqual(["a"]);

    // 閉じてから押すと、選んでいる記事（いま閉じた a）の次を開く
    reader.articleId = null;
    reader.press("j");
    await flush();
    expect(reader.opened).toEqual(["a", "b"]);
  });
});

describe("次・前の未読のフィード（Shift+J、Shift+K）", () => {
  test("未読のフィードがひとつもなければ、どちらを押しても移らない", () => {
    reader.feeds = [feed("f1"), feed("f2"), feed("f3")];
    reader.view = { kind: "feed", id: "f2" };
    reader.flush();
    reader.press("J");
    reader.press("K");
    expect(reader.visited).toEqual([]);
    expect(reader.view).toEqual({ kind: "feed", id: "f2" });
  });

  test("開いているフィードのほかに未読がなければ移らない。後ろにだけあれば、Shift+K では移らない", () => {
    reader.feeds = [feed("f1"), feed("f2"), feed("f3")];
    reader.unread = { total: 4, feeds: new Map([["f2", 4]]), folders: new Map() };
    reader.view = { kind: "feed", id: "f2" };
    reader.flush();
    reader.press("J");
    expect(reader.visited).toEqual([]);

    reader.unread = { total: 5, feeds: new Map([["f3", 5]]), folders: new Map() };
    reader.flush();
    reader.press("K");
    expect(reader.visited).toEqual([]);
    reader.press("J");
    expect(reader.visited).toEqual([{ kind: "feed", id: "f3" }]);
  });

  test("左のメニューに並ぶ順（フォルダごと、そのあとにフォルダなし）で、未読のない隣を飛ばして移る", () => {
    reader.folders = [{ id: "d1", name: "Folder" }];
    // f0 はフォルダなしなので、フォルダの中の f2 より後ろに並ぶ
    reader.feeds = [feed("f0"), feed("f1", "d1"), feed("f2", "d1")];
    reader.unread = { total: 2, feeds: new Map([["f0", 2]]), folders: new Map() };
    reader.view = { kind: "feed", id: "f1" };
    reader.flush();
    reader.press("J");
    expect(reader.visited).toEqual([{ kind: "feed", id: "f0" }]);
  });

  test("フィードの一覧でないときは、Shift+J で先頭の未読のフィードへ移り、Shift+K では移らない", () => {
    reader.feeds = [feed("f1"), feed("f2")];
    reader.unread = { total: 1, feeds: new Map([["f2", 1]]), folders: new Map() };
    reader.press("K");
    expect(reader.visited).toEqual([]);
    reader.press("J");
    expect(reader.visited).toEqual([{ kind: "feed", id: "f2" }]);
  });
});

describe("一覧の終わりのボタン", () => {
  test("フィードの一覧で、次の未読のフィードがなく未読もなければ、ボタンを出さない", () => {
    reader.feeds = [feed("f1"), feed("f2")];
    reader.view = { kind: "feed", id: "f1" };
    reader.flush();
    expect(reader.next).toBeNull();
  });

  test("次の未読のフィードがあれば、未読が残っていればまとめて既読にしてから移る", () => {
    reader.feeds = [feed("f1"), feed("f2")];
    reader.unread = {
      total: 3,
      feeds: new Map([
        ["f1", 1],
        ["f2", 2],
      ]),
      folders: new Map(),
    };
    reader.view = { kind: "feed", id: "f1" };
    reader.flush();
    expect(reader.next?.label).toBe("Mark all as read, next: f2");
    reader.next?.go();
    expect(reader.client.markAllCalls.map((call) => call.scope)).toEqual([{ feedId: "f1" }]);
    expect(reader.visited).toEqual([{ kind: "feed", id: "f2" }]);
  });
});
