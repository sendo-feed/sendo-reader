// 書き出しのコントローラー（article-export.svelte.ts）は $state のルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import type { Article, LocalArticleContent } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import { ArticleExport, type ExportTools } from "../src/lib/article/article-export.svelte";

/**
 * 記事の画面（ArticleView）の補助操作の、書き出し（#604）。書き出しの部品（exportArticle と
 * downloadText）は差し替え、手元の全文の読み出しと画像の取得の終わる順をテストから決める
 */

function article(id: string): Article {
  return {
    id,
    feedId: "feed-1",
    url: `https://example.com/${id}`,
    title: `${id} の原題`,
    summary: null,
    author: "著者",
    thumbnailUrl: null,
    hasContent: true,
    publishedAt: 1,
    receivedAt: 1,
    readAt: null,
    starredAt: null,
    translation: null,
  };
}

function setup(
  page: LocalArticleContent = { status: "ready", content: { nodes: ["全文"], source: "page" } },
) {
  let articleId: string | null = "a";
  const downloads: { name: string; text: string }[] = [];
  const exported: { title: string | null; nodes: unknown }[] = [];
  /** 書き出し（画像を取る間）を止めておき、テストから終わらせる */
  const pending: (() => void)[] = [];
  const reads: string[] = [];
  const tools: ExportTools = {
    exportArticle: (async (meta: { title: string | null }, nodes: unknown, format: string) => {
      exported.push({ title: meta.title, nodes });
      await new Promise<void>((resolve) => pending.push(resolve));
      return { name: `${meta.title}.${format}`, type: "text/plain", text: JSON.stringify(nodes) };
    }) as unknown as ExportTools["exportArticle"],
    fetchImageAsDataUrl: async () => null,
    downloadText: (name: string, _type: string, text: string) => downloads.push({ name, text }),
  };
  const exporter = new ArticleExport(
    {
      client: {
        getArticleContent: async (id) => {
          reads.push(id);
          return page;
        },
      },
    },
    () => articleId,
    async () => tools,
  );
  const request = (translatedNodes: unknown[] | null = null) => ({
    article: article("a"),
    title: "見出し",
    feedTitle: "フィード",
    translatedNodes: translatedNodes as never,
  });
  const finish = async () => {
    for (let i = 0; i < 10 && pending.length === 0; i += 1) await Promise.resolve();
    pending.shift()?.();
  };
  return {
    exporter,
    downloads,
    exported,
    reads,
    request,
    finish,
    switchTo: (id: string | null) => {
      articleId = id;
    },
  };
}

describe("書き出し", () => {
  test("原文を出していれば、手元の全文を見出しのタイトルで書き出す", async () => {
    const { exporter, downloads, exported, reads, request, finish } = setup();
    const done = exporter.download("html", request());
    expect(exporter.exporting).toBe("html");
    await finish();
    expect(await done).toBe(true);
    expect(reads).toEqual(["a"]);
    expect(exported).toEqual([{ title: "見出し", nodes: ["全文"] }]);
    expect(downloads).toEqual([{ name: "見出し.html", text: '["全文"]' }]);
    expect(exporter.exporting).toBeNull();
  });

  test("訳した本文を出していれば、全文を読まずにそれを書き出す", async () => {
    const { exporter, downloads, reads, request, finish } = setup();
    const done = exporter.download("markdown", request(["訳した本文"]));
    await finish();
    expect(await done).toBe(true);
    expect(reads).toEqual([]);
    expect(downloads).toEqual([{ name: "見出し.markdown", text: '["訳した本文"]' }]);
  });

  test("書き出している間に記事を替えたら、ダウンロードさせない", async () => {
    const { exporter, downloads, request, finish, switchTo } = setup();
    const done = exporter.download("html", request());
    switchTo("b");
    exporter.open();
    await finish();
    expect(await done).toBe(false);
    expect(downloads).toEqual([]);
    expect(exporter.exporting).toBeNull();
    expect(exporter.error).toBeNull();
  });

  test("書き出している間は、次の書き出しを受けない", async () => {
    const { exporter, exported, request, finish } = setup();
    const first = exporter.download("html", request());
    expect(await exporter.download("markdown", request())).toBe(false);
    await finish();
    expect(await first).toBe(true);
    expect(exported).toHaveLength(1);
  });

  test("全文が手元になければ、理由を出してダウンロードさせない", async () => {
    const { exporter, downloads, request } = setup({ status: "missing" });
    expect(await exporter.download("html", request())).toBe(false);
    expect(exporter.error).toBe("全文が手元にないため、書き出せませんでした。");
    expect(downloads).toEqual([]);
    expect(exporter.exporting).toBeNull();
  });

  test("記事を替えたら、形式を選ぶ段と理由を捨てる", async () => {
    const { exporter, request } = setup({ status: "missing" });
    await exporter.download("html", request());
    exporter.choosing = true;
    exporter.open();
    expect(exporter.choosing).toBe(false);
    expect(exporter.error).toBeNull();
  });

  test("書き出しの途中で失敗したら、理由を出し、ダウンロードさせず、また押せる", async () => {
    const { exporter, downloads, request } = setup();
    const failing = new ArticleExport(
      {
        client: {
          getArticleContent: async () => ({
            status: "ready",
            content: { nodes: ["全文"], source: "page" },
          }),
        },
      },
      () => "a",
      async () => {
        throw new Error("読めない");
      },
    );
    expect(await failing.download("html", request())).toBe(false);
    expect(failing.error).toBe("書き出せませんでした。");
    expect(failing.exporting).toBeNull();
    expect(downloads).toEqual([]);
    expect(exporter.exporting).toBeNull();
  });
});
