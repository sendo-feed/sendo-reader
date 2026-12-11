// 画面の状態（list.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import type { Article, ArticleQuery } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test } from "vitest";
import { ArticleListState } from "../src/lib/list/list.svelte";

/** 開いている一覧（ArticleListState）。画面の部品を通さず、読み出しの順番を確かめる */

function article(id: string, publishedAt: number): Article {
  return {
    id,
    feedId: "feed-1",
    url: null,
    title: id,
    summary: null,
    author: null,
    thumbnailUrl: null,
    hasContent: false,
    publishedAt,
    receivedAt: publishedAt,
    readAt: null,
    starredAt: null,
    translation: null,
  };
}

/** 一覧の読み出しを、テストから好きな順に終わらせられる偽の窓口 */
function fakeClient() {
  const requests: { query: ArticleQuery; resolve: (page: Article[]) => void }[] = [];
  const client = {
    listArticles: (query: ArticleQuery) =>
      new Promise<Article[]>((resolve) => requests.push({ query, resolve })),
    getArticles: async () => [],
  } as unknown as ReaderClient;
  return { client, requests };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ArticleListState", () => {
  test("一覧を替えて読んでいる間に読み直しが重なっても、show が解けたときには替えた先の記事が入っている", async () => {
    const { client, requests } = fakeClient();
    const list = new ArticleListState(client);
    // 記事のない一覧（Saved）を開いている
    const starred = list.show({ state: "starred" });
    requests[0]?.resolve([]);
    await starred;
    expect(list.articles).toEqual([]);

    // 戻るで All に替えた。読んでいる間に、記事が変わった知らせで読み直しが始まる
    const all = [article("a", 2), article("b", 1)];
    let seen: string[] | null = null;
    const shown = list.show({}).then(() => {
      seen = list.articles.map((a) => a.id);
    });
    const refreshed = list.refresh();
    expect(requests).toHaveLength(3);

    // 先に始めた読み出し（もう古い）が先に終わる。まだ show を解かない
    requests[1]?.resolve(all);
    await flush();
    expect(seen).toBeNull();

    // あとの読み出しが終わってから解け、そのときには記事が入っている
    requests[2]?.resolve(all);
    await Promise.all([shown, refreshed]);
    expect(seen).toEqual(["a", "b"]);
  });

  test("読み出しが重ならなければ、これまでどおり読み終えたときに解ける", async () => {
    const { client, requests } = fakeClient();
    const list = new ArticleListState(client);
    const shown = list.show({});
    requests[0]?.resolve([article("a", 1)]);
    await shown;
    expect(list.articles.map((a) => a.id)).toEqual(["a"]);
    expect(list.loading).toBe(false);
  });

  describe("書けず、読み直しもできなかったとき（版の違うタブのために代表とやり取りできない、など）", () => {
    /** 一覧を出したあと、書き込みも読み出しも失敗する窓口。a は保存済みで未読、b は既読、c は未読 */
    async function failingList() {
      let failing = false;
      const write = () => Promise.reject(new Error("書けない"));
      const read = () => Promise.reject(new Error("読み直せない"));
      const client = {
        listArticles: async () =>
          failing
            ? read()
            : [
                { ...article("a", 3), starredAt: 30 },
                { ...article("b", 2), readAt: 20 },
                article("c", 1),
              ],
        getArticles: async () => (failing ? read() : []),
        setRead: write,
        setStarred: write,
        setReadMany: write,
      } as unknown as ReaderClient;
      const list = new ArticleListState(client);
      await list.show({});
      failing = true;
      return list;
    }

    test("既読・スターの切り替えは、押す前の表示に戻る（読み直しの失敗は返さない）", async () => {
      const list = await failingList();
      const a = list.find("a");
      if (a === null) throw new Error("記事がない");
      await expect(list.toggle(a, "starredAt")).rejects.toThrow("書けない");
      expect(list.find("a")?.starredAt).toBe(30);
      await expect(list.toggle(a, "readAt")).rejects.toThrow("書けない");
      expect(list.find("a")?.readAt).toBeNull();
    });

    test("押したあとに別の操作で値が替わっていたら、そちらを残す", async () => {
      const list = await failingList();
      const a = list.find("a");
      if (a === null) throw new Error("記事がない");
      const toggling = list.toggle(a, "starredAt");
      // 書き込みの答えを待つ間に、読み直しなどで値が替わった
      list.patch("a", { starredAt: 40 });
      await expect(toggling).rejects.toThrow("書けない");
      expect(list.find("a")?.starredAt).toBe(40);
    });

    test("まとめて既読にしたものは、既読にした記事だけを押す前の表示に戻す", async () => {
      const list = await failingList();
      await expect(list.markRead(["a", "b", "c"])).rejects.toThrow("書けない");
      expect(list.articles.map((a) => a.readAt)).toEqual([null, 20, null]);
    });
  });

  describe("読み直しと切り替えの順番（#583）", () => {
    /**
     * 手元の DB を真似る偽の窓口。読み直し（getArticles）は頼んだときの状態を写し、書き込み（setRead、
     * setStarred）は終わらせたときに DB に当てる。どちらも、テストから好きな順に終わらせる
     */
    function localDb() {
      const rows = new Map<string, Article>([["a", article("a", 1)]]);
      const reads: (() => void)[] = [];
      const writes: (() => void)[] = [];
      const sent: { field: "readAt" | "starredAt"; on: boolean }[] = [];
      const write = (field: "readAt" | "starredAt") => (id: string, on: boolean) => {
        sent.push({ field, on });
        return new Promise<void>((resolve) => {
          writes.push(() => {
            const row = rows.get(id);
            if (row !== undefined) rows.set(id, { ...row, [field]: on ? 50 : null });
            resolve();
          });
        });
      };
      const client = {
        listArticles: async () => [...rows.values()].map((row) => ({ ...row })),
        getArticles: (ids: string[]) => {
          const snapshot = ids.flatMap((id) => {
            const row = rows.get(id);
            return row === undefined ? [] : [{ ...row }];
          });
          return new Promise<Article[]>((resolve) => reads.push(() => resolve(snapshot)));
        },
        setRead: write("readAt"),
        setStarred: write("starredAt"),
      } as unknown as ReaderClient;
      return { client, rows, reads, writes, sent };
    }

    async function opened() {
      const db = localDb();
      const list = new ArticleListState(db.client);
      await list.show({});
      return { ...db, list };
    }

    function current(list: ArticleListState): Article {
      const found = list.find("a");
      if (found === null) throw new Error("記事がない");
      return found;
    }

    test("書き込みの前に頼んだ読み直しが遅れて届いても、表示を戻さず、次の切り替えは逆の操作になる", async () => {
      const { list, reads, writes, sent } = await opened();
      // 前の書き込みの知らせで読み直しが始まった（スターのない状態を読んだ）
      const refreshed = list.refresh();
      // 読み直しが届く前に、スターを付けた。書き込みは先に終わる
      const starring = list.toggle(current(list), "starredAt");
      writes.shift()?.();
      await starring;
      reads.shift()?.();
      await refreshed;
      expect(current(list).starredAt).not.toBeNull();
      // 続けて外すと、外す操作になる
      const unstarring = list.toggle(current(list), "starredAt");
      expect(sent.at(-1)).toEqual({ field: "starredAt", on: false });
      writes.shift()?.();
      await unstarring;
      expect(current(list).starredAt).toBeNull();
    });

    test("書き込みの途中に届いた読み直しの結果では、表示を戻さない（既読と未読）", async () => {
      const { list, reads, writes, sent } = await opened();
      const marking = list.toggle(current(list), "readAt");
      // 書き込みが終わる前に、読み直しを頼んで結果が届いた（まだ未読）
      const refreshed = list.refresh();
      reads.shift()?.();
      await refreshed;
      expect(current(list).readAt).not.toBeNull();
      writes.shift()?.();
      await marking;
      // 書き終えたあとの読み直しは出す（手元の DB の既読日時に揃う）
      const after = list.refresh();
      reads.shift()?.();
      await after;
      expect(current(list).readAt).toBe(50);
      const unmarking = list.toggle(current(list), "readAt");
      expect(sent).toEqual([
        { field: "readAt", on: true },
        { field: "readAt", on: false },
      ]);
      writes.shift()?.();
      await unmarking;
    });

    test("先に頼んだ読み直しの結果が、あとに頼んだ読み直しの結果を上書きしない", async () => {
      const { list, rows, reads } = await opened();
      const older = list.refresh();
      // 同期でスターが付いた（ほかの端末で付けた）。新しい読み直しはそれを読む
      rows.set("a", { ...article("a", 1), starredAt: 60 });
      const newer = list.refresh();
      reads[1]?.();
      await newer;
      expect(current(list).starredAt).toBe(60);
      reads[0]?.();
      await older;
      expect(current(list).starredAt).toBe(60);
    });
  });
});
