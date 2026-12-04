import { readFile } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { EMBED_ORIGIN_META } from "../../embed-origin";
import {
  contentSecurityPolicy,
  securityHeaders,
  speakerdeckEmbedPageHeaders,
  xEmbedPageHeaders,
  youtubeEmbedPageHeaders,
} from "../../security-headers";
import { loadEmbedPages, withEmbedOrigin } from "../../server/assets";
import { type Env, parseEmbedOrigin } from "../../server/config";
import type { Assets } from "../../server/static";
import {
  type FakeSendo,
  fixtureAssets,
  type RunningReader,
  startFakeSendo,
  startReader,
} from "./helpers";

/**
 * 記事の中の埋め込みの隔離フレームのオリジン（docs/decisions/embeds.md の 3）。設定の確かめ、ホスト名の振り分け、
 * reader の CSP、index.html と sw.js の書き換えを、本物の HTTP で確かめる
 */

const ORIGIN = "https://embed.example";
const X_EMBED_DIR = fileURLToPath(new URL("../../x-embed", import.meta.url));
const X_EMBED_HTML = await readFile(`${X_EMBED_DIR}/index.html`, "utf8");
const X_EMBED_JS = await readFile(`${X_EMBED_DIR}/embed.js`, "utf8");
const YOUTUBE_HTML = await readFile(`${X_EMBED_DIR}/youtube.html`, "utf8");
const YOUTUBE_JS = await readFile(`${X_EMBED_DIR}/youtube.js`, "utf8");
const SPEAKERDECK_HTML = await readFile(`${X_EMBED_DIR}/speakerdeck.html`, "utf8");
const SPEAKERDECK_JS = await readFile(`${X_EMBED_DIR}/speakerdeck.js`, "utf8");
const INDEX = "<!doctype html><html><head><title>Sendo</title></head><body></body></html>";
/** injectManifest（workbox-build）が差し込む precache の一覧の形 */
const SW =
  'self.x=[{"revision":"b5e4d4f396d67e7a1e14a25c33a5efa9","url":"manifest.webmanifest"},' +
  '{"revision":"0c2a02240a51df2b98c6e69fb36d965c","url":"index.html"},' +
  '{"revision":null,"url":"assets/index-abc.js"}];';
const INDEX_ENTRY = /\{"revision":"([0-9a-f]+)","url":"index\.html"\}/;

let built: Assets;
beforeAll(async () => {
  built = await fixtureAssets({
    "index.html": INDEX,
    "sw.js": SW,
    "manifest.webmanifest": "{}",
    "assets/index-abc.js": "console.log(1)",
  });
});

const running: Array<FakeSendo | RunningReader> = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((item) => item.close()));
});

/** 設定を読んで、本番の main.ts と同じ順で組み立てて動かす。文字だけなら EMBED_ORIGIN の値 */
async function start(value: string | undefined | Env) {
  const env: Env = typeof value === "object" ? value : { EMBED_ORIGIN: value };
  const sendo = await startFakeSendo((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"from":"sendo"}');
  });
  const embedOrigin = parseEmbedOrigin(env);
  const assets =
    embedOrigin === null
      ? built
      : await withEmbedOrigin(
          built,
          embedOrigin,
          contentSecurityPolicy("production", { embedOrigin }),
        );
  // 本番の main.ts と同じく、設定があるときだけ、隔離フレームのページを読む
  const embedPages = embedOrigin === null ? undefined : await loadEmbedPages(X_EMBED_DIR);
  const reader = await startReader(assets, sendo.origin, { embedOrigin, embedPages });
  running.push(sendo, reader);
  return { sendo, reader };
}

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

/** Host を決めて、reader に送る（手前のリバースプロキシが Host を書き換えずに渡した形） */
function send(
  origin: string,
  path: string,
  host: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${origin}${path}`, {
      method: options.method ?? "GET",
      setHost: false,
      headers: { host, ...options.headers },
    });
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

describe("EMBED_ORIGIN", () => {
  const name = "EMBED_ORIGIN";
  test("なければ、未設定", () => {
    expect(parseEmbedOrigin({})).toBeNull();
    expect(parseEmbedOrigin({ [name]: undefined })).toBeNull();
    expect(parseEmbedOrigin({ [name]: "" })).toBeNull();
    expect(parseEmbedOrigin({ [name]: "  " })).toBeNull();
  });

  test.each([
    ["https://embed.example", "https://embed.example"],
    ["https://embed.example/", "https://embed.example"],
    [" https://embed.example ", "https://embed.example"],
    ["https://x-embed.reader.example:8443", "https://x-embed.reader.example:8443"],
  ])("%s を受ける", (value, origin) => {
    expect(parseEmbedOrigin({ [name]: value })).toBe(origin);
  });

  test.each([
    // コンテナは https だけ。開発用の http も受けない
    "http://localhost:5174",
    "http://127.0.0.1",
    "https://embed.example/.",
    "https://a..b",
    "http://embed.example",
    "ftp://embed.example",
    "https://embed.example/x-embed",
    "https://embed.example/?",
    "https://embed.example/?a=1",
    "https://embed.example/#",
    "https://embed.example#id=1",
    "https://user@embed.example",
    "https://user:pass@embed.example",
    "https://*.example",
    "https://embed_example.com",
    "https://embed.example.",
    "https://[::1]",
    "embed.example",
    "not a url",
  ])("%s は受けず、起動しない", (value) => {
    expect(() => parseEmbedOrigin({ [name]: value })).toThrow(
      new RegExp(`^${name} must be an https origin`),
    );
  });
});

describe("前の名前の X_EMBED_ORIGIN（読まない）", () => {
  test.each([
    ORIGIN,
    // 形の合わない値も、確かめずに無視する（起動を止めない）
    "http://embed.example",
    "not a url",
  ])("X_EMBED_ORIGIN=%s だけなら、未設定", (value) => {
    expect(parseEmbedOrigin({ X_EMBED_ORIGIN: value })).toBeNull();
  });

  test.each([
    [ORIGIN, ORIGIN],
    [ORIGIN, "https://other.example"],
    [ORIGIN, "http://embed.example"],
  ])("EMBED_ORIGIN=%s と X_EMBED_ORIGIN=%s なら、EMBED_ORIGIN を使う", (current, legacy) => {
    expect(parseEmbedOrigin({ EMBED_ORIGIN: current, X_EMBED_ORIGIN: legacy })).toBe(ORIGIN);
  });

  test("EMBED_ORIGIN が空白だけなら、X_EMBED_ORIGIN があっても未設定", () => {
    expect(parseEmbedOrigin({ EMBED_ORIGIN: " ", X_EMBED_ORIGIN: ORIGIN })).toBeNull();
  });
});

describe("隔離フレームのホスト名への要求", () => {
  test.each([
    "/index.html",
    "/embed.js/",
    "/x-embed/embed.js",
    "/api/v1/me",
    "/api/v1/sync/updates",
    "/oauth/token",
    "/oauth/authorize",
    "/mcp",
    "/healthz",
    "/settings",
    "/sw.js",
    "/manifest.webmanifest",
    "/assets/index-abc.js",
  ])("%s は 404。sendo へ中継せず、reader の画面も返さない", async (path) => {
    const { sendo, reader } = await start(ORIGIN);
    const answer = await send(reader.origin, path, "embed.example");
    expect(answer.status).toBe(404);
    expect(answer.body).not.toContain("Sendo");
    expect(answer.body).not.toContain("from");
    expect(sendo.received).toEqual([]);
  });

  test("HEAD も 404。GET ／ HEAD のほかは 405", async () => {
    const { sendo, reader } = await start(ORIGIN);
    expect(
      (await send(reader.origin, "/api/v1/me", "embed.example", { method: "HEAD" })).status,
    ).toBe(404);
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      for (const path of ["/api/v1/auth/logout", "/", "/embed.js"]) {
        const answer = await send(reader.origin, path, "embed.example", { method });
        expect(answer.status, `${method} ${path}`).toBe(405);
        expect(answer.headers.allow).toBe("GET, HEAD");
      }
    }
    expect(sendo.received).toEqual([]);
  });

  test.each([
    "embed.example",
    "EMBED.Example",
    "embed.example:443",
    "embed.example:8080",
    "embed.example.",
    "Embed.Example.:443",
  ])("Host が %s でも、隔離フレームのホスト名として扱う", async (host) => {
    const { sendo, reader } = await start(ORIGIN);
    expect((await send(reader.origin, "/api/v1/me", host)).status).toBe(404);
    expect((await send(reader.origin, "/", host)).body).toBe(X_EMBED_HTML);
    expect(sendo.received).toEqual([]);
  });

  test.each(["reader.example", "embed.example.reader.example", "x-embed.example", "example"])(
    "ほかのホスト名（%s）は、今までどおり reader の画面と sendo への中継",
    async (host) => {
      const { sendo, reader } = await start(ORIGIN);
      const page = await send(reader.origin, "/settings", host);
      expect(page.status).toBe(200);
      expect(page.body).toContain("<title>Sendo</title>");
      const api = await send(reader.origin, "/api/v1/me", host);
      expect(api.body).toBe('{"from":"sendo"}');
      expect(sendo.received).toHaveLength(1);
    },
  );

  test("WebSocket の Upgrade は、sendo のパスでも断る", async () => {
    const { sendo, reader } = await start(ORIGIN);
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${reader.origin}/api/v1/sync/updates`, {
        setHost: false,
        headers: {
          host: "embed.example",
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
      request.on("upgrade", (response, socket) => {
        socket.destroy();
        resolve(response.statusCode ?? 0);
      });
      request.on("response", (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on("error", reject);
      request.end();
    });
    expect(status).toBe(404);
    expect(sendo.received).toEqual([]);
  });
});

describe("隔離フレームのページ", () => {
  test("隔離フレームのホスト名の / と /embed.js は、隔離フレームのページを、ページのヘッダーで返す", async () => {
    const { sendo, reader } = await start(ORIGIN);
    const page = await send(reader.origin, "/", "embed.example");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.body).toBe(X_EMBED_HTML);
    const script = await send(reader.origin, "/embed.js", "embed.example");
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script.body).toBe(X_EMBED_JS);
    for (const answer of [page, script]) {
      for (const [name, value] of Object.entries(xEmbedPageHeaders())) {
        expect(answer.headers[name.toLowerCase()]).toBe(value);
      }
      expect(answer.headers["content-security-policy"]).toBe(
        "default-src 'none'; script-src 'self' https://platform.twitter.com; frame-src https://platform.twitter.com; base-uri 'none'; form-action 'none'",
      );
      // reader の CSP（frame-ancestors 'none'、Trusted Types）は付かない
      expect(answer.headers["content-security-policy"]).not.toContain("frame-ancestors");
      expect(answer.headers["content-security-policy"]).not.toContain("trusted-types");
      expect(answer.headers["permissions-policy"]).toBe(
        securityHeaders("production")["Permissions-Policy"],
      );
    }
    expect(sendo.received).toEqual([]);
  });

  test("隔離フレームのホスト名の /youtube と /youtube.js は、YouTube のページを、YouTube のページのヘッダーで返す", async () => {
    const { sendo, reader } = await start(ORIGIN);
    const page = await send(reader.origin, "/youtube", "embed.example");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.body).toBe(YOUTUBE_HTML);
    const script = await send(reader.origin, "/youtube.js", "embed.example");
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script.body).toBe(YOUTUBE_JS);
    for (const answer of [page, script]) {
      for (const [name, value] of Object.entries(youtubeEmbedPageHeaders())) {
        expect(answer.headers[name.toLowerCase()]).toBe(value);
      }
      expect(answer.headers["content-security-policy"]).toBe(
        "default-src 'none'; script-src 'self'; frame-src https://www.youtube-nocookie.com; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
      );
      // YouTube の埋め込みは Referer がないと再生しないので、隔離フレームのオリジンだけを送らせる
      expect(answer.headers["referrer-policy"]).toBe("strict-origin");
      expect(answer.headers["x-content-type-options"]).toBe("nosniff");
      // X は許さない。reader の CSP（frame-ancestors 'none'）も付かない
      expect(answer.headers["content-security-policy"]).not.toContain("twitter");
      expect(answer.headers["content-security-policy"]).not.toContain("frame-ancestors");
      expect(answer.headers["permissions-policy"]).toBe(
        securityHeaders("production")["Permissions-Policy"],
      );
    }
    // X のページには、YouTube を許さない
    const x = await send(reader.origin, "/", "embed.example");
    expect(x.headers["content-security-policy"]).not.toContain("youtube");
    expect(x.headers["referrer-policy"]).toBe("no-referrer");
    expect(sendo.received).toEqual([]);
  });

  test("隔離フレームのホスト名の /speakerdeck と /speakerdeck.js は、Speaker Deck のページを、Speaker Deck のページのヘッダーで返す", async () => {
    const { sendo, reader } = await start(ORIGIN);
    const page = await send(reader.origin, "/speakerdeck", "embed.example");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.body).toBe(SPEAKERDECK_HTML);
    const script = await send(reader.origin, "/speakerdeck.js", "embed.example");
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script.body).toBe(SPEAKERDECK_JS);
    for (const answer of [page, script]) {
      for (const [name, value] of Object.entries(speakerdeckEmbedPageHeaders())) {
        expect(answer.headers[name.toLowerCase()]).toBe(value);
      }
      // 許すのは speakerdeck.com のプレイヤーの iframe だけ
      expect(answer.headers["content-security-policy"]).toBe(
        "default-src 'none'; script-src 'self'; frame-src https://speakerdeck.com; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
      );
      // プレイヤーは Referer がなくても返るので、隔離フレームのオリジンも送らない
      expect(answer.headers["referrer-policy"]).toBe("no-referrer");
      expect(answer.headers["x-content-type-options"]).toBe("nosniff");
      // X と YouTube は許さない。reader の CSP（frame-ancestors 'none'）も付かない
      expect(answer.headers["content-security-policy"]).not.toContain("twitter");
      expect(answer.headers["content-security-policy"]).not.toContain("youtube");
      expect(answer.headers["content-security-policy"]).not.toContain("frame-ancestors");
      expect(answer.headers["permissions-policy"]).toBe(
        securityHeaders("production")["Permissions-Policy"],
      );
    }
    // X と YouTube のページには、Speaker Deck を許さない
    for (const path of ["/", "/youtube"]) {
      const other = await send(reader.origin, path, "embed.example");
      expect(other.headers["content-security-policy"], path).not.toContain("speakerdeck");
    }
    expect(sendo.received).toEqual([]);
  });

  test("隔離フレームのホスト名のほかのパス（/youtube.html、/youtube/、/speakerdeck.html など）は 404", async () => {
    const { sendo, reader } = await start(ORIGIN);
    for (const path of [
      ...["/youtube.html", "/youtube/", "/index.html", "/YouTube"],
      ...["/speakerdeck.html", "/speakerdeck/", "/SpeakerDeck", "/speakerdeck.js/"],
    ]) {
      const answer = await send(reader.origin, path, "embed.example");
      expect(answer.status, path).toBe(404);
      expect(answer.body).not.toBe(YOUTUBE_HTML);
      expect(answer.body).not.toBe(SPEAKERDECK_HTML);
    }
    expect(sendo.received).toEqual([]);
  });

  test("HEAD は本文なしで返す。キャッシュは毎回確かめさせ、変わっていなければ 304", async () => {
    const { reader } = await start(ORIGIN);
    for (const path of [
      "/",
      "/embed.js",
      "/youtube",
      "/youtube.js",
      "/speakerdeck",
      "/speakerdeck.js",
    ]) {
      const head = await send(reader.origin, path, "embed.example", { method: "HEAD" });
      expect(head.status, path).toBe(200);
      expect(head.body).toBe("");
      const first = await send(reader.origin, path, "embed.example");
      expect(first.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
      const etag = String(first.headers.etag);
      expect(etag).toMatch(/^"[\w-]+"$/);
      const second = await send(reader.origin, path, "embed.example", {
        headers: { "if-none-match": etag },
      });
      expect(second.status, path).toBe(304);
      const expected = path.startsWith("/youtube")
        ? youtubeEmbedPageHeaders()
        : path.startsWith("/speakerdeck")
          ? speakerdeckEmbedPageHeaders()
          : xEmbedPageHeaders();
      expect(second.headers["content-security-policy"]).toBe(expected["Content-Security-Policy"]);
    }
  });

  test("reader のホスト名で /embed.js ／ /youtube ／ /youtube.js ／ /speakerdeck ／ /speakerdeck.js を要求しても、隔離フレームのページは返らない", async () => {
    const { reader } = await start(ORIGIN);
    const answer = await send(reader.origin, "/embed.js", "reader.example");
    expect(answer.body).not.toBe(X_EMBED_JS);
    expect(answer.body).toContain("<title>Sendo</title>");
    for (const path of ["/youtube", "/youtube.js"]) {
      const other = await send(reader.origin, path, "reader.example");
      expect(other.body).not.toBe(YOUTUBE_HTML);
      expect(other.body).not.toBe(YOUTUBE_JS);
      expect(other.body).toContain("<title>Sendo</title>");
    }
    for (const path of ["/speakerdeck", "/speakerdeck.js"]) {
      const other = await send(reader.origin, path, "reader.example");
      expect(other.body).not.toBe(SPEAKERDECK_HTML);
      expect(other.body).not.toBe(SPEAKERDECK_JS);
      expect(other.body).toContain("<title>Sendo</title>");
    }
  });

  test("設定がないときは、どのホスト名でも、隔離フレームのページは返らない", async () => {
    const { reader } = await start(undefined);
    for (const host of ["embed.example", "reader.example"]) {
      expect((await send(reader.origin, "/", host)).body).not.toBe(X_EMBED_HTML);
      expect((await send(reader.origin, "/embed.js", host)).body).not.toBe(X_EMBED_JS);
      expect((await send(reader.origin, "/youtube", host)).body).not.toBe(YOUTUBE_HTML);
      expect((await send(reader.origin, "/youtube.js", host)).body).not.toBe(YOUTUBE_JS);
      expect((await send(reader.origin, "/speakerdeck", host)).body).not.toBe(SPEAKERDECK_HTML);
      expect((await send(reader.origin, "/speakerdeck.js", host)).body).not.toBe(SPEAKERDECK_JS);
    }
  });
});

describe("reader の画面", () => {
  test("設定があるとき、CSP に frame-src が 1 つ入り、ほかのディレクティブは変わらない", async () => {
    const { reader } = await start(ORIGIN);
    for (const path of ["/", "/settings", "/assets/index-abc.js", "/sw.js"]) {
      const answer = await send(reader.origin, path, "reader.example");
      expect(answer.headers["content-security-policy"], path).toBe(
        `${contentSecurityPolicy("production")}; frame-src ${ORIGIN}`,
      );
    }
  });

  test("設定があるとき、index.html に <meta> が 1 つ入り、sw.js の index.html の revision が替わる", async () => {
    const { reader } = await start(ORIGIN);
    const page = await send(reader.origin, "/", "reader.example");
    expect(page.body.split(EMBED_ORIGIN_META)).toHaveLength(2);
    expect(page.body).toContain(`<meta name="${EMBED_ORIGIN_META}" content="${ORIGIN}"></head>`);
    // SPA の代わりの index.html も同じ
    expect((await send(reader.origin, "/feeds/abc", "reader.example")).body).toBe(page.body);

    const sw = (await send(reader.origin, "/sw.js", "reader.example")).body;
    const revision = INDEX_ENTRY.exec(sw)?.[1];
    expect(revision).toMatch(/^[0-9a-f]{32}$/);
    expect(revision).not.toBe("0c2a02240a51df2b98c6e69fb36d965c");
    // ほかのファイルの revision は変えない
    expect(sw.replace(INDEX_ENTRY, "")).toBe(SW.replace(INDEX_ENTRY, ""));
  });

  test("前の名前の X_EMBED_ORIGIN だけなら、未設定と同じ画面（CSP、index.html、sw.js はビルドのまま）を返す", async () => {
    const screen = async (env: Env) => {
      const { reader } = await start(env);
      const page = await send(reader.origin, "/", "reader.example");
      const sw = await send(reader.origin, "/sw.js", "reader.example");
      const embed = await send(reader.origin, "/", "embed.example");
      return {
        csp: page.headers["content-security-policy"],
        html: page.body,
        sw: sw.body,
        embed: embed.body,
      };
    };
    const unset = await screen({});
    expect(unset.csp).toBe(contentSecurityPolicy("production"));
    expect(unset.html).toBe(INDEX);
    expect(unset.sw).toBe(SW);
    const legacy = await screen({ X_EMBED_ORIGIN: ORIGIN });
    expect(legacy.csp).toBe(unset.csp);
    expect(legacy.html).toBe(INDEX);
    expect(legacy.sw).toBe(SW);
    // 隔離フレームのホスト名でも、隔離フレームのページは返さない
    expect(legacy.embed).not.toBe(X_EMBED_HTML);
  });

  test("両方あるときは、EMBED_ORIGIN だけで書き換える", async () => {
    const page = async (env: Env) => {
      const { reader } = await start(env);
      return (await send(reader.origin, "/", "reader.example")).body;
    };
    const current = await page({ EMBED_ORIGIN: ORIGIN });
    expect(await page({ EMBED_ORIGIN: ORIGIN, X_EMBED_ORIGIN: "https://other.example" })).toBe(
      current,
    );
  });

  test("index.html と sw.js の ETag も、書き換えたあとの中身で変わる（304 を返さない）", async () => {
    const before = await start(undefined);
    const old = await send(before.reader.origin, "/sw.js", "reader.example");
    const after = await start(ORIGIN);
    const changed = await send(after.reader.origin, "/sw.js", "reader.example", {
      headers: { "if-none-match": String(old.headers.etag) },
    });
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(old.headers.etag);
  });

  test("設定の値を変えると revision も変わり、同じ値なら起動し直しても同じ", async () => {
    const revision = async (value: string) => {
      const { reader } = await start(value);
      const sw = (await send(reader.origin, "/sw.js", "reader.example")).body;
      return INDEX_ENTRY.exec(sw)?.[1];
    };
    const first = await revision(ORIGIN);
    expect(await revision(ORIGIN)).toBe(first);
    expect(await revision("https://other.example")).not.toBe(first);
  });

  test("値は、HTML の属性としてエスケープして埋める", async () => {
    // 確かめを通った値には記号が入らないが、埋める関数そのものもエスケープする
    const assets = await withEmbedOrigin(built, 'https://a"><script>', "default-src 'none'");
    const html = new TextDecoder().decode(assets.get("/index.html")?.identity.body);
    expect(html).toContain('content="https://a&quot;&gt;&lt;script&gt;"');
    expect(html).not.toContain("<script>");
  });

  test("未設定なら、今と同じ（CSP に frame-src がなく、index.html と sw.js は 1 バイトも変わらない）", async () => {
    const { sendo, reader } = await start(undefined);
    const page = await send(reader.origin, "/", "embed.example");
    expect(page.status).toBe(200);
    expect(page.body).toBe(INDEX);
    expect(page.headers["content-security-policy"]).toBe(
      securityHeaders("production")["Content-Security-Policy"],
    );
    expect(page.headers["content-security-policy"]).not.toContain("frame-src");
    expect((await send(reader.origin, "/sw.js", "embed.example")).body).toBe(SW);
    expect((await send(reader.origin, "/api/v1/me", "embed.example")).body).toBe(
      '{"from":"sendo"}',
    );
    expect(sendo.received).toHaveLength(1);
  });
});

describe("書き換える場所が見つからないとき", () => {
  test.each([
    ["sw.js に index.html の項目がない", { "index.html": INDEX, "sw.js": "self.x=[];" }],
    [
      "sw.js に index.html の項目が 2 つある",
      {
        "index.html": INDEX,
        "sw.js": '[{"revision":"aa","url":"index.html"},{"revision":"bb","url":"index.html"}]',
      },
    ],
    [
      "generateSW の出力の形（探さない）",
      { "index.html": INDEX, "sw.js": '[{url:"index.html",revision:"aa"}]' },
    ],
    ["sw.js がない", { "index.html": INDEX }],
    [
      "index.html に </head> がない",
      { "index.html": "<!doctype html><title>Sendo</title>", "sw.js": SW },
    ],
  ])("%s なら、設定があると起動しない", async (_name, files) => {
    const assets = await fixtureAssets(files);
    await expect(
      withEmbedOrigin(assets, ORIGIN, contentSecurityPolicy("production")),
    ).rejects.toThrow();
  });
});
