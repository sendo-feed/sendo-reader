// 翻訳とタグのコントローラー（article-translation.svelte.ts、article-tags.svelte.ts）は $state などの
// ルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import {
  ApiError,
  type Article,
  type ArticleTagView,
  type TranslatedContent,
  type ArticleTranslation as Translation,
} from "@sendo-reader/core";
import { flushSync } from "svelte";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ArticleViewLike } from "./article-view-controllers.svelte";

// 翻訳のコントローラーが読み込む errors.ts は、アカウントの窓口を読み込み、読み込むときに同じオリジンの
// API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * 記事の画面（ArticleView）の翻訳（#604）。部品と同じ effect の順でつなぎ（article-view-controllers.svelte.ts）、
 * 翻訳を頼んだ答えの届く順をテストから決める
 */

function translation(extra: Partial<Translation> = {}): Translation {
  return {
    language: "en",
    status: "untranslated",
    title: null,
    summary: null,
    translatedAt: null,
    retranslated: false,
    ...extra,
  };
}

function article(id: string, extra: Partial<Article> = {}): Article {
  return {
    id,
    feedId: "feed-1",
    url: `https://example.com/${id}`,
    title: `${id} の原題`,
    summary: null,
    author: null,
    thumbnailUrl: null,
    hasContent: true,
    publishedAt: 1,
    receivedAt: 1,
    readAt: null,
    starredAt: null,
    translation: translation(),
    ...extra,
  };
}

/** 訳文が届いた記事（訳した時刻 at） */
const translated = (id: string, at: number, extra: Partial<Translation> = {}) =>
  article(id, {
    translation: translation({
      status: "translated",
      title: `${id} の訳題 ${at}`,
      summary: "訳した要約",
      translatedAt: at,
      ...extra,
    }),
  });

interface Request {
  articleId: string;
  retranslation: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** 翻訳を頼む先と訳した本文を読む先を真似る偽の窓口。頼んだ答えは、テストから終わらせる */
function fakeReader() {
  const requests: Request[] = [];
  const ready = (id: string, at: number): TranslatedContent => ({
    status: "ready",
    content: { nodes: [`${id} の訳した本文 ${at}`], source: "feed" },
  });
  const source = {
    getTranslatedContent: async (id: string, at: number) => ready(id, at),
    fetchTranslatedContent: async (id: string, at: number) => ready(id, at),
    requestTranslation: (id: string, options?: { retranslation?: boolean }) =>
      new Promise<void>((resolve, reject) => {
        requests.push({
          articleId: id,
          retranslation: options?.retranslation === true,
          resolve,
          reject,
        });
      }),
    listArticleTags: async (): Promise<ArticleTagView[]> => [],
    setArticleTag: async () => {},
  };
  const take = (id: string): Request => {
    const index = requests.findIndex((request) => request.articleId === id);
    if (index < 0) throw new Error(`${id} を頼んでいない`);
    return requests.splice(index, 1)[0] as Request;
  };
  return { source, requests, take };
}

/** 答えと、それで走る effect を済ませる */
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

/** 一覧に articles がある記事の画面を作り、id の記事を開く */
async function opened(articles: Article[], id: string) {
  const reader = fakeReader();
  const rows = new Map(articles.map((row) => [row.id, row]));
  const view = new ArticleViewLike(reader.source, (other) => rows.get(other) ?? null);
  views.push(view);
  view.articleId = id;
  await settle();
  return { reader, view, rows };
}

describe("翻訳を頼んでいる間に記事を替える", () => {
  test("頼めなかった答えが、替えたあとに届いても、替えた記事に理由を出さない", async () => {
    const { reader, view } = await opened([article("a"), article("b")], "a");
    void view.translation.translate();
    await settle();
    expect(view.translation.translating).toBe(true);

    view.articleId = "b";
    await settle();
    reader.take("a").reject(new ApiError("server", "使えない", 503, "translation_unavailable"));
    await settle();

    expect(view.translation.error).toBeNull();
    expect(view.translation.translating).toBe(false);
    expect(view.translation.canTranslate).toBe(true);
  });

  test("（比べるため）替えなければ、頼めなかった理由を出す", async () => {
    const { reader, view } = await opened([article("a")], "a");
    void view.translation.translate();
    await settle();
    reader.take("a").reject(new ApiError("server", "使えない", 503, "translation_unavailable"));
    await settle();

    expect(view.translation.error).toBe(
      "この Sendo では翻訳を使えません（API キーが設定されていません）。",
    );
    expect(view.translation.translating).toBe(false);
  });

  test("受け付けた答えが、替えたあとに届いても、替えた記事にあとで届いた訳文には替えない", async () => {
    const { reader, view } = await opened([article("a"), article("b")], "a");
    void view.translation.translate();
    await settle();

    view.articleId = "b";
    await settle();
    reader.take("a").resolve();
    await settle();
    // 替えた記事に、ほかの人が頼んだ訳文が同期で届いた（この端末では頼んでいない）
    view.show(translated("b", 10));
    await settle();

    expect(view.translation.opened).toBeNull();
    expect(view.translation.heading).toBe("b の原題");
    expect(view.viewChanges).toBe(0);
  });

  test("（比べるため）替えなければ、受け付けたあとに届いた訳文に替える", async () => {
    const { reader, view } = await opened([article("a")], "a");
    void view.translation.translate();
    await settle();
    reader.take("a").resolve();
    await settle();
    view.show(translated("a", 10));
    await settle();

    expect(view.translation.opened?.translatedAt).toBe(10);
    expect(view.translation.heading).toBe("a の訳題 10");
    expect(view.translation.body).toBe(true);
    expect(view.translation.content.content?.nodes).toEqual(["a の訳した本文 10"]);
    expect(view.viewChanges).toBe(1);
  });

  test("前の記事を頼んでいる間も、替えた記事は頼める。前の記事に戻ると、まだ頼んでいる", async () => {
    const { reader, view } = await opened([article("a"), article("b")], "a");
    void view.translation.translate();
    await settle();

    view.articleId = "b";
    await settle();
    expect(view.translation.translating).toBe(false);
    void view.translation.translate();
    await settle();
    expect(reader.requests.map((request) => request.articleId)).toEqual(["a", "b"]);

    view.articleId = "a";
    await settle();
    expect(view.translation.translating).toBe(true);
    // 頼んでいる間は、同じ記事をもう一度頼まない
    void view.translation.translate();
    await settle();
    expect(reader.requests.map((request) => request.articleId)).toEqual(["a", "b"]);
  });

  test("訳し直しを頼んでいる間に記事を替えると、確かめの窓は閉じ、替えた記事に訳し直しの答えを出さない", async () => {
    const { reader, view } = await opened([translated("a", 10), translated("b", 20)], "a");
    expect(view.translation.canRetranslate).toBe(true);
    view.translation.confirmOpen = true;
    void view.translation.retranslate();
    await settle();
    expect(view.translation.confirmOpen).toBe(false);
    expect(reader.requests).toMatchObject([{ articleId: "a", retranslation: true }]);

    view.translation.confirmOpen = true;
    view.articleId = "b";
    await settle();
    expect(view.translation.confirmOpen).toBe(false);
    reader
      .take("a")
      .reject(new ApiError("conflict", "訳し直せない", 409, "retranslation_not_allowed"));
    await settle();

    expect(view.translation.error).toBeNull();
    expect(view.translation.heading).toBe("b の訳題 20");
  });

  test("オフラインのときは頼まない", async () => {
    const { reader, view } = await opened([article("a")], "a");
    view.online = false;
    void view.translation.translate();
    await settle();
    expect(reader.requests).toEqual([]);
  });
});

describe("開いたときの訳文と、訳文と原文の切り替え", () => {
  test("訳文のある記事を開くと訳文を出し、原文の本文は取らない。原文に切り替えたら取り始める", async () => {
    const { view } = await opened([translated("a", 10)], "a");
    expect(view.translation.heading).toBe("a の訳題 10");
    expect(view.translation.body).toBe(true);
    expect(view.originalNeeded).toEqual([]);

    expect(view.translation.toggle()).toBe(true);
    await settle();
    expect(view.translation.showingOriginal()).toBe(true);
    expect(view.translation.heading).toBe("a の原題");
    expect(view.originalNeeded).toEqual(["a"]);
    expect(view.viewChanges).toBe(1);
  });

  test("訳文のない記事では、切り替えは Translate と同じで、切り替えたことにしない", async () => {
    const { reader, view } = await opened([article("a")], "a");
    expect(view.originalNeeded).toEqual(["a"]);
    expect(view.translation.toggle()).toBe(false);
    await settle();
    expect(reader.requests.map((request) => request.articleId)).toEqual(["a"]);
    expect(view.viewChanges).toBe(0);
  });

  test("開いている間に訳文が替わっても、訳した本文を出していれば見出しを替えない", async () => {
    const { view } = await opened([translated("a", 10)], "a");
    view.show(translated("a", 20));
    await settle();
    expect(view.translation.heading).toBe("a の訳題 10");
  });

  test("記事を替えると、原文を出していたのをやめ、替えた記事の訳文を出す", async () => {
    const { view } = await opened([translated("a", 10), translated("b", 20)], "a");
    view.translation.toggle();
    await settle();
    view.articleId = "b";
    await settle();
    expect(view.translation.showingOriginal()).toBe(false);
    expect(view.translation.heading).toBe("b の訳題 20");
  });
});

describe("一覧にない記事を開く（通知、Dashboard、検索から）", () => {
  test("手元の DB を読み終えるまで前の記事を出している間は、前の記事の訳文で決めず、読み終えたら開いた記事の訳文を出す", async () => {
    const { reader, view } = await opened([translated("a", 10)], "a");
    view.articleId = "c";
    await settle();
    // 前の記事を出したまま。開いた記事の訳文はまだ決めない
    expect(view.article?.id).toBe("a");
    expect(view.translation.decided("c")).toBe(false);
    expect(view.translation.opened).toBeNull();
    expect(view.originalNeeded).toEqual([]);

    view.show(translated("c", 30));
    await settle();
    expect(view.translation.decided("c")).toBe(true);
    expect(view.translation.heading).toBe("c の訳題 30");
    expect(view.translation.body).toBe(true);
    expect(reader.requests).toEqual([]);
  });
});

describe("戻る・進むで来たとき", () => {
  test("前に原文を出していたら、原文を出して原文の本文を取り、訳文に戻すと訳した本文を出す", async () => {
    const reader = fakeReader();
    const rows = new Map([["a", translated("a", 10)]]);
    const view = new ArticleViewLike(reader.source, (id) => rows.get(id) ?? null);
    views.push(view);
    view.enteredOriginal = true;
    view.articleId = "a";
    await settle();
    expect(view.translation.showingOriginal()).toBe(true);
    expect(view.translation.heading).toBe("a の原題");
    expect(view.originalNeeded).toEqual(["a"]);

    view.translation.toggle();
    await settle();
    expect(view.translation.body).toBe(true);
    expect(view.translation.content.content?.nodes).toEqual(["a の訳した本文 10"]);
  });
});
