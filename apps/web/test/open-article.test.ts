// 一覧の状態（list.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import type { Article } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test } from "vitest";
import { ArticleListState } from "../src/lib/list.svelte";
import { OpenArticle } from "../src/lib/open-article";

function current(list: ArticleListState): Article {
  const found = list.find("a");
  if (found === null) throw new Error("記事がない");
  return found;
}

/**
 * 開いた記事（ArticleView）の読み直しと、既読・スターの切り替え（#583）。画面の部品を通さず、ArticleView
 * と同じ順（開く → 読み直す → 押す → 書き終えたら読み直す）で呼び、読み直しと書き込みの終わる順を
 * テストから決める
 */

function article(id: string): Article {
  return {
    id,
    feedId: "feed-1",
    url: null,
    title: id,
    summary: null,
    author: null,
    thumbnailUrl: null,
    hasContent: false,
    publishedAt: 1,
    receivedAt: 1,
    readAt: null,
    starredAt: null,
    translation: null,
  };
}

/**
 * 手元の DB を真似る偽の窓口。読み直し（getArticle）は頼んだときの状態を写し、書き込み（setRead、
 * setStarred）は終わらせたときに DB に当てる。どちらも、テストから好きな順に終わらせる
 */
function localDb() {
  const rows = new Map<string, Article>([["a", article("a")]]);
  const reads: (() => void)[] = [];
  const writes: { commit: () => void; finish: () => void; fail: () => void }[] = [];
  const sent: { field: "readAt" | "starredAt"; on: boolean }[] = [];
  const write = (field: "readAt" | "starredAt") => (id: string, on: boolean) => {
    sent.push({ field, on });
    return new Promise<void>((resolve, reject) => {
      // core は書き込みのトランザクションの中で「変わった」と知らせるので、知らせ（読み直し）は応答より
      // 先に届く。commit は DB に当てるだけ、finish は当てて応答する
      const commit = () => {
        const row = rows.get(id);
        if (row !== undefined) rows.set(id, { ...row, [field]: on ? 50 : null });
      };
      writes.push({
        commit,
        finish: () => {
          commit();
          resolve();
        },
        fail: () => reject(new Error("書けない")),
      });
    });
  };
  const client = {
    listArticles: async () => [...rows.values()].map((row) => ({ ...row })),
    getArticles: async (ids: string[]) =>
      ids.flatMap((id) => {
        const row = rows.get(id);
        return row === undefined ? [] : [{ ...row }];
      }),
    getArticle: (id: string) => {
      const row = rows.get(id);
      const snapshot = row === undefined ? null : { ...row };
      return new Promise<Article | null>((resolve) => reads.push(() => resolve(snapshot)));
    },
    setRead: write("readAt"),
    setStarred: write("starredAt"),
  } as unknown as ReaderClient;
  return { client, rows, reads, writes, sent };
}

/** 記事を開いた状態（一覧から開き、読み直しを終えた） */
async function openedArticle(fromList = true) {
  const db = localDb();
  const list = new ArticleListState(db.client);
  await list.show(fromList ? {} : null);
  let shown: Article | null = list.find("a");
  const view = new OpenArticle(db, () => list, {
    get: () => shown,
    set: (next) => {
      shown = next;
    },
  });
  /** ArticleView の load と同じく、古くない結果だけを出す */
  const load = async () => {
    const found = await view.read("a");
    if (found !== undefined) shown = found;
  };
  if (fromList) {
    const loading = load();
    db.reads.shift()?.();
    await loading;
  }
  return { ...db, list, view, load, shown: () => shown };
}

describe("開いた記事の切り替えと読み直しの順番", () => {
  test("スターを付けてすぐ外す。書き込みの前に頼んだ読み直しが遅れて届いても、外す操作が送られる", async () => {
    const { view, load, reads, writes, sent, rows, shown, list } = await openedArticle();
    // 開いた既読などの知らせで、読み直しが始まった（スターのない状態を読んだ）
    const stale = load();
    // Save を押す。書き込みは終わる
    const starring = view.toggle("starredAt");
    writes.shift()?.finish();
    await starring;
    // 古い読み直しが届いても、表示は Unsave のまま
    reads.shift()?.();
    await stale;
    expect(shown()?.starredAt).not.toBeNull();
    // すぐ Unsave を押す。外す操作を送る
    const unstarring = view.toggle("starredAt");
    expect(shown()?.starredAt).toBeNull();
    writes.shift()?.finish();
    await unstarring;
    expect(sent).toEqual([
      { field: "starredAt", on: true },
      { field: "starredAt", on: false },
    ]);
    // 書き終えたあとの読み直しは出す。表示・一覧・手元の DB が、最後の操作（外した）にそろう
    const after = load();
    reads.shift()?.();
    await after;
    expect(shown()?.starredAt).toBeNull();
    expect(list.find("a")?.starredAt).toBeNull();
    expect(rows.get("a")?.starredAt).toBeNull();
  });

  test("書き込みの途中に読み直しの結果が届いても、表示を戻さない（m で未読にして既読に戻す）", async () => {
    const { view, load, reads, writes, sent, rows, shown } = await openedArticle();
    const opening = view.markOnOpen(shown() ?? article("a"));
    // 開いた既読を書いている途中に、読み直しの結果が届く
    expect(shown()?.readAt).not.toBeNull();
    const reading = load();
    reads.shift()?.();
    await reading;
    expect(shown()?.readAt).not.toBeNull();
    writes.shift()?.finish();
    await opening;
    // m を 2 回。どちらの書き込みも終わる前に、読み直しの結果が届く
    const unread = view.toggle("readAt");
    const midway = load();
    const read = view.toggle("readAt");
    reads.shift()?.();
    await midway;
    expect(shown()?.readAt).not.toBeNull();
    writes.shift()?.finish();
    writes.shift()?.finish();
    await Promise.all([unread, read]);
    expect(sent).toEqual([
      { field: "readAt", on: true },
      { field: "readAt", on: false },
      { field: "readAt", on: true },
    ]);
    const after = load();
    reads.shift()?.();
    await after;
    expect(shown()?.readAt).toBe(50);
    expect(rows.get("a")?.readAt).toBe(50);
  });

  test("先に頼んだ読み直しの結果が、あとに頼んだ読み直しの結果を上書きしない", async () => {
    const { load, reads, rows, shown } = await openedArticle();
    const older = load();
    // 同期でスターが付いた（ほかの端末で付けた）。新しい読み直しはそれを読む
    rows.set("a", { ...article("a"), starredAt: 60 });
    const newer = load();
    reads[1]?.();
    await newer;
    expect(shown()?.starredAt).toBe(60);
    reads[0]?.();
    await older;
    expect(shown()?.starredAt).toBe(60);
  });

  test("書けなかったら押す前の表示に戻し、そのあとの読み直しは出す", async () => {
    const { view, load, reads, writes, shown, list } = await openedArticle();
    const starring = view.toggle("starredAt");
    expect(shown()?.starredAt).not.toBeNull();
    writes.shift()?.fail();
    await expect(starring).rejects.toThrow("書けない");
    expect(shown()?.starredAt).toBeNull();
    expect(list.find("a")?.starredAt).toBeNull();
    const after = load();
    reads.shift()?.();
    await after;
    expect(shown()?.starredAt).toBeNull();
  });

  test("広い画面で一覧の行のスターを押す。書き込みの途中に始まった記事の画面の読み直しも、付けた表示を出す", async () => {
    const { view, load, reads, writes, shown, list } = await openedArticle();
    const starring = list.toggle(current(list), "starredAt");
    // 書き込みの知らせで、一覧と記事の画面の読み直しが始まる（応答より先）
    writes[0]?.commit();
    const refreshed = list.refresh();
    const reloaded = load();
    // 読み直しは書き込みが応答する前に届く
    reads.shift()?.();
    reads.shift()?.();
    await Promise.all([refreshed, reloaded]);
    expect(list.find("a")?.starredAt).not.toBeNull();
    expect(shown()?.starredAt).not.toBeNull();
    writes.shift()?.finish();
    await starring;
    // 記事の画面で s を押すと、外す操作になる
    const unstarring = view.toggle("starredAt");
    writes.shift()?.finish();
    await unstarring;
    expect(shown()?.starredAt).toBeNull();
    expect(list.find("a")?.starredAt).toBeNull();
  });

  test("一覧にない記事を開くと、開いた既読の書き込みを待たずに記事を出す。書けなくても記事は出したまま", async () => {
    const { client, view, load, reads, writes, shown } = await openedArticle(false);
    // ArticleView と同じく、開いた既読（手元の DB から記事を読んでから書く）と読み直しを一緒に始める
    const opening = client.getArticle("a").then((found) => {
      if (found === null) throw new Error("記事がない");
      return view.markOnOpen(found);
    });
    const loading = load();
    reads.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    // 開いた既読の書き込みが始まってから、読み直しの結果が届く
    expect(writes).toHaveLength(1);
    reads.shift()?.();
    await loading;
    // 書き込みの途中でも記事を出し、既読の表示にする
    expect(shown()?.id).toBe("a");
    expect(shown()?.readAt).not.toBeNull();
    writes.shift()?.fail();
    await expect(opening).rejects.toThrow("書けない");
    expect(shown()?.id).toBe("a");
    expect(shown()?.readAt).toBeNull();
  });

  test("スターと既読を続けて押し、先のスターだけが書けなかった。もう一方の書き込みの途中の読み直しでも、スターを重ねない", async () => {
    const { view, load, reads, writes, shown, list, rows } = await openedArticle();
    const starring = view.toggle("starredAt");
    const marking = view.toggle("readAt");
    writes.shift()?.fail();
    await expect(starring).rejects.toThrow("書けない");
    // ArticleView と同じく、書けなかったら読み直す（既読の書き込みはまだ終わっていない）
    const reloaded = load();
    const refreshed = list.refresh();
    reads.shift()?.();
    await Promise.all([reloaded, refreshed]);
    expect(shown()?.starredAt).toBeNull();
    expect(list.find("a")?.starredAt).toBeNull();
    // 既読は書いている途中なので、重ねて既読のまま
    expect(shown()?.readAt).not.toBeNull();
    writes.shift()?.finish();
    await marking;
    expect(rows.get("a")).toMatchObject({ starredAt: null, readAt: 50 });
  });

  test("一覧の側の書き込みが書けなかったら、記事の画面が読み直す印を増やし、読み直すと重ねずに出す", async () => {
    const { load, reads, writes, shown, list } = await openedArticle();
    const starring = list.toggle(current(list), "starredAt");
    // 書き込みの途中に、別の知らせで記事の画面が読み直した（付けた表示を重ねて出す）
    const midway = load();
    reads.shift()?.();
    await midway;
    expect(shown()?.starredAt).not.toBeNull();
    const failures = list.writeFailures;
    writes.shift()?.fail();
    await expect(starring).rejects.toThrow("書けない");
    // 一覧は戻して読み直す
    expect(list.find("a")?.starredAt).toBeNull();
    expect(list.writeFailures).toBe(failures + 1);
    // 記事の画面は、その印で読み直す
    const reloaded = load();
    reads.shift()?.();
    await reloaded;
    expect(shown()?.starredAt).toBeNull();
  });
});

describe("開いたときに既読にする記事を探す（find）", () => {
  test("一覧にあれば一覧のものを返し、手元の DB には聞かない", async () => {
    const { view, reads, list } = await openedArticle();
    list.patch("a", { starredAt: 7 });
    const found = await view.find("a");
    expect(found?.starredAt).toBe(7);
    expect(reads).toHaveLength(0);
  });

  test("一覧になければ、選んでいるワークスペースの範囲で手元の DB から読む。なければ null", async () => {
    const { view, reads, client, list } = await openedArticle(false);
    expect(list.find("a")).toBeNull();
    const asked: { id: string; workspaceIds: readonly string[] | undefined }[] = [];
    const getArticle = client.getArticle;
    client.getArticle = (id, workspaceIds) => {
      asked.push({ id, workspaceIds });
      return getArticle(id, workspaceIds);
    };
    const finding = view.find("a", ["w1"]);
    expect(asked).toEqual([{ id: "a", workspaceIds: ["w1"] }]);
    reads.shift()?.();
    expect((await finding)?.id).toBe("a");
    const missing = view.find("x");
    reads.shift()?.();
    expect(await missing).toBeNull();
  });
});
