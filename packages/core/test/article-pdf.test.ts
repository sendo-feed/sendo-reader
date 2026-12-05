import { describe, expect, test } from "vitest";
import { createArticlePdfApi } from "../src";
import { setup } from "./helpers";

// PDF の記事（docs/decisions/pdf.md）。PDF があることは全文と一緒に手元に置き、PDF そのものは画面の
// スレッドの窓口（createArticlePdfApi）で、開いたときだけ取る

const PDF = new TextEncoder().encode("%PDF-1.4\n% test\n%%EOF\n");

async function seeded() {
  const context = await setup();
  const feed = context.server.subscribe({ url: "https://example.com/feed.xml" });
  return { ...context, feed };
}

describe("PDF の記事の全文", () => {
  test("全文の応答の PDF の印を全文と一緒に置き、オフラインでも手元から PDF の記事と分かる", async () => {
    const { server, core, feed } = await seeded();
    const article = server.deliver(feed.id, { url: "https://example.com/a.pdf", summary: "要約" });
    server.pageContents.set(article.id, "<p>抜いた文字</p>");
    server.pdfs.set(article.id, PDF);
    await core.sync();
    const expected = {
      source: "page",
      nodes: [{ tag: "p", children: ["抜いた文字"] }],
      pdf: true,
    };
    expect(await core.fetchArticleContent(article.id, "page")).toEqual(expected);
    server.failNext("network", "network");
    expect(await core.getArticleContent(article.id, "page")).toEqual({
      status: "ready",
      content: expected,
    });
    expect(await core.fetchArticleContent(article.id, "page")).toEqual(expected);
    // 全文を取っても、PDF そのものは取らない
    expect(server.pdfRequests).toEqual([]);
  });

  test("文字が抜けていない PDF（html が空）も、空の全文として返す。PDF のない空の全文は今までどおり本文なし", async () => {
    const { server, core, feed } = await seeded();
    const pdf = server.deliver(feed.id, { url: "https://example.com/scan.pdf" });
    server.pdfs.set(pdf.id, PDF);
    const empty = server.deliver(feed.id, { url: "https://example.com/empty" });
    server.pageContents.set(empty.id, "");
    await core.sync();
    expect(await core.fetchArticleContent(pdf.id, "page")).toEqual({
      source: "page",
      nodes: [],
      pdf: true,
    });
    expect(await core.getArticleContent(pdf.id, "page")).toEqual({
      status: "ready",
      content: { source: "page", nodes: [], pdf: true },
    });
    expect(await core.fetchArticleContent(empty.id, "page")).toBeNull();
  });

  test("PDF のない記事の全文には印を付けない。フィードの本文にも付けない", async () => {
    const { server, core, feed } = await seeded();
    const article = server.deliver(feed.id, { content: "<p>フィード</p>" });
    server.pageContents.set(article.id, "<p>全文</p>");
    await core.sync();
    expect(await core.fetchArticleContent(article.id, "page")).toEqual({
      source: "page",
      nodes: [{ tag: "p", children: ["全文"] }],
    });
    expect(await core.fetchArticleContent(article.id)).toEqual({
      source: "feed",
      nodes: [{ tag: "p", children: ["フィード"] }],
    });
  });

  test("先読みは全文と PDF の印を置くが、PDF は取らない", async () => {
    const { server, core, feed } = await seeded();
    const article = server.deliver(feed.id, { url: "https://example.com/a.pdf" });
    server.pageContents.set(article.id, "<p>抜いた文字</p>");
    server.pdfs.set(article.id, PDF);
    await core.sync();
    expect(await core.prefetchArticleContents(1)).toBe(1);
    expect(await core.getArticleContent(article.id, "page")).toMatchObject({
      status: "ready",
      content: { pdf: true },
    });
    expect(server.pdfRequests).toEqual([]);
  });

  test("ログアウトしたら、PDF の印も全文と一緒に消える", async () => {
    const { server, core, db, feed } = await seeded();
    const article = server.deliver(feed.id, { url: "https://example.com/a.pdf" });
    server.pdfs.set(article.id, PDF);
    await core.sync();
    await core.fetchArticleContent(article.id, "page");
    await core.signOut();
    expect(await db.all("select article_id from article_page_contents")).toEqual([]);
  });
});

describe("記事の PDF を取る窓口", () => {
  test("PDF のバイト列を返す。ブラウザーのキャッシュに置かせず、Authorization を付けない", async () => {
    const { server, feed } = await seeded();
    const article = server.deliver(feed.id, { url: "https://example.com/a.pdf" });
    server.pdfs.set(article.id, PDF);
    const requests: Request[] = [];
    const api = createArticlePdfApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return server.fetch(request);
      },
    });
    expect(await api.fetch(article.id)).toEqual(PDF);
    expect(server.pdfRequests).toEqual([article.id]);
    expect(requests.map((request) => [request.url, request.cache])).toEqual([
      [`https://sendo.test/api/v1/articles/${article.id}/pdf`, "no-store"],
    ]);
    expect(requests[0]?.headers.get("authorization")).toBeNull();
  });

  test("PDF がない（no_pdf）、記事がない（not_found）なら null", async () => {
    const { server, feed } = await seeded();
    const article = server.deliver(feed.id, { url: "https://example.com/a" });
    const api = createArticlePdfApi({ baseUrl: "https://sendo.test/api/v1", fetch: server.fetch });
    expect(await api.fetch(article.id)).toBeNull();
    expect(await api.fetch("missing")).toBeNull();
  });

  test("届かなければ network、同時に送れる数を超えた（429）なら投げる。取りやめたら network", async () => {
    const { server, feed } = await seeded();
    const article = server.deliver(feed.id, { url: "https://example.com/a.pdf" });
    server.pdfs.set(article.id, PDF);
    const api = createArticlePdfApi({ baseUrl: "https://sendo.test/api/v1", fetch: server.fetch });
    server.failNext("network");
    await expect(api.fetch(article.id)).rejects.toMatchObject({ kind: "network" });
    const busy = createArticlePdfApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: async () =>
        Response.json(
          { error: { code: "too_many_pdf_responses", message: "busy" } },
          { status: 429, headers: { "retry-after": "5" } },
        ),
    });
    await expect(busy.fetch(article.id)).rejects.toMatchObject({ status: 429 });
    const controller = new AbortController();
    controller.abort();
    await expect(api.fetch(article.id, controller.signal)).rejects.toMatchObject({
      kind: "network",
    });
  });
});
