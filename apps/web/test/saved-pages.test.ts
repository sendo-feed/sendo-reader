// 一覧（saved-pages.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import type { SavedPage } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test } from "vitest";
import { SavedPageList, savePage } from "../src/lib/manage/saved-pages.svelte";

/**
 * 保存したページの一覧（lib/manage/saved-pages.svelte.ts）。画面の部品（components/SavedPages.svelte）と同じく、
 * 出したら watch し、知らせで読み直し、保存・外すを呼ぶ。読み直しの答えの順はテストから決める
 */

function page(id: string): SavedPage {
  return { id, url: `https://example.com/${id}` } as SavedPage;
}

/** 手元の DB を真似る偽の窓口。読み直し（listSavedPages）は、テストが答えるまで返さない */
function fakeReader() {
  const reads: { resolve: (pages: SavedPage[]) => void; reject: (error: unknown) => void }[] = [];
  const listeners = new Set<(tables: Set<string>) => void>();
  const saved: string[] = [];
  const unsaved: string[] = [];
  let failWrite: Error | null = null;
  const client = {
    listSavedPages: (withArticles: boolean) => {
      expect(withArticles).toBe(true);
      return new Promise<SavedPage[]>((resolve, reject) => reads.push({ resolve, reject }));
    },
    onChange: (listener: (tables: Set<string>) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    savePage: async (url: string) => {
      if (failWrite !== null) throw failWrite;
      saved.push(url);
    },
    unsavePage: async (id: string) => {
      if (failWrite !== null) throw failWrite;
      unsaved.push(id);
    },
  } as unknown as ReaderClient;
  return {
    reader: { client },
    reads,
    saved,
    unsaved,
    listeners,
    changed(...tables: string[]) {
      for (const listener of listeners) listener(new Set(tables));
    },
    failWith(error: Error | null) {
      failWrite = error;
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("SavedPageList", () => {
  test("出したら読み、保存したページか記事の表が変わったら読み直す。ほかの表では読み直さない", async () => {
    const fake = fakeReader();
    const list = new SavedPageList(fake.reader);
    list.watch(() => {});
    expect(fake.reads).toHaveLength(1);
    fake.reads[0]?.resolve([page("a")]);
    await flush();
    expect(list.pages.map((item) => item.id)).toEqual(["a"]);

    fake.changed("feeds");
    expect(fake.reads).toHaveLength(1);
    fake.changed("savedPages");
    fake.changed("articles");
    expect(fake.reads).toHaveLength(3);
  });

  test("重なった読み直しは、あとに頼んだ答えだけを出す（先の答えが遅れて届いても戻さない）", async () => {
    const fake = fakeReader();
    const list = new SavedPageList(fake.reader);
    list.watch(() => {});
    fake.changed("savedPages");
    fake.reads[1]?.resolve([page("new")]);
    await flush();
    fake.reads[0]?.resolve([page("old")]);
    await flush();
    expect(list.pages.map((item) => item.id)).toEqual(["new"]);
  });

  test("読めなかったら知らせ、一覧は前のまま。古い読み直しの失敗は知らせない", async () => {
    const fake = fakeReader();
    const list = new SavedPageList(fake.reader);
    let failed = 0;
    list.watch(() => {
      failed += 1;
    });
    fake.reads[0]?.resolve([page("a")]);
    await flush();
    fake.changed("savedPages");
    fake.changed("savedPages");
    fake.reads[1]?.reject(new Error("古い"));
    await flush();
    expect(failed).toBe(0);
    fake.reads[2]?.reject(new Error("読めない"));
    await flush();
    expect(failed).toBe(1);
    expect(list.pages.map((item) => item.id)).toEqual(["a"]);
  });

  test("止めたら知らせを外し、止める前に頼んだ読み直しの答えも出さない", async () => {
    const fake = fakeReader();
    const list = new SavedPageList(fake.reader);
    let failed = 0;
    const stop = list.watch(() => {
      failed += 1;
    });
    stop();
    expect(fake.listeners.size).toBe(0);
    fake.reads[0]?.resolve([page("a")]);
    await flush();
    expect(list.pages).toEqual([]);
    expect(failed).toBe(0);
  });

  test("保存と外すは窓口に頼み、失敗はそのまま投げる", async () => {
    const fake = fakeReader();
    const list = new SavedPageList(fake.reader);
    await list.save("https://example.com/x");
    await list.remove(page("a"));
    expect(fake.saved).toEqual(["https://example.com/x"]);
    expect(fake.unsaved).toEqual(["a"]);

    const error = new Error("書けない");
    fake.failWith(error);
    await expect(list.save("https://example.com/y")).rejects.toBe(error);
    await expect(list.remove(page("b"))).rejects.toBe(error);
  });
});

describe("savePage", () => {
  test("ブックマークレットの追加（routes/Add.svelte）から保存する。失敗は投げる", async () => {
    const fake = fakeReader();
    await savePage(fake.reader, "https://example.com/z");
    expect(fake.saved).toEqual(["https://example.com/z"]);
    const error = new Error("書けない");
    fake.failWith(error);
    await expect(savePage(fake.reader, "https://example.com/w")).rejects.toBe(error);
  });
});
