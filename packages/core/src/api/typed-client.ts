import type { Client } from "openapi-fetch";
import type { paths } from "./schema.gen";

/**
 * 生成した OpenAPI の型（schema.gen.ts）で呼ぶ、sendo の API のクライアント。
 *
 * 型は openapi-fetch の Client をそのまま使い、動きは、このリポジトリが使う分だけを自分で持つ
 * （openapi-fetch は gzip 後 約 2.3KB あり、アカウントの窓口（account.ts）を通して、最初の画面の JS に
 * 入るため。docs/decisions/performance.md の 1）。動きは openapi-fetch 0.17 の既定に合わせる
 *
 * - パスの {名前} は、params.path の値を encodeURIComponent して埋める（値がなければそのまま残す）
 * - params.query は、名前=encodeURIComponent(値) を & でつなぐ。undefined と null の値、空の配列は
 *   送らない。配列は名前を繰り返す（form、explode）。object の値は扱わない（失敗にする）
 * - body は bodySerializer（既定は JSON.stringify）で文字にし、Content-Type の既定を application/json に
 *   する。headers で渡したものが優先する
 * - 応答：204、HEAD、本文の長さが 0（chunked でない）なら、成功は data、失敗は error を undefined にする。
 *   成功は本文を JSON として読む（Content-Length がなく本文が空なら undefined）。失敗は本文を JSON として
 *   読み、読めなければ文字のまま error にする
 * - ミドルウェア、parseAs、querySerializer、pathSerializer、params.header は使わないので持たない
 */

export type ApiClient = Client<paths>;

interface CallInit extends Omit<RequestInit, "body" | "headers" | "method"> {
  params?: { path?: Record<string, unknown>; query?: Record<string, unknown> };
  body?: unknown;
  headers?: Record<string, string>;
  bodySerializer?: (body: never) => BodyInit;
}

export function createApiClient(
  baseUrl: string,
  fetch: (request: Request) => Promise<Response>,
): ApiClient {
  async function call(method: string, path: string, init: CallInit = {}) {
    const { params = {}, body, headers, bodySerializer, ...rest } = init;
    const serialized =
      body === undefined
        ? undefined
        : bodySerializer !== undefined
          ? bodySerializer(body as never)
          : JSON.stringify(body);
    const finalHeaders = new Headers();
    if (serialized !== undefined) finalHeaders.set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(headers ?? {})) finalHeaders.set(name, value);
    const request = new Request(toUrl(baseUrl, path, params), {
      redirect: "follow",
      ...rest,
      method,
      body: serialized ?? null,
      headers: finalHeaders,
    });
    const response = await fetch(request);
    const contentLength = response.headers.get("Content-Length");
    if (
      response.status === 204 ||
      method === "HEAD" ||
      (contentLength === "0" && !response.headers.get("Transfer-Encoding")?.includes("chunked"))
    ) {
      return response.ok ? { data: undefined, response } : { error: undefined, response };
    }
    if (response.ok) {
      if (contentLength) return { data: await response.json(), response };
      const raw = await response.text();
      return { data: raw ? JSON.parse(raw) : undefined, response };
    }
    let error: unknown = await response.text();
    try {
      error = JSON.parse(error as string);
    } catch {
      // JSON でなければ文字のまま
    }
    return { error, response };
  }

  const client = {
    GET: (path: string, init?: CallInit) => call("GET", path, init),
    PUT: (path: string, init?: CallInit) => call("PUT", path, init),
    POST: (path: string, init?: CallInit) => call("POST", path, init),
    DELETE: (path: string, init?: CallInit) => call("DELETE", path, init),
    PATCH: (path: string, init?: CallInit) => call("PATCH", path, init),
  };
  // 型は openapi-fetch の Client。使わない呼び方（OPTIONS、HEAD、TRACE、request、use、eject）は持たない
  return client as unknown as ApiClient;
}

function toUrl(baseUrl: string, path: string, params: NonNullable<CallInit["params"]>): string {
  const filled = path.replace(/\{([^{}]+)\}/g, (match, name: string) => {
    const value = params.path?.[name];
    return value === undefined || value === null ? match : encodeURIComponent(String(value));
  });
  const search: string[] = [];
  for (const [name, value] of Object.entries(params.query ?? {})) {
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === "object" && item !== null) {
        throw new Error(`クエリの ${name} に object は渡せない`);
      }
      search.push(`${name}=${encodeURIComponent(String(item))}`);
    }
  }
  return search.length === 0 ? `${baseUrl}${filled}` : `${baseUrl}${filled}?${search.join("&")}`;
}
