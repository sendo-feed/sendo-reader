import { describe, expect, test } from "vitest";
import { ACCOUNT_CHANGED, ApiError } from "../src";
import { createSendoApi } from "../src/api/client";
import { readUserHealth } from "../src/user-health";
import { breakResponseBody } from "./broken-response";
import { setup } from "./helpers";

/**
 * 利用者の健全性の指標の今の判定（docs/decisions/dashboard-issues.md の 8、sendo の docs/decisions/user-health.md
 * の 6・7）。画面は ReaderCore の checkUserHealth（ワーカー越し）で読む
 */

const USER_B = { id: "user-b", email: "b@example.com" };
const JUDGED = "2026-11-01T00:00:00.000Z";

function healthRequests(requests: readonly string[]): string[] {
  return requests.filter((request) => request.startsWith("GET /health"));
}

function sentWorkspaceIds(requests: readonly string[]): (string | null)[] {
  return healthRequests(requests).map((request) =>
    new URL(request.slice("GET ".length), "https://sendo.test").searchParams.get("workspaceIds"),
  );
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("形の違う応答の失敗の種類と文（api/shape.ts）", () => {
  test.each([
    [
      "必須の項目がない",
      ({ health: _, ...rest }: Record<string, unknown>) => rest,
      "sendo の利用者の健全性の指標の応答の形が違う（health）",
    ],
    [
      "配列のはずが文字列",
      (body: Record<string, unknown>) => ({ ...body, health: "none" }),
      "sendo の利用者の健全性の指標の応答の形が違う（health）",
    ],
  ])("%s", async (_, change, message) => {
    const { server, core } = await setup();
    breakResponseBody(server, "GET /health", change);
    const error = await core.checkUserHealth("user-1", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "server", message });
  });
});

describe("checkUserHealth", () => {
  test("読む前に同じ人かを確かめ、指標と対象を sendo の順のまま返す（All では workspaceIds を付けない）", async () => {
    const { server, core } = await setup();
    // 知らない項目と、判定した時刻のない指標は今の OpenAPI の外なので、応答を替えて渡す
    const sent = [
      {
        metric: "subscription-fetch-failure",
        state: "critical",
        value: 4560,
        unit: "minutes",
        judgedAt: JUDGED,
        description: "フィードの取得が失敗し続けています。新しい記事が届いていません。",
        targets: [
          {
            target: "feed-1",
            state: "critical",
            value: 4560,
            unit: "minutes",
            description: "フィードの取得が失敗し続けています。新しい記事が届いていません。",
            extra: "ignored",
          },
          { target: "feed-2", state: "unknown", value: null, unit: null, description: null },
        ],
      },
      {
        metric: "brand-new-metric",
        state: "surprising",
        value: 3,
        unit: "widgets",
        judgedAt: null,
        description: "   ",
        targets: [],
      },
    ];
    breakResponseBody(server, "GET /health", (body) => ({ ...body, health: sent }));
    server.requests.length = 0;
    const health = await core.checkUserHealth("user-1", {});

    expect(server.requests[0]).toBe("GET /me");
    expect(sentWorkspaceIds(server.requests)).toEqual([null]);
    expect(health.workspaces).toBeNull();
    expect(health.health).toEqual([
      {
        metric: "subscription-fetch-failure",
        state: "critical",
        value: 4560,
        unit: "minutes",
        judgedAt: Date.parse(JUDGED),
        description: "フィードの取得が失敗し続けています。新しい記事が届いていません。",
        targets: [
          {
            target: "feed-1",
            state: "critical",
            value: 4560,
            unit: "minutes",
            description: "フィードの取得が失敗し続けています。新しい記事が届いていません。",
          },
          { target: "feed-2", state: "unknown", value: null, unit: null, description: null },
        ],
      },
      // 知らない指標・状態・単位も文字のまま受け、空白だけの説明の文は null
      {
        metric: "brand-new-metric",
        state: "surprising",
        value: 3,
        unit: "widgets",
        judgedAt: null,
        description: null,
        targets: [],
      },
    ]);
  });

  test("ワークスペースを渡すと workspaceIds に入れて読み、当たったワークスペースを返す。当たらなければ空", async () => {
    const { server, core } = await setup();
    const work = server.createWorkspace("Work");
    await core.sync();
    server.requests.length = 0;
    const health = await core.checkUserHealth("user-1", { workspaceIds: [work.id, "gone"] });
    expect(sentWorkspaceIds(server.requests)).toEqual([`${work.id},gone`]);
    expect(health.workspaces).toEqual([{ id: work.id, name: "Work" }]);

    const none = await core.checkUserHealth("user-1", { workspaceIds: ["gone"] });
    expect(none.workspaces).toEqual([]);
  });

  test("404 はほかの失敗と同じく not_found のまま、入力を断られたら 400、ログインが切れていたら unauthorized、届かなければ network", async () => {
    const { server, core } = await setup();
    server.userHealthStatus = 404;
    await expect(core.checkUserHealth("user-1", {})).rejects.toMatchObject({
      kind: "not_found",
    });

    server.userHealthStatus = 400;
    await expect(core.checkUserHealth("user-1", {})).rejects.toMatchObject({
      kind: "invalid",
      status: 400,
    });
    server.userHealthStatus = null;

    server.onRequest = async (path) => {
      if (path === "GET /health") throw new TypeError("offline");
    };
    await expect(core.checkUserHealth("user-1", {})).rejects.toMatchObject({ kind: "network" });
    server.onRequest = null;

    server.expireSession();
    const error = await core.checkUserHealth("user-1", {}).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized" });
    expect((error as ApiError).code).not.toBe(ACCOUNT_CHANGED);
    expect(core.currentUser()?.id).toBe("user-1");
  });

  test("sendo のセッションが別のユーザーなら、手元を消してそのユーザーに替え、指標は読まない", async () => {
    const { server, core } = await setup();
    server.signInAs(USER_B);
    server.requests.length = 0;
    const error = await core.checkUserHealth("user-1", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    expect(healthRequests(server.requests)).toEqual([]);
    expect(core.currentUser()?.id).toBe(USER_B.id);
  });

  test("画面が読み始めたときのユーザーが手元のユーザーと違えば、読まない", async () => {
    const { server, core } = await setup();
    server.requests.length = 0;
    await expect(core.checkUserHealth("user-before", {})).rejects.toMatchObject({
      code: ACCOUNT_CHANGED,
    });
    expect(server.requests).toEqual([]);
  });

  test("読んでいる間に sendo のセッションが別のユーザーに替わったら、答えを捨てて手元をそのユーザーに替える", async () => {
    const { server, core } = await setup();
    server.onRequest = async (path) => {
      if (path === "GET /health" && server.onRequest !== null) {
        server.onRequest = null;
        server.signInAs(USER_B);
      }
    };
    server.requests.length = 0;
    const error = await core.checkUserHealth("user-1", {}).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    expect(healthRequests(server.requests)).toHaveLength(1);
    expect(server.requests.at(-1)).toBe("GET /me");
    expect(core.currentUser()?.id).toBe(USER_B.id);
  });

  test("ユーザーが替わらなければ、読み終えたあとにもう一度 /me を確かめて返し、その /me が届かなければ答えを返さない", async () => {
    const { server, core } = await setup();
    server.requests.length = 0;
    await core.checkUserHealth("user-1", {});
    expect(server.requests.filter((request) => request === "GET /me")).toHaveLength(2);
    expect(server.requests.at(-1)).toBe("GET /me");

    let read = false;
    server.onRequest = async (path) => {
      if (path === "GET /health") read = true;
      if (path === "GET /me" && read) throw new TypeError("offline");
    };
    await expect(core.checkUserHealth("user-1", {})).rejects.toMatchObject({ kind: "network" });
    expect(core.currentUser()?.id).toBe("user-1");
  });

  test("読んでいる途中でログアウトしたら、答えを返さない", async () => {
    const { server, core } = await setup();
    let signingOut: Promise<void> | null = null;
    server.onRequest = async (path) => {
      if (path === "GET /health" && signingOut === null) signingOut = core.signOut();
    };
    await expect(core.checkUserHealth("user-1", {})).rejects.toMatchObject({
      code: ACCOUNT_CHANGED,
    });
    await signingOut;
  });
});

describe("readUserHealth の応答の確かめ", () => {
  function apiReturning(body: unknown) {
    return createSendoApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: async () => jsonResponse(200, body),
    });
  }

  const metric = {
    metric: "bell-limited",
    state: "warning",
    value: 5,
    unit: "notifications",
    judgedAt: JUDGED,
    description: null,
    targets: [],
  };

  test("説明の文は 500 文字で切り、文字列でなければ null にする", async () => {
    const long = "あ".repeat(501);
    const health = await readUserHealth(
      apiReturning({
        health: [
          {
            ...metric,
            description: long,
            targets: [{ target: "b", state: "warning", value: 5, unit: null, description: 7 }],
          },
        ],
        workspaces: null,
      }),
      {},
    );
    expect(health.health[0]?.description).toBe("あ".repeat(500));
    expect(health.health[0]?.targets[0]?.description).toBeNull();
  });

  test.each([
    ["指標が並びでない", { health: {}, workspaces: null }],
    ["health がない", { workspaces: null }],
    ["workspaces がない", { health: [] }],
    ["workspaces が並びでない", { health: [], workspaces: "all" }],
    ["ワークスペースの ID が空", { health: [], workspaces: [{ id: "", name: "x" }] }],
    ["指標の名前が文字でない", { health: [{ ...metric, metric: 1 }], workspaces: null }],
    ["値が負", { health: [{ ...metric, value: -1 }], workspaces: null }],
    ["値が小数", { health: [{ ...metric, value: 1.5 }], workspaces: null }],
    ["判定した時刻が読めない", { health: [{ ...metric, judgedAt: "soon" }], workspaces: null }],
    ["対象が並びでない", { health: [{ ...metric, targets: null }], workspaces: null }],
    [
      "対象の状態がない",
      { health: [{ ...metric, targets: [{ target: "b", value: null, unit: null }] }] },
    ],
  ])("形が違えば失敗にする（%s）", async (_, body) => {
    const error = await readUserHealth(apiReturning(body), {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "server" });
  });

  test("指標が 1 つもない答えも受ける", async () => {
    const health = await readUserHealth(apiReturning({ health: [], workspaces: null }), {});
    expect(health).toEqual({ health: [], workspaces: null });
  });
});
