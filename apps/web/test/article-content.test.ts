// 原文の本文と PDF のコントローラー（article-content.svelte.ts、article-pdf.svelte.ts）は $state などの
// ルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { ApiError, type ArticleContent, type LocalArticleContent } from "@sendo-reader/core";
import { flushSync } from "svelte";
import { afterEach, describe, expect, test } from "vitest";
import { ArticleViewLike } from "./article-content-effects.svelte";

/**
 * 記事の画面（ArticleView）の、原文の本文・全文・PDF（#603）。部品と同じ effect の順でつなぎ
 * （article-content-effects.svelte.ts）、手元の読み出しと sendo からの取得の終わる順をテストから決める
 */

interface Call<T> {
  kind: "local" | "fetch" | "pdf";
  articleId: string;
  source: "feed" | "page" | undefined;
  signal?: AbortSignal;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const networkError = () => new ApiError("network", "届かない");

function body(source: string, extra: Partial<ArticleContent> = {}): ArticleContent {
  return { nodes: [source], source, ...extra };
}

/** 手元の DB と sendo を真似る偽の窓口。どの呼び出しも、テストから終わらせる */
function fakeReader() {
  const calls: Call<never>[] = [];
  const clearedListeners = new Set<() => void>();
  const wait = <T>(
    kind: Call<T>["kind"],
    articleId: string,
    source?: "feed" | "page",
    signal?: AbortSignal,
  ) =>
    new Promise<T>((resolve, reject) => {
      calls.push({ kind, articleId, source, signal, resolve, reject } as unknown as Call<never>);
    });
  const source = {
    getArticleContent: (id: string, from?: "feed" | "page") =>
      wait<LocalArticleContent>("local", id, from),
    fetchArticleContent: (id: string, from?: "feed" | "page") =>
      wait<ArticleContent | null>("fetch", id, from),
    onCleared: (listener: () => void) => {
      clearedListeners.add(listener);
      return () => clearedListeners.delete(listener);
    },
  };
  const pdf = {
    fetch: (id: string, signal: AbortSignal) =>
      wait<Uint8Array | null>("pdf", id, undefined, signal),
    loadView: async () => "PdfView",
  };
  /** まだ終わっていない呼び出しのうち、合うものを取り出す */
  const take = <T>(kind: Call<T>["kind"], articleId: string, from?: "feed" | "page"): Call<T> => {
    const index = calls.findIndex(
      (call) => call.kind === kind && call.articleId === articleId && call.source === from,
    );
    if (index < 0) {
      const pending = calls.map((call) => `${call.kind}:${call.articleId}:${call.source}`);
      throw new Error(`${kind}:${articleId}:${from} がない（${pending.join(", ")}）`);
    }
    return calls.splice(index, 1)[0] as unknown as Call<T>;
  };
  const has = (kind: Call<never>["kind"], articleId: string, from?: "feed" | "page") =>
    calls.some(
      (call) => call.kind === kind && call.articleId === articleId && call.source === from,
    );
  const clear = () => {
    for (const listener of clearedListeners) listener();
  };
  return { source, pdf, calls, take, has, clear };
}

/** 答えと、それで走る effect を済ませる */
async function settle() {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

const views: ArticleViewLike<string>[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

function open(id: string) {
  const reader = fakeReader();
  const view = new ArticleViewLike(reader.source, reader.pdf);
  views.push(view);
  view.articleId = id;
  flushSync();
  return { reader, view, controller: view.controller };
}

/** 手元に全文も本文もなく、sendo から取りにいくところまで進める */
async function untilFetching(reader: ReturnType<typeof fakeReader>, id: string) {
  reader.take<LocalArticleContent>("local", id, "page").resolve({ status: "missing" });
  await settle();
  reader.take<LocalArticleContent>("local", id).resolve({ status: "missing" });
  await settle();
}

describe("本文の取得", () => {
  test("手元の全文があれば、それを出して全文は取りにいかない", async () => {
    const { reader, controller } = open("a");
    expect(controller.state).toBe("checking");
    reader.take<LocalArticleContent>("local", "a", "page").resolve({
      status: "ready",
      content: body("page"),
    });
    await settle();
    expect(controller.state).toBe("ready");
    expect(controller.content?.source).toBe("page");
    expect(controller.hasPageContent).toBe(true);
    expect(reader.calls).toEqual([]);
  });

  test("本文を取れなかったあと、つながったら取り直し、そのあとで全文を自動で取る", async () => {
    const { reader, view, controller } = open("a");
    view.online = false;
    await untilFetching(reader, "a");
    expect(controller.state).toBe("loading");
    reader.take("fetch", "a").reject(networkError());
    await settle();
    expect(controller.state).toBe("unavailable");
    // オフラインの間は、全文を取りにいかない
    expect(reader.calls).toEqual([]);

    view.reconnect();
    await settle();
    // 要約を残したまま、手元から読み直す
    expect(controller.state).toBe("loading");
    await untilFetching(reader, "a");
    reader.take<ArticleContent | null>("fetch", "a").resolve(body("feed"));
    await settle();
    expect(controller.state).toBe("ready");
    expect(controller.content?.source).toBe("feed");

    // 本文が出たら、全文を一度だけ自動で取る
    expect(controller.pageLoading).toBe(true);
    reader.take<ArticleContent | null>("fetch", "a", "page").resolve(body("page"));
    await settle();
    expect(controller.content?.source).toBe("page");
    expect(controller.pageLoading).toBe(false);
    expect(controller.hasPageContent).toBe(true);
    expect(reader.calls).toEqual([]);
  });

  test("取っている間につながっても、取り直しは重ねない", async () => {
    const { reader, view, controller } = open("a");
    await untilFetching(reader, "a");
    view.reconnect();
    await settle();
    expect(reader.has("local", "a", "page")).toBe(false);
    reader.take<ArticleContent | null>("fetch", "a").resolve(null);
    await settle();
    expect(controller.state).toBe("none");
  });

  test("自動で取った全文が届かなくても知らせず、つながったら取り直す", async () => {
    const { reader, view, controller } = open("a");
    reader.take<LocalArticleContent>("local", "a", "page").resolve({ status: "missing" });
    await settle();
    reader.take<LocalArticleContent>("local", "a").resolve({
      status: "ready",
      content: body("feed"),
    });
    await settle();
    reader.take("fetch", "a", "page").reject(networkError());
    await settle();
    expect(controller.pageNote).toBeNull();
    expect(controller.pageLoading).toBe(false);
    expect(controller.content?.source).toBe("feed");
    // つながるまでは取り直さない
    await settle();
    expect(reader.calls).toEqual([]);

    view.reconnect();
    await settle();
    reader.take<ArticleContent | null>("fetch", "a", "page").resolve(body("page"));
    await settle();
    expect(controller.content?.source).toBe("page");
  });

  test("手で取りにいった全文が届かなければ、知らせを出し、今の本文を残す", async () => {
    const { reader, controller } = open("a");
    reader.take<LocalArticleContent>("local", "a", "page").resolve({ status: "missing" });
    await settle();
    reader.take<LocalArticleContent>("local", "a").resolve({
      status: "ready",
      content: body("feed"),
    });
    await settle();
    reader.take<ArticleContent | null>("fetch", "a", "page").resolve(null);
    await settle();
    expect(controller.pageNote).toBe("全文を取得できませんでした。元の記事で続きを読めます。");

    controller.show("page");
    await settle();
    expect(controller.pageNote).toBeNull();
    reader.take("fetch", "a", "page").reject(networkError());
    await settle();
    expect(controller.pageNote).toBe(
      "全文を取得できませんでした。接続を確かめて、もう一度お試しください。",
    );
    expect(controller.content?.source).toBe("feed");
  });

  test("フィード本文に切り替えたら、全文を自動で取り直さない", async () => {
    const { reader, controller } = open("a");
    reader.take<LocalArticleContent>("local", "a", "page").resolve({
      status: "ready",
      content: body("page"),
    });
    await settle();
    controller.show("feed");
    await settle();
    reader.take<LocalArticleContent>("local", "a").resolve({
      status: "ready",
      content: body("feed"),
    });
    await settle();
    expect(controller.content?.source).toBe("feed");
    // 全文は手元にあるまま（書き出せる）で、取りにもいかない
    expect(controller.hasPageContent).toBe(true);
    expect(reader.calls).toEqual([]);
  });

  test("記事を閉じたら、本文のない状態にし、取りにいかない", async () => {
    const { reader, view, controller } = open("a");
    reader.take<LocalArticleContent>("local", "a", "page").resolve({ status: "missing" });
    view.articleId = null;
    flushSync();
    await settle();
    expect(controller.state).toBe("none");
    expect(controller.content).toBeNull();
    expect(reader.calls).toEqual([]);
  });

  test("記事を替えたら、前の記事の本文が届いても使わない", async () => {
    const { reader, view, controller } = open("a");
    await untilFetching(reader, "a");
    const stale = reader.take<ArticleContent | null>("fetch", "a");
    view.articleId = "b";
    flushSync();
    expect(controller.state).toBe("checking");
    stale.resolve(body("a"));
    await settle();
    expect(controller.state).toBe("checking");
    expect(controller.content).toBeNull();
    reader.take<LocalArticleContent>("local", "b", "page").resolve({
      status: "ready",
      content: body("b"),
    });
    await settle();
    expect(controller.content?.source).toBe("b");
  });

  test("訳した本文を出している間は、全文を取らず、原文に切り替えたら取る", async () => {
    const { reader, view, controller } = open("a");
    reader.take<LocalArticleContent>("local", "a", "page").resolve({ status: "missing" });
    await settle();
    view.translatedBody = true;
    reader.take<LocalArticleContent>("local", "a").resolve({
      status: "ready",
      content: body("feed"),
    });
    await settle();
    expect(reader.calls).toEqual([]);
    view.translatedBody = false;
    await settle();
    expect(controller.pageLoading).toBe(true);
    expect(reader.has("fetch", "a", "page")).toBe(true);
  });
});

describe("PDF の記事", () => {
  const pdfPage = (nodes = true) =>
    ({ ...body("page", { pdf: true }), ...(nodes ? {} : { nodes: [] }) }) as ArticleContent;

  /** 全文が PDF の記事を開き、PDF を取りにいくところまで進める */
  async function openPdf(id = "a", nodes = true) {
    const opened = open(id);
    opened.reader.take<LocalArticleContent>("local", id, "page").resolve({
      status: "ready",
      content: pdfPage(nodes),
    });
    await settle();
    return opened;
  }

  test("全文が PDF の記事を開くと、PDF を取って出す", async () => {
    const { reader, controller } = await openPdf();
    expect(controller.pdfShown).toBe(true);
    expect(controller.pending).toBe(true);
    reader.take<Uint8Array | null>("pdf", "a").resolve(new Uint8Array([1]));
    await settle();
    expect(controller.pdf.bytes).toEqual(new Uint8Array([1]));
    expect(controller.pdf.view).toBe("PdfView");
    // ページの枠ができるまでは、位置を決めない
    expect(controller.pending).toBe(true);
    controller.pdf.ready = true;
    expect(controller.pending).toBe(false);
  });

  test("記事を替えたら、前の記事の PDF が届いても使わない", async () => {
    const { reader, view, controller } = await openPdf("a");
    const stale = reader.take<Uint8Array | null>("pdf", "a");
    view.articleId = "b";
    flushSync();
    expect(stale.signal?.aborted).toBe(true);
    stale.resolve(new Uint8Array([1]));
    await settle();
    expect(controller.pdf.bytes).toBeNull();
    expect(controller.pdf.view).toBeNull();
    expect(controller.pdfShown).toBe(false);

    // 次の記事も PDF なら、その記事の PDF を取り直す
    reader.take<LocalArticleContent>("local", "b", "page").resolve({
      status: "ready",
      content: pdfPage(),
    });
    await settle();
    reader.take<Uint8Array | null>("pdf", "b").resolve(new Uint8Array([2]));
    await settle();
    expect(controller.pdf.bytes).toEqual(new Uint8Array([2]));
  });

  test("PDF が届かなければ抜いた文字に落とし、つながったら PDF を取り直す", async () => {
    const { reader, view, controller } = await openPdf();
    view.online = false;
    reader.take("pdf", "a").reject(networkError());
    await settle();
    expect(controller.pdf.failed).toBe("network");
    expect(controller.pdfShown).toBe(false);
    expect(controller.content?.nodes.length).toBe(1);

    view.reconnect();
    await settle();
    expect(controller.pdfShown).toBe(true);
    reader.take<Uint8Array | null>("pdf", "a").resolve(new Uint8Array([1]));
    await settle();
    expect(controller.pdf.bytes).toEqual(new Uint8Array([1]));
  });

  test("抜いた文字が空で PDF が届かなければ、フィード本文に落とし、つながったら全文から出し直す", async () => {
    const { reader, view, controller } = await openPdf("a", false);
    view.online = false;
    reader.take("pdf", "a").reject(networkError());
    await settle();
    expect(controller.pdf.linkNote).toBe(true);
    // フィード本文を読む（全文は使わない）
    reader.take<LocalArticleContent>("local", "a").resolve({
      status: "ready",
      content: body("feed"),
    });
    await settle();
    expect(controller.content?.source).toBe("feed");

    view.reconnect();
    await settle();
    expect(controller.pdf.linkNote).toBe(false);
    reader.take<ArticleContent | null>("fetch", "a", "page").resolve(pdfPage(false));
    await settle();
    expect(controller.pdfShown).toBe(true);
    reader.take<Uint8Array | null>("pdf", "a").resolve(new Uint8Array([1]));
    await settle();
    expect(controller.pdf.bytes).toEqual(new Uint8Array([1]));
  });

  test("PdfView が描けなければ抜いた文字に落とし、Show full text で PDF を出し直す", async () => {
    const { reader, controller } = await openPdf();
    reader.take<Uint8Array | null>("pdf", "a").resolve(new Uint8Array([1]));
    await settle();
    controller.pdf.viewFailed();
    await settle();
    expect(controller.pdfShown).toBe(false);
    expect(controller.pdf.linkNote).toBe(false);
    expect(controller.content?.nodes.length).toBe(1);

    controller.show("page");
    await settle();
    reader.take<ArticleContent | null>("fetch", "a", "page").resolve(pdfPage());
    await settle();
    // 持っている PDF で出し直す
    expect(controller.pdfShown).toBe(true);
    expect(reader.calls).toEqual([]);
  });

  test("抜いた文字が空で PdfView が描けなければ、フィード本文に落として元の記事へのリンクを出す", async () => {
    const { reader, controller } = await openPdf("a", false);
    reader.take<Uint8Array | null>("pdf", "a").resolve(new Uint8Array([1]));
    await settle();
    controller.pdf.viewFailed();
    await settle();
    expect(controller.pdf.linkNote).toBe(true);
    reader.take<LocalArticleContent>("local", "a").resolve({ status: "none" });
    await settle();
    expect(controller.state).toBe("none");
    expect(controller.pdfShown).toBe(false);
  });

  test("取れない PDF（届いたが無い）は、つながっても取り直さない", async () => {
    const { reader, view, controller } = await openPdf();
    reader.take<Uint8Array | null>("pdf", "a").resolve(null);
    await settle();
    expect(controller.pdf.failed).toBe("other");
    view.reconnect();
    await settle();
    expect(reader.calls).toEqual([]);
  });

  test("手元を消したら、取っている PDF を捨て、取り直さない", async () => {
    const { reader, controller } = await openPdf();
    const pending = reader.take<Uint8Array | null>("pdf", "a");
    reader.clear();
    await settle();
    expect(pending.signal?.aborted).toBe(true);
    pending.resolve(new Uint8Array([1]));
    await settle();
    expect(controller.pdf.bytes).toBeNull();
    expect(controller.pdfShown).toBe(false);
    expect(reader.calls).toEqual([]);
  });

  test("抜いた文字に切り替えると PDF を外し、戻すとページの枠を待ち直す", async () => {
    const { reader, controller } = await openPdf();
    reader.take<Uint8Array | null>("pdf", "a").resolve(new Uint8Array([1]));
    await settle();
    controller.pdf.ready = true;
    controller.pdf.text = true;
    await settle();
    expect(controller.pdfShown).toBe(false);
    expect(controller.pdf.ready).toBe(false);
    controller.pdf.text = false;
    await settle();
    expect(controller.pdfShown).toBe(true);
    expect(controller.pending).toBe(true);
    // 持っている PDF を使い、取り直さない
    expect(reader.calls).toEqual([]);
  });
});
