import type { Bell } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test } from "vitest";
import { BellList } from "../src/lib/bells.svelte";

/** 手元に見えるベル（lib/bells.svelte.ts）の、読み終えたかの印（Issues のタブが読み終えるまで行を出さないために使う） */

const BELL: Bell = {
  id: "b1",
  subscriptionId: null,
  createdAt: 0,
  feedId: null,
  words: "rust",
  matchKey: "rust",
} as Bell;

function harness() {
  const reads: { resolve: (bells: Bell[]) => void; reject: (error: unknown) => void }[] = [];
  const client = {
    onChange: () => () => {},
    listBells: () =>
      new Promise<Bell[]>((resolve, reject) => {
        reads.push({ resolve, reject });
      }),
  } as unknown as ReaderClient;
  return { list: new BellList(client), reads };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("BellList.loaded", () => {
  test("読み終えるまでは false、読み終えたら true。出し直したら false に戻る", async () => {
    const { list, reads } = harness();
    const stop = list.watch();
    expect(list.loaded).toBe(false);
    reads[0]?.resolve([BELL]);
    await flush();
    expect(list.loaded).toBe(true);
    expect(list.bells).toEqual([BELL]);
    stop();
    list.watch();
    expect(list.loaded).toBe(false);
  });

  test("読めなかったときも true にする（読み込み中のまま止まらない）", async () => {
    const { list, reads } = harness();
    list.watch();
    reads[0]?.reject(new Error("worker gone"));
    await flush();
    expect(list.loaded).toBe(true);
    expect(list.bells).toEqual([]);
  });

  test("書き込みの途中に読み終えた古い答えでは変えず、書き込みのあとの読み直しで true にする", async () => {
    const { list, reads } = harness();
    list.watch();
    let finish: () => void = () => {};
    const writing = list.change(
      () => ({ remove: [] }),
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    reads[0]?.resolve([BELL]);
    await flush();
    expect(list.loaded).toBe(false);
    finish();
    await flush();
    reads[1]?.resolve([]);
    await writing;
    expect(list.loaded).toBe(true);
  });
});
