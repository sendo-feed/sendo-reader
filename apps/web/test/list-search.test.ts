// 検索のコントローラー（list-search.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import type { Bell } from "@sendo-reader/core";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SEARCH_DELAY_MS } from "../src/lib/list/list-search.svelte";
import { ListSearchLike } from "./list-search-parts.svelte";

// errors.ts が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * 一覧の検索の入力と、探す言葉のベル（#606 で ArticleList.svelte から分けた）。部品と同じく、初期化の中で
 * connect し、入力に打つ（input）・画面を替える（search が替わる）・ベルを押す（toggleBell）の順で呼ぶ
 */

function client(bells: Bell[] = []) {
  const calls: string[] = [];
  let stored = bells;
  const fake = {
    onChange: () => () => {},
    listBells: async () => {
      calls.push("listBells");
      return stored;
    },
    setWordBell: async (words: string, on: boolean) => {
      calls.push(`setWordBell:${words}:${on}`);
      stored = on
        ? [
            {
              id: "b",
              subscriptionId: null,
              createdAt: 0,
              feedId: null,
              words,
              matchKey: words,
            } as Bell,
          ]
        : [];
    },
  };
  return { fake, calls };
}

let view: ListSearchLike;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  view.destroy();
  vi.useRealTimers();
});

describe("探す言葉を打つ", () => {
  test("打っている途中では探さず、打ち終えて少し待ってから、最後の言葉で 1 回だけ探す", () => {
    view = new ListSearchLike(client().fake);
    view.type("r");
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    view.type("ru");
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    view.type("rust");
    expect(view.searches).toEqual([]);
    // 入力にある言葉は、探す前から打った値
    expect(view.controller.typed).toBe("rust");

    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    expect(view.searches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(view.searches).toEqual(["rust"]);

    vi.advanceTimersByTime(SEARCH_DELAY_MS * 5);
    expect(view.searches).toEqual(["rust"]);
  });

  test("空にしても、待ってから空の言葉で探す（空の検索の画面に戻る）", () => {
    view = new ListSearchLike(client().fake);
    view.navigate("rust");
    view.type("");
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    expect(view.searches).toEqual([""]);
  });

  test("待っている間に検索の画面を離れたら、探さない（移った先から検索の画面に引き戻さない）", () => {
    view = new ListSearchLike(client().fake);
    view.type("rust");
    view.navigate(null);
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 2);
    expect(view.searches).toEqual([]);
  });

  test("待っている間に部品を閉じたら、探さない", () => {
    view = new ListSearchLike(client().fake);
    view.type("rust");
    view.destroy();
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 2);
    expect(view.searches).toEqual([]);
  });

  test("探す言葉が別の画面から替わったら（戻る・進む）、入力にある言葉もそれにそろう", () => {
    view = new ListSearchLike(client().fake);
    view.type("rus");
    view.navigate("go");
    expect(view.controller.typed).toBe("go");
  });
});

describe("探す言葉のベル", () => {
  test("言葉が空なら、ベルを出さない", () => {
    view = new ListSearchLike(client().fake);
    expect(view.controller.bell).toBeNull();
    view.type("   ");
    expect(view.controller.bell).toBeNull();
  });

  test("打ってすぐ押したら、待っている検索を先に流し、入力にある言葉に付ける。待っていた検索は二度は流さない", async () => {
    const { fake, calls } = client();
    view = new ListSearchLike(fake);
    view.type("rust");
    const toggled = view.controller.toggleBell();
    expect(view.searches).toEqual(["rust"]);
    // 押したらすぐ出す（手元の DB への書き込みを待たない）
    flushSync();
    expect(view.controller.bell?.on).toBe(true);
    await toggled;
    expect(calls).toContain("setWordBell:rust:true");

    vi.advanceTimersByTime(SEARCH_DELAY_MS * 2);
    expect(view.searches).toEqual(["rust"]);
  });

  test("言葉が上限を超えるなら、積まずに理由を出す。入力が替わったら、理由を消す", async () => {
    const { fake, calls } = client();
    view = new ListSearchLike(fake);
    view.navigate("a b c d e f g h i");
    await view.controller.toggleBell();
    flushSync();
    expect(view.controller.shownError).not.toBeNull();
    expect(calls.some((call) => call.startsWith("setWordBell"))).toBe(false);

    view.type("a b");
    expect(view.controller.shownError).toBeNull();
  });

  test("付けられなかったら、理由を出し、見込みを手元の DB の状態に戻す", async () => {
    const { fake } = client();
    fake.setWordBell = async () => {
      throw new Error("worker gone");
    };
    view = new ListSearchLike(fake);
    view.navigate("rust");
    await view.controller.toggleBell();
    await vi.runAllTimersAsync();
    flushSync();
    expect(view.controller.shownError).not.toBeNull();
    expect(view.controller.bell?.on).toBe(false);
  });

  test("検索の画面にいる間、探す言葉が替わっても、ベルを読み直さない（ログインし直したら読み直す）", async () => {
    const { fake, calls } = client();
    view = new ListSearchLike(fake);
    await vi.runAllTimersAsync();
    view.navigate("rust");
    view.navigate("go");
    await vi.runAllTimersAsync();
    expect(calls.filter((call) => call === "listBells")).toHaveLength(1);

    view.userId = "u2";
    flushSync();
    await vi.runAllTimersAsync();
    expect(calls.filter((call) => call === "listBells")).toHaveLength(2);
  });

  test("検索の画面でなければ、ベルを読まない", async () => {
    const { fake, calls } = client();
    view = new ListSearchLike(fake);
    view.navigate(null);
    view.userId = "u2";
    flushSync();
    await vi.runAllTimersAsync();
    expect(calls.filter((call) => call === "listBells")).toHaveLength(1);
  });
});
