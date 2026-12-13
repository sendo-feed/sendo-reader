import { describe, expect, test } from "vitest";
import { createSendoTransport } from "../src/api/transport";

/**
 * 型付きのクライアント（src/api/typed-client.ts）。本番と同じく、送る土台（createSendoTransport）の client() から
 * 呼び、sendo に届くリクエストと、呼び出し元が受け取る結果を確かめる
 */

const BASE = "https://sendo.test/api/v1";

function recording(response: () => Response) {
  const requests: Request[] = [];
  const transport = createSendoTransport({
    baseUrl: BASE,
    fetch: async (input) => {
      requests.push(input as Request);
      return response();
    },
  });
  return { transport, requests };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("リクエストの組み立て", () => {
  test("パスの {名前} は、値を encodeURIComponent して埋める", async () => {
    const { transport, requests } = recording(() => new Response(null, { status: 204 }));
    await transport.client().DELETE("/tokens/{id}", { params: { path: { id: "a/b c?" } } });
    expect(requests[0]?.method).toBe("DELETE");
    expect(requests[0]?.url).toBe(`${BASE}/tokens/a%2Fb%20c%3F`);
  });

  test("クエリは名前=値（encodeURIComponent）を & でつなぐ", async () => {
    const { transport, requests } = recording(() => json(200, { items: [] }));
    await transport.client().GET("/admin/job-runs", {
      params: { query: { type: "fetch & parse", limit: 20 } },
    });
    expect(requests[0]?.url).toBe(`${BASE}/admin/job-runs?type=fetch%20%26%20parse&limit=20`);
  });

  test("クエリの null は送らず、配列は名前を繰り返し、空の配列は送らない（form、explode）", async () => {
    const { transport, requests } = recording(() => json(200, { items: [] }));
    await transport.client().GET("/admin/job-runs", {
      params: { query: { type: null, jobId: ["a", "b"], cursor: [] } as never },
    });
    expect(requests[0]?.url).toBe(`${BASE}/admin/job-runs?jobId=a&jobId=b`);
  });

  test("パスの {名前} に値がなければ、そのまま残す", async () => {
    const { transport, requests } = recording(() => new Response(null, { status: 204 }));
    await transport.client().DELETE("/tokens/{id}", { params: { path: {} } as never });
    // Request は URL の { } を %7B %7D にする（openapi-fetch と同じ）
    expect(requests[0]?.url).toBe(`${BASE}/tokens/%7Bid%7D`);
  });

  test("headers は Headers のインスタンスでも渡せる", async () => {
    const { transport, requests } = recording(() => json(200, { imported: 0 }));
    await transport.client().POST("/opml", {
      body: "<opml/>" as never,
      headers: new Headers({ "content-type": "text/x-opml" }) as never,
      bodySerializer: (body: string) => body,
    });
    expect(requests[0]?.headers.get("content-type")).toBe("text/x-opml");
  });

  test("クエリが空なら ? を付けない", async () => {
    const { transport, requests } = recording(() => json(200, { items: [] }));
    await transport.client().GET("/admin/job-runs", { params: { query: {} } });
    expect(requests[0]?.url).toBe(`${BASE}/admin/job-runs`);
  });

  test("body は JSON にし、Content-Type を application/json にする。init の cache も渡す", async () => {
    const { transport, requests } = recording(() => json(201, { ok: true }));
    await transport.client().POST("/tags/rejections", { body: { key: "k" }, cache: "no-store" });
    const request = requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(request?.cache).toBe("no-store");
    expect(await request?.text()).toBe(JSON.stringify({ key: "k" }));
  });

  test("bodySerializer と headers を渡せば、それで送る（Content-Type は headers が勝つ）", async () => {
    const { transport, requests } = recording(() => json(200, { imported: 0 }));
    await transport.client().POST("/opml", {
      body: "<opml/>" as never,
      headers: { "content-type": "text/x-opml" },
      bodySerializer: (body: string) => body,
    });
    expect(requests[0]?.headers.get("content-type")).toBe("text/x-opml");
    expect(await requests[0]?.text()).toBe("<opml/>");
  });

  test("body がなければ Content-Type を付けない", async () => {
    const { transport, requests } = recording(() => json(200, { items: [] }));
    await transport.client().GET("/tokens");
    expect(requests[0]?.headers.get("content-type")).toBeNull();
  });
});

describe("応答の読み方", () => {
  test("成功は本文を JSON として data にする", async () => {
    const { transport } = recording(() => json(200, { items: [{ id: "t1" }] }));
    const { data, error, response } = await transport.client().GET("/tokens");
    expect(data).toEqual({ items: [{ id: "t1" }] });
    expect(error).toBeUndefined();
    expect(response.status).toBe(200);
  });

  test("成功で Content-Length があれば、本文を JSON として読む", async () => {
    const body = JSON.stringify({ items: [] });
    const { transport } = recording(
      () => new Response(body, { status: 200, headers: { "content-length": String(body.length) } }),
    );
    const { data } = await transport.client().GET("/tokens");
    expect(data).toEqual({ items: [] });
  });

  test("204 は data も error も undefined", async () => {
    const { transport } = recording(() => new Response(null, { status: 204 }));
    const result = await transport.client().DELETE("/tokens/{id}", {
      params: { path: { id: "t1" } },
    });
    expect(result.data).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result.response.status).toBe(204);
  });

  test("成功で本文が空なら data は undefined", async () => {
    const { transport } = recording(() => new Response("", { status: 200 }));
    const { data, response } = await transport.client().GET("/tokens");
    expect(data).toBeUndefined();
    expect(response.ok).toBe(true);
  });

  test("失敗は本文を JSON として error にする", async () => {
    const body = { error: { code: "not_found", message: "x" } };
    const { transport } = recording(() => json(404, body));
    const { data, error, response } = await transport.client().GET("/tokens");
    expect(data).toBeUndefined();
    expect(error).toEqual(body);
    expect(response.status).toBe(404);
  });

  test("失敗の本文が JSON でなければ、文字のまま error にする", async () => {
    const { transport } = recording(() => new Response("Bad Gateway", { status: 502 }));
    const { error } = await transport.client().GET("/tokens");
    expect(error).toBe("Bad Gateway");
  });

  test("失敗で本文の長さが 0 なら error は undefined", async () => {
    const { transport } = recording(
      () => new Response(null, { status: 500, headers: { "content-length": "0" } }),
    );
    const { data, error, response } = await transport.client().GET("/tokens");
    expect(data).toBeUndefined();
    expect(error).toBeUndefined();
    expect(response.status).toBe(500);
  });
});
