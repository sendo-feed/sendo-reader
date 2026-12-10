// タグのコントローラー（article-tags.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import type { Article, ArticleTagState, ArticleTagView } from "@sendo-reader/core";
import { flushSync } from "svelte";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ArticleViewLike } from "./article-view-controllers.svelte";

// 翻訳のコントローラーが読み込む errors.ts は、アカウントの窓口を読み込み、読み込むときに同じオリジンの
// API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * 記事の画面（ArticleView）の、記事のタグの読み直しと付け外し（#604）。部品と同じ effect の順でつなぎ
 * （article-view-controllers.svelte.ts）、読み直しと書き込みの終わる順をテストから決める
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

const tag = (tagId: string, attached: boolean, manual = false): ArticleTagView => ({
  tagId,
  name: tagId,
  attached,
  manual,
});

interface Read {
  articleId: string;
  /** 頼んだときの手元の DB の答えを返す */
  finish: () => void;
}

interface Write {
  articleId: string;
  tagId: string;
  state: ArticleTagState;
  /** 手元の DB に当てて応答する */
  finish: () => void;
  fail: () => void;
}

/**
 * 手元の DB を真似る偽の窓口。読み直し（listArticleTags）は頼んだときの状態を写し、書き込み
 * （setArticleTag）は終わらせたときに DB に当てる。どちらも、テストから好きな順に終わらせる
 */
function localDb(initial: Record<string, ArticleTagView[]>) {
  const rows = new Map(Object.entries(initial));
  const reads: Read[] = [];
  const writes: Write[] = [];
  const source = {
    listArticleTags: (id: string) =>
      new Promise<ArticleTagView[]>((resolve) => {
        const snapshot = (rows.get(id) ?? []).map((row) => ({ ...row }));
        reads.push({ articleId: id, finish: () => resolve(snapshot) });
      }),
    setArticleTag: (id: string, tagId: string, state: ArticleTagState) =>
      new Promise<void>((resolve, reject) => {
        writes.push({
          articleId: id,
          tagId,
          state,
          finish: () => {
            rows.set(
              id,
              (rows.get(id) ?? []).map((row) =>
                row.tagId === tagId
                  ? { ...row, attached: state === "on", manual: state !== "auto" }
                  : row,
              ),
            );
            resolve();
          },
          fail: () => reject(new Error("書けない")),
        });
      }),
    // 翻訳は使わない
    getTranslatedContent: async () => ({ status: "none" as const }),
    fetchTranslatedContent: async () => ({ status: "none" as const }),
    requestTranslation: async () => {},
  };
  const takeRead = (id: string) => {
    const index = reads.findIndex((read) => read.articleId === id);
    if (index < 0) throw new Error(`${id} を読み直していない`);
    return reads.splice(index, 1)[0] as Read;
  };
  const takeWrite = () => {
    const write = writes.shift();
    if (write === undefined) throw new Error("書き込んでいない");
    return write;
  };
  return { source, reads, writes, takeRead, takeWrite };
}

async function settle() {
  for (let i = 0; i < 20; i += 1) {
    flushSync();
    await Promise.resolve();
  }
  flushSync();
}

const views: ArticleViewLike[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** 記事の画面で id の記事を開き、タグを読み終える */
async function opened(initial: Record<string, ArticleTagView[]>, id: string) {
  const db = localDb(initial);
  const view = new ArticleViewLike(db.source, (other) => article(other));
  views.push(view);
  view.articleId = id;
  await settle();
  db.takeRead(id).finish();
  await settle();
  return { db, view };
}

const shown = (view: ArticleViewLike) =>
  view.tags.all.map((item) => `${item.tagId}:${item.attached ? "on" : "off"}`);

describe("記事のタグの付け外し", () => {
  test("開いた記事のタグを読み、付いているものだけを並べる", async () => {
    const { view } = await opened({ a: [tag("t1", true), tag("t2", false)] }, "a");
    expect(view.tags.ready("a")).toBe(true);
    expect(view.tags.attached.map((item) => item.tagId)).toEqual(["t1"]);
  });

  test("書き込み中に、押す前の状態の読み直しが届いても、付けたのを戻さない。書き終えたら読み直す", async () => {
    const { db, view } = await opened({ a: [tag("t1", false)] }, "a");
    void view.tags.change("t1", "on");
    await settle();
    expect(shown(view)).toEqual(["t1:on"]);

    // 書き込みの途中で、手元のタグが変わった知らせが届き、まだ書く前の状態を読んだ
    view.tagsVersion += 1;
    await settle();
    db.takeRead("a").finish();
    await settle();
    expect(shown(view)).toEqual(["t1:on"]);

    db.takeWrite().finish();
    await settle();
    db.takeRead("a").finish();
    await settle();
    expect(shown(view)).toEqual(["t1:on"]);
    expect(view.tags.all[0]?.manual).toBe(true);
  });

  test("書き込みが 2 つ重なったら、両方が書き終えるまで読み直しで上書きしない", async () => {
    const { db, view } = await opened({ a: [tag("t1", false), tag("t2", true)] }, "a");
    void view.tags.change("t1", "on");
    void view.tags.change("t2", "off");
    await settle();
    expect(shown(view)).toEqual(["t1:on", "t2:off"]);

    db.takeWrite().finish();
    await settle();
    // 1 つ目を書き終えても、まだ 2 つ目を書いているので読み直さない
    expect(db.reads).toEqual([]);
    view.tagsVersion += 1;
    await settle();
    db.takeRead("a").finish();
    await settle();
    expect(shown(view)).toEqual(["t1:on", "t2:off"]);

    db.takeWrite().finish();
    await settle();
    db.takeRead("a").finish();
    await settle();
    expect(shown(view)).toEqual(["t1:on", "t2:off"]);
  });

  test("書けなかったら、手元から読み直して押す前に戻す", async () => {
    const { db, view } = await opened({ a: [tag("t1", true)] }, "a");
    void view.tags.change("t1", "off");
    await settle();
    expect(shown(view)).toEqual(["t1:off"]);

    db.takeWrite().fail();
    await settle();
    db.takeRead("a").finish();
    await settle();
    expect(shown(view)).toEqual(["t1:on"]);
  });

  test("記事を替えたら、前の記事の読み直しの答えを出さず、タグの窓を閉じる", async () => {
    const { db, view } = await opened({ a: [tag("t1", true)], b: [tag("t2", true)] }, "a");
    view.tags.dialogOpen = true;
    view.tagsVersion += 1;
    await settle();

    view.articleId = "b";
    await settle();
    expect(view.tags.dialogOpen).toBe(false);
    db.takeRead("a").finish();
    await settle();
    expect(view.tags.all).toEqual([]);
    expect(view.tags.ready("b")).toBe(false);

    db.takeRead("b").finish();
    await settle();
    expect(shown(view)).toEqual(["t2:on"]);
  });

  test("書き込み中に記事を替えても、書いた記事のタグは、替えた記事に出さない", async () => {
    const { db, view } = await opened({ a: [tag("t1", false)], b: [tag("t2", false)] }, "a");
    void view.tags.change("t1", "on");
    await settle();
    view.articleId = "b";
    await settle();
    db.takeWrite().finish();
    await settle();
    // 書き終えたあとの a の読み直しは、今の記事でないので頼まない
    expect(db.reads.map((read) => read.articleId)).toEqual(["b"]);
    db.takeRead("b").finish();
    await settle();
    expect(shown(view)).toEqual(["t2:off"]);
  });

  test("タグのない記事では、何も並べない（読めなかったときも、読み終えたことにする）", async () => {
    const { view } = await opened({}, "a");
    expect(view.tags.all).toEqual([]);
    expect(view.tags.ready("a")).toBe(true);
  });
});

describe("タグを読めなかったとき", () => {
  test("読めなくても、読み終えたことにして何も並べない（読書位置を戻すのを止めない）", async () => {
    const db = localDb({ a: [tag("t1", true)] });
    const failing = {
      ...db.source,
      listArticleTags: async (): Promise<ArticleTagView[]> => {
        throw new Error("読めない");
      },
    };
    const view = new ArticleViewLike(failing, (id) => article(id));
    views.push(view);
    view.articleId = "a";
    await settle();
    expect(view.tags.ready("a")).toBe(true);
    expect(view.tags.all).toEqual([]);
  });
});
