import { describe, expect, test } from "vitest";
import {
  type AdminJobRun,
  type AdminJobRunResult,
  ApiError,
  compareJobRuns,
  createAccountApi,
  createAdminApi,
  FailedJobRuns,
  isAdminRequired,
  jobAttempts,
  RECENT_HEALTH_EVENTS,
} from "../src";
import type { components } from "../src/api/schema.gen";
import { breakResponseBody } from "./broken-response";
import { FakeSendo, USER } from "./fake-sendo";

type HealthEvent = components["schemas"]["AdminHealthEvent"];

function setup({ admin = true }: { admin?: boolean } = {}) {
  const server = new FakeSendo();
  server.signInAs();
  if (admin) server.adminEmails.add(USER.email);
  const options = { baseUrl: "https://sendo.test/api/v1", fetch: server.fetch };
  return { server, admin: createAdminApi(options), account: createAccountApi(options) };
}

describe("管理者か（GET /me の isAdmin）", () => {
  test("ADMIN_EMAILS にあるユーザーは true、ないユーザーは false。セッションのユーザーも返す", async () => {
    expect(await setup().account.meAdmin()).toEqual({
      user: { id: USER.id, email: USER.email },
      isAdmin: true,
    });
    expect((await setup({ admin: false }).account.meAdmin()).isAdmin).toBe(false);
  });

  test.each([
    ["ない", undefined],
    ["真偽でない", "true"],
  ])("isAdmin が%s応答は、形の違う応答として server", async (_, value) => {
    const { server, account } = setup();
    breakResponseBody(server, "GET /me", (body) => {
      const { isAdmin: _isAdmin, ...rest } = body;
      return value === undefined ? rest : { ...rest, isAdmin: value };
    });
    const error = (await account.meAdmin().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test("ログインしていなければ unauthorized", async () => {
    const { server, account } = setup();
    server.cookie = null;
    const error = (await account.meAdmin().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("unauthorized");
  });
});

describe("形の違う応答の失敗の種類と文（api/shape.ts）", () => {
  test.each([
    [
      "必須の項目がない",
      ({ collectedAt: _, ...rest }: Record<string, unknown>) => rest,
      "sendo の管理者の API の応答の形が違う（collectedAt）",
    ],
    [
      "配列のはずが文字列",
      (body: Record<string, unknown>) => ({ ...body, backlogs: "none" }),
      "sendo の管理者の API の応答の形が違う（backlogs）",
    ],
  ])("%s", async (_, change, message) => {
    const { server, admin } = setup();
    breakResponseBody(server, "GET /admin/status", change);
    const error = await admin.status().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "server", message });
  });
});

describe("今の状態（GET /admin/status）", () => {
  test("時刻をミリ秒の数にして返す", async () => {
    const { server, admin } = setup();
    const status = await admin.status();
    expect(status.collectedAt).toBe(server.now - 5_000);
    expect(status.lastSampleAt).toBe(server.now - 300_000);
    expect(status.backlogs).toEqual([
      {
        name: "feed-fetch",
        pending: 3,
        oldestPendingAt: server.now - 120_000,
        lastProgressAt: server.now - 60_000,
        perRunCount: 1800,
        waitedSince: server.now - 120_000,
        delayAfterMinutes: 10,
        state: "on_schedule",
      },
      {
        name: "translation",
        pending: 0,
        oldestPendingAt: null,
        lastProgressAt: null,
        perRunCount: null,
        waitedSince: null,
        delayAfterMinutes: 120,
        state: "idle",
      },
    ]);
    expect(status.jobQueue).toEqual([
      {
        type: "fetch-feed",
        unclaimedDue: 2,
        oldestUnclaimedDueAt: server.now - 90_000,
        unclaimedScheduled: 1,
        claimedPending: 1,
        claimedDue: 0,
      },
    ]);
    expect(status.running).toEqual([
      { type: "fetch-feed", attempt: 1, startedAt: server.now - 3_000 },
    ]);
    expect(status.storage).toEqual({
      usedBytes: 50_000_000,
      limitBytes: 1_000_000_000,
      databaseBytes: 80_000_000,
    });
    expect(status.memory).toEqual({ rssBytes: 200_000_000, heapUsedBytes: 90_000_000 });
  });

  test("知らない仕組みの名前と仕事の種類も、そのまま受ける", async () => {
    const { server, admin } = setup();
    const body: Record<string, unknown> = server.defaultAdminStatus();
    body.backlogs = [
      {
        name: "new-mechanism",
        pending: 1,
        oldestPendingAt: null,
        lastProgressAt: null,
        perRunCount: null,
        waitedSince: null,
        delayAfterMinutes: null,
        state: null,
      },
    ];
    body.jobQueue = [
      {
        type: "invalid",
        unclaimedDue: 0,
        oldestUnclaimedDueAt: null,
        unclaimedScheduled: 0,
        claimedPending: 0,
        claimedDue: 1,
      },
    ];
    breakResponseBody(server, "GET /admin/status", () => body);
    const status = await admin.status();
    expect(status.backlogs.map((backlog) => backlog.name)).toEqual(["new-mechanism"]);
    expect(status.jobQueue.map((item) => item.type)).toEqual(["invalid"]);
  });

  test("知らない遅れの状態も、文字のまま受ける", async () => {
    const { server, admin } = setup();
    const body: Record<string, unknown> = server.defaultAdminStatus();
    body.backlogs = [
      {
        name: "feed-fetch",
        pending: 1,
        oldestPendingAt: null,
        lastProgressAt: null,
        perRunCount: 1800,
        waitedSince: null,
        delayAfterMinutes: 10,
        state: "paused",
      },
    ];
    breakResponseBody(server, "GET /admin/status", () => body);
    expect((await admin.status()).backlogs[0]?.state).toBe("paused");
  });

  test("遅れの値が null の積み残しは、null のまま受ける（起点を代えない）", async () => {
    const { server, admin } = setup();
    const body: Record<string, unknown> = server.defaultAdminStatus();
    body.backlogs = [
      {
        name: "feed-fetch",
        pending: 3,
        oldestPendingAt: new Date(server.now - 120_000).toISOString(),
        lastProgressAt: null,
        perRunCount: null,
        waitedSince: null,
        delayAfterMinutes: null,
        state: null,
      },
    ];
    breakResponseBody(server, "GET /admin/status", () => body);
    expect((await admin.status()).backlogs).toEqual([
      {
        name: "feed-fetch",
        pending: 3,
        oldestPendingAt: server.now - 120_000,
        lastProgressAt: null,
        perRunCount: null,
        waitedSince: null,
        delayAfterMinutes: null,
        state: null,
      },
    ]);
  });

  test("空の文字の名前も受ける（画面は出すだけ）", async () => {
    const { server, admin } = setup();
    server.adminStatus = {
      ...server.defaultAdminStatus(),
      running: [{ type: "", attempt: 1, startedAt: "2026-11-01T00:00:00Z" }],
    };
    expect((await admin.status()).running.map((job) => job.type)).toEqual([""]);
  });

  test("ログインしていなければ unauthorized（画面全体は替えない）", async () => {
    const { server, admin } = setup();
    server.cookie = null;
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("unauthorized");
    expect(isAdminRequired(error)).toBe(false);
  });

  test("空の一覧と、標本がまだないとき", async () => {
    const { server, admin } = setup();
    server.adminStatus = {
      ...server.defaultAdminStatus(),
      backlogs: [],
      jobQueue: [],
      running: [],
      lastSampleAt: null,
    };
    const status = await admin.status();
    expect(status).toMatchObject({ backlogs: [], jobQueue: [], running: [], lastSampleAt: null });
  });

  test.each([
    ["数が負", { memory: { rssBytes: -1, heapUsedBytes: 0 } }],
    ["数が小数", { storage: { usedBytes: 1.5, limitBytes: 0, databaseBytes: 0 } }],
    ["時刻が読めない", { collectedAt: "yesterday" }],
    ["一覧でない", { backlogs: null }],
    ["名前が文字でない", { running: [{ type: 1, attempt: 1, startedAt: "2026-11-01T00:00:00Z" }] }],
    ["何回目かが 0", { running: [{ type: "a", attempt: 0, startedAt: "2026-11-01T00:00:00Z" }] }],
  ])("形が違えば server（%s）", async (_, patch) => {
    const { server, admin } = setup();
    breakResponseBody(server, "GET /admin/status", () => ({
      ...server.defaultAdminStatus(),
      ...patch,
    }));
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test.each([
    ["遅れの状態が文字でない", { state: 1 }],
    ["遅れとみなす長さが負", { delayAfterMinutes: -1 }],
    ["1 回に拾える数が小数", { perRunCount: 1.5 }],
    ["起点が読めない", { waitedSince: "yesterday" }],
    ["1 回に拾える数がない", { perRunCount: undefined }],
    ["遅れとみなす長さがない", { delayAfterMinutes: undefined }],
    ["起点がない", { waitedSince: undefined }],
    ["遅れの状態がない", { state: undefined }],
  ])("積み残しの形が違えば server（%s）", async (_, field: Record<string, unknown>) => {
    const { server, admin } = setup();
    breakResponseBody(server, "GET /admin/status", () => ({
      ...server.defaultAdminStatus(),
      backlogs: [
        {
          name: "feed-fetch",
          pending: 1,
          oldestPendingAt: null,
          lastProgressAt: null,
          perRunCount: 10,
          waitedSince: null,
          delayAfterMinutes: 10,
          state: "on_schedule",
          ...field,
        },
      ],
    }));
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test("健全性の指標ごとの今の判定を、sendo の順のまま受ける（知らない指標・状態・単位・対象も文字のまま）", async () => {
    const { server, admin } = setup();
    const judgedAt = new Date(server.now - 60_000).toISOString();
    breakResponseBody(server, "GET /admin/status", () => ({
      ...server.defaultAdminStatus(),
      health: [
        {
          metric: "backlog-delay",
          state: "critical",
          value: 32,
          unit: "minutes",
          judgedAt,
          description: "仕組みの処理が遅れています。",
          targets: [
            {
              target: "feed-fetch",
              state: "critical",
              value: 32,
              unit: "minutes",
              description: "仕組みの処理が遅れています。",
            },
            { target: "tag-judge", state: "unknown", value: null, unit: null, description: null },
          ],
        },
        {
          metric: "new-metric",
          state: "degraded",
          value: 3,
          unit: "widgets",
          judgedAt: null,
          targets: [{ target: "", state: "paused", value: 0, unit: "widgets" }],
        },
        {
          metric: "storage-usage",
          state: "unknown",
          value: null,
          unit: null,
          judgedAt,
          targets: [],
        },
      ],
    }));
    expect((await admin.status()).health).toEqual([
      {
        metric: "backlog-delay",
        state: "critical",
        value: 32,
        unit: "minutes",
        judgedAt: server.now - 60_000,
        description: "仕組みの処理が遅れています。",
        targets: [
          {
            target: "feed-fetch",
            state: "critical",
            value: 32,
            unit: "minutes",
            description: "仕組みの処理が遅れています。",
          },
          { target: "tag-judge", state: "unknown", value: null, unit: null, description: null },
        ],
      },
      {
        metric: "new-metric",
        state: "degraded",
        value: 3,
        unit: "widgets",
        judgedAt: null,
        description: null,
        targets: [{ target: "", state: "paused", value: 0, unit: "widgets", description: null }],
      },
      {
        metric: "storage-usage",
        state: "unknown",
        value: null,
        unit: null,
        judgedAt: server.now - 60_000,
        description: null,
        targets: [],
      },
    ]);
  });

  test("今の判定（health）の項目がない応答は、形の違う応答として server", async () => {
    const { server, admin } = setup();
    const { health: _, ...rest } = server.defaultAdminStatus();
    breakResponseBody(server, "GET /admin/status", () => rest);
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  const longText = (points: number) => `${"あ".repeat(points - 1)}😀`;
  test.each([
    ["そのまま", "検索の索引が遅れています。", "検索の索引が遅れています。"],
    ["前後の空白は残す", " 遅れています。\n", " 遅れています。\n"],
    ["ちょうど 500 code point は切らない", longText(500), longText(500)],
    [
      "501 code point は 500 で切る（サロゲートペアの途中で切らない）",
      `${"あ".repeat(499)}😀😀`,
      `${"あ".repeat(499)}😀`,
    ],
    ["空の文字列は null", "", null],
    ["空白だけは null", " \n\t　", null],
    ["500 code point までが空白だけなら、切ったあとで null", `${" ".repeat(500)}x`, null],
    ["null は null", null, null],
    ["数は null", 3, null],
    ["オブジェクトは null", { text: "x" }, null],
    ["項目がない", undefined, null],
  ])("今の判定の指標と対象の説明の文（%s）", async (_, input, expected) => {
    const { server, admin } = setup();
    const target = { target: "a", state: "critical", value: 1, unit: "minutes" };
    const metric = {
      metric: "backlog-delay",
      state: "critical",
      value: 1,
      unit: "minutes",
      judgedAt: null,
      targets: [target],
    };
    breakResponseBody(server, "GET /admin/status", () => ({
      ...server.defaultAdminStatus(),
      health: [
        {
          ...metric,
          ...(input !== undefined && { description: input }),
          targets: [{ ...target, ...(input !== undefined && { description: input }) }],
        },
      ],
    }));
    const health = (await admin.status()).health;
    expect(health?.[0]?.description).toBe(expected);
    expect(health?.[0]?.targets[0]?.description).toBe(expected);
    if (typeof expected === "string") expect([...expected].length).toBeLessThanOrEqual(500);
  });

  test("今の判定が空なら空の一覧", async () => {
    const { server, admin } = setup();
    server.adminStatus = { ...server.defaultAdminStatus(), health: [] };
    expect((await admin.status()).health).toEqual([]);
  });

  const okHealth = {
    metric: "memory",
    state: "ok",
    value: 100,
    unit: "mebibytes",
    judgedAt: "2026-11-01T00:00:00Z",
    targets: [],
  };
  test.each([
    ["一覧でない", { health: null }],
    ["状態が文字でない", { health: [{ ...okHealth, state: 1 }] }],
    ["値が負", { health: [{ ...okHealth, value: -1 }] }],
    ["値がない", { health: [{ ...okHealth, value: undefined }] }],
    ["判定した時刻が読めない", { health: [{ ...okHealth, judgedAt: "yesterday" }] }],
    ["対象が一覧でない", { health: [{ ...okHealth, targets: null }] }],
    [
      "対象の値が小数",
      {
        health: [
          { ...okHealth, targets: [{ target: "a", state: "warning", value: 1.5, unit: null }] },
        ],
      },
    ],
  ])("今の判定の形が違えば server（%s）", async (_, patch) => {
    const { server, admin } = setup();
    breakResponseBody(server, "GET /admin/status", () => ({
      ...server.defaultAdminStatus(),
      ...patch,
    }));
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test("管理者でなければ 403（admin_required）", async () => {
    const { admin } = setup({ admin: false });
    const error = await admin.status().catch((e: unknown) => e);
    expect(isAdminRequired(error)).toBe(true);
  });

  test("404 は、ほかの失敗と同じく not_found のまま投げる（管理者でないとはしない）。次の求めは届く", async () => {
    const { server, admin } = setup();
    server.adminStatusFailures = { status: 404, count: 1 };
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("not_found");
    expect(isAdminRequired(error)).toBe(false);
    await expect(admin.status()).resolves.toMatchObject({ lastSampleAt: server.now - 300_000 });
  });

  test("sendo の失敗は server。次の求めは届く", async () => {
    const { server, admin } = setup();
    server.adminStatusFailures = { status: 500, count: 1 };
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
    expect(isAdminRequired(error)).toBe(false);
    await expect(admin.status()).resolves.toMatchObject({ lastSampleAt: server.now - 300_000 });
  });
});

describe("標本（GET /admin/samples）", () => {
  const MINUTE = 60_000;

  test("期間を送り、古い順の標本と間隔を、時刻をミリ秒にして返す", async () => {
    const { server, admin } = setup();
    const until = Date.parse("2026-11-01T00:00:00.000Z");
    const since = until - 60 * MINUTE;
    server.addAdminSample(since - 10 * MINUTE);
    server.addAdminSample(since + 10 * MINUTE);
    server.addAdminSample(since);
    server.addAdminSample(until);
    const result = await admin.samples({ since, until });
    expect(server.requests.at(-1)).toBe(
      `GET /admin/samples?since=${encodeURIComponent(new Date(since).toISOString())}&until=${encodeURIComponent(new Date(until).toISOString())}`,
    );
    expect(result).toMatchObject({ since, until, stepMinutes: 10 });
    // [since, until)：since ちょうどは入り、until ちょうどは入らない
    expect(result.samples.map((sample) => sample.takenAt)).toEqual([since, since + 10 * MINUTE]);
    expect(result.samples[0]).toMatchObject({
      storage: { usedBytes: 50_000_000, limitBytes: 1_000_000_000, databaseBytes: 80_000_000 },
      memory: { rssBytes: 200_000_000, heapUsedBytes: 90_000_000 },
    });
    expect(result.samples[0]?.backlogs[0]?.name).toBe("feed-fetch");
  });

  test("遅れの状態を持つ前に取った標本の行（4 つが null）は、起点も null のまま受ける", async () => {
    const { server, admin } = setup();
    const until = Date.parse("2026-11-01T00:00:00.000Z");
    server.addAdminSample(until - 10 * MINUTE, {
      backlogs: [
        {
          name: "feed-fetch",
          pending: 2,
          oldestPendingAt: new Date(until - 30 * MINUTE).toISOString(),
          lastProgressAt: null,
          perRunCount: null,
          waitedSince: null,
          delayAfterMinutes: null,
          state: null,
        },
      ],
    });
    const result = await admin.samples({ since: until - 60 * MINUTE, until });
    expect(result.samples[0]?.backlogs).toEqual([
      {
        name: "feed-fetch",
        pending: 2,
        oldestPendingAt: until - 30 * MINUTE,
        lastProgressAt: null,
        perRunCount: null,
        waitedSince: null,
        delayAfterMinutes: null,
        state: null,
      },
    ]);
  });

  test("区切りが 1,000 を超える期間は、sendo が間引いた間隔をそのまま返す", async () => {
    const { server, admin } = setup();
    const until = Date.parse("2026-11-01T00:00:00.000Z");
    const since = until - 7 * 24 * 60 * MINUTE;
    for (let at = since; at < until; at += 10 * MINUTE) server.addAdminSample(at);
    const result = await admin.samples({ since, until });
    expect(result.stepMinutes).toBe(20);
    expect(result.samples).toHaveLength(504);
  });

  test("標本がなければ空", async () => {
    const { server, admin } = setup();
    const result = await admin.samples({ since: server.now - 60 * MINUTE, until: server.now });
    expect(result.samples).toEqual([]);
  });

  test("形が違えば server", async () => {
    const { server, admin } = setup();
    server.addAdminSample(server.now - MINUTE);
    breakResponseBody(server, "GET /admin/samples", (body) => ({
      ...body,
      samples: (body.samples as Record<string, unknown>[]).map((sample) => ({
        ...sample,
        storage: null,
      })),
    }));
    const range = { since: server.now - 60 * MINUTE, until: server.now };
    expect(((await admin.samples(range).catch((e: unknown) => e)) as ApiError).kind).toBe("server");
  });

  test("間隔が 0 なら server（線を区切りに割り当てられない）", async () => {
    const body = {
      since: "2026-11-01T00:00:00Z",
      until: "2026-11-01T01:00:00Z",
      stepMinutes: 0,
      samples: [],
    };
    const admin = createAdminApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: async () =>
        new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    });
    const error = (await admin
      .samples({ since: 0, until: MINUTE })
      .catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test("管理者でなければ 403。404 は not_found のまま（管理者でないとはしない）", async () => {
    const range = { since: 0, until: 60 * MINUTE };
    const notAdmin = setup({ admin: false });
    expect(isAdminRequired(await notAdmin.admin.samples(range).catch((e: unknown) => e))).toBe(
      true,
    );
    const other = setup();
    other.server.adminSamplesFailures = { status: 404, count: 1 };
    const error = (await other.admin.samples(range).catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("not_found");
    expect(isAdminRequired(error)).toBe(false);
  });
});

describe("実行の記録（GET /admin/job-runs と /summary）", () => {
  const MINUTE = 60_000;

  test("1 ページを、時刻をミリ秒にして新しい順に返し、続きの位置で次のページを読む", async () => {
    const { server, admin } = setup();
    for (let i = 1; i <= 3; i++) {
      server.addJobRun({
        jobId: "job-a",
        type: "fetch-feed",
        attempt: i,
        result: i < 3 ? "retrying" : "gave_up",
        finishedAt: server.now - (10 - i) * MINUTE,
        durationMs: 2_000,
      });
    }
    const first = await admin.jobRuns({ jobId: "job-a", limit: 2 });
    expect(first.runs.map((run) => run.attempt)).toEqual([3, 2]);
    expect(first.runs[0]).toMatchObject({
      jobId: "job-a",
      type: "fetch-feed",
      result: "gave_up",
      errorKind: "ECONNRESET",
      finishedAt: server.now - 7 * MINUTE,
      startedAt: server.now - 7 * MINUTE - 2_000,
    });
    expect(first.nextCursor).not.toBeNull();
    const second = await admin.jobRuns({
      jobId: "job-a",
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.runs.map((run) => run.attempt)).toEqual([1]);
    expect(second.nextCursor).toBeNull();
  });

  test("知らない結果は server（画面が意味で分ける値なので、厳しく確かめる）", async () => {
    const { server, admin } = setup();
    server.addJobRun({ jobId: "j", type: "t", attempt: 1, result: "retrying", finishedAt: 0 });
    breakResponseBody(server, "GET /admin/job-runs", (body) => ({
      ...body,
      runs: (body.runs as Record<string, unknown>[]).map((run) => ({ ...run, result: "paused" })),
    }));
    expect(((await admin.jobRuns({}).catch((e: unknown) => e)) as ApiError).kind).toBe("server");
  });

  test("種類ごとに、区切りをまたいで合計する。期間の外の記録は数えない", async () => {
    const { server, admin } = setup();
    const day = 86_400_000;
    const until = Date.parse("2026-11-01T00:00:00.000Z");
    const since = until - 2 * day;
    const add = (
      type: string,
      result: "succeeded" | "retrying" | "gave_up",
      at: number,
      ms: number,
    ) =>
      server.addJobRun({
        jobId: `${type}-${at}`,
        type,
        attempt: 1,
        result,
        finishedAt: at,
        durationMs: ms,
      });
    add("fetch-feed", "succeeded", since + MINUTE, 1_000);
    add("fetch-feed", "succeeded", since + day + MINUTE, 3_000);
    add("fetch-feed", "retrying", since + day + 2 * MINUTE, 500);
    add("translate", "gave_up", until - MINUTE, 9_000);
    add("translate", "gave_up", until, 9_000);
    add("translate", "gave_up", since - 1, 9_000);
    const totals = await admin.jobRunTotals({ since, until });
    expect(server.requests.at(-1)).toContain("bucket=1d");
    expect(totals).toEqual(
      expect.arrayContaining([
        {
          type: "fetch-feed",
          succeeded: 2,
          retrying: 1,
          gaveUp: 0,
          totalDurationMs: 4_500,
          maxDurationMs: 3_000,
        },
        {
          type: "translate",
          succeeded: 0,
          retrying: 0,
          gaveUp: 1,
          totalDurationMs: 9_000,
          maxDurationMs: 9_000,
        },
      ]),
    );
    expect(totals).toHaveLength(2);
  });
});

describe("失敗した実行の一覧（retrying と gave_up を混ぜる）", () => {
  function run(id: string, finishedAt: number, result: "retrying" | "gave_up"): AdminJobRun {
    return {
      id,
      jobId: `job-${id}`,
      type: "t",
      attempt: 1,
      result,
      errorKind: "E",
      startedAt: finishedAt,
      finishedAt,
    };
  }

  /** 結果ごとの行（新しい順）を、決めた大きさのページで返す偽の取り方。取った回数も数える */
  function pager(rows: Record<"retrying" | "gave_up", AdminJobRun[]>, size: number) {
    const calls: string[] = [];
    const fetch = async (result: AdminJobRunResult, cursor: string | undefined) => {
      calls.push(`${result}:${cursor ?? ""}`);
      const list = [...rows[result as "retrying" | "gave_up"]].sort(compareJobRuns);
      const start = cursor === undefined ? 0 : Number(cursor);
      const runs = list.slice(start, start + size);
      return { runs, nextCursor: start + size < list.length ? String(start + size) : null };
    };
    return { fetch, calls };
  }

  async function readAll(list: FailedJobRuns): Promise<AdminJobRun[][]> {
    const pages = [await list.first()];
    for (let guard = 0; list.hasMore && guard < 1000; guard++) pages.push(await list.more());
    return pages;
  }

  test("続きのある一覧の最後の行より古い行は、次の More まで出さない", async () => {
    // retrying は 10, 8, 6, 4 分。gave_up は 9, 1 分。2 行ずつのページ
    const rows = {
      retrying: [
        run("r10", 10, "retrying"),
        run("r8", 8, "retrying"),
        run("r6", 6, "retrying"),
        run("r4", 4, "retrying"),
      ],
      gave_up: [run("g9", 9, "gave_up"), run("g1", 1, "gave_up")],
    };
    const { fetch, calls } = pager(rows, 2);
    const list = new FailedJobRuns(fetch);
    // retrying の 1 ページ目の最後は 8 分。gave_up は続きがない。8 分より古い g1 はまだ出さない
    expect((await list.first()).map((r) => r.id)).toEqual(["r10", "g9", "r8"]);
    expect(list.hasMore).toBe(true);
    // More では、区切りを決めた retrying の続きだけを取る
    expect((await list.more()).map((r) => r.id)).toEqual(["r6", "r4", "g1"]);
    expect(calls).toEqual(["retrying:", "gave_up:", "retrying:2"]);
    expect(list.hasMore).toBe(false);
  });

  test("片方が空でも、両方が空でも出せる", async () => {
    const one = new FailedJobRuns(
      pager({ retrying: [], gave_up: [run("g", 1, "gave_up")] }, 2).fetch,
    );
    expect((await one.first()).map((r) => r.id)).toEqual(["g"]);
    expect(one.hasMore).toBe(false);
    const none = new FailedJobRuns(pager({ retrying: [], gave_up: [] }, 2).fetch);
    expect(await none.first()).toEqual([]);
    expect(none.hasMore).toBe(false);
  });

  test("片方が取れなければ投げ、取れたほうの行も出さない。More が失敗しても、やり直せば同じところから続く", async () => {
    const rows = {
      retrying: [run("r3", 3, "retrying"), run("r2", 2, "retrying"), run("r1", 1, "retrying")],
      gave_up: [run("g5", 5, "gave_up")],
    };
    const { fetch } = pager(rows, 1);
    let failNext: AdminJobRunResult | null = "gave_up";
    const flaky = async (result: AdminJobRunResult, cursor: string | undefined) => {
      if (failNext === result) {
        failNext = null;
        throw new Error("届かない");
      }
      return fetch(result, cursor);
    };
    const first = new FailedJobRuns(flaky);
    await expect(first.first()).rejects.toThrow("届かない");

    const list = new FailedJobRuns(flaky);
    expect((await list.first()).map((r) => r.id)).toEqual(["g5", "r3"]);
    failNext = "retrying";
    await expect(list.more()).rejects.toThrow("届かない");
    expect((await list.more()).map((r) => r.id)).toEqual(["r2"]);
    expect((await list.more()).map((r) => r.id)).toEqual(["r1"]);
    expect(list.hasMore).toBe(false);
  });

  test("ページの大きさと行の並びによらず、出した行をつなぐと、抜けも重なりもない新しい順になる", async () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let trial = 0; trial < 200; trial++) {
      const make = (result: "retrying" | "gave_up", count: number) =>
        Array.from({ length: count }, (_, i) =>
          // 同じ時刻の行もわざと作る
          run(`${result}-${trial}-${i}`, Math.floor(random() * 20), result),
        );
      const rows = {
        retrying: make("retrying", Math.floor(random() * 15)),
        gave_up: make("gave_up", Math.floor(random() * 15)),
      };
      const size = 1 + Math.floor(random() * 4);
      const pages = await readAll(new FailedJobRuns(pager(rows, size).fetch));
      const shown = pages.flat();
      const expected = [...rows.retrying, ...rows.gave_up].sort(compareJobRuns);
      expect(shown.map((r) => r.id)).toEqual(expected.map((r) => r.id));
    }
  });
});

describe("同じ仕事の回", () => {
  const base = { jobId: "j", type: "t", errorKind: null, startedAt: 0 };

  test("1 回目から、いちばん大きい回まで並べ、記録のない回は空にする。同じ回が重なっていても並べる", () => {
    const attempts = jobAttempts([
      { ...base, id: "c", attempt: 4, result: "gave_up", finishedAt: 40 },
      { ...base, id: "a", attempt: 1, result: "retrying", finishedAt: 10 },
      { ...base, id: "b2", attempt: 2, result: "succeeded", finishedAt: 25 },
      { ...base, id: "b1", attempt: 2, result: "succeeded", finishedAt: 20 },
    ]);
    expect(attempts.map((item) => [item.attempt, item.runs.map((r) => r.id)])).toEqual([
      [1, ["a"]],
      [2, ["b1", "b2"]],
      [3, []],
      [4, ["c"]],
    ]);
    expect(jobAttempts([])).toEqual([]);
  });

  test("回の数が上限を超える壊れた応答では、記録のある回だけを並べる", () => {
    const attempts = jobAttempts([
      { ...base, id: "a", attempt: 1, result: "retrying", finishedAt: 1 },
      { ...base, id: "z", attempt: 1_000_000_000, result: "gave_up", finishedAt: 2 },
    ]);
    expect(attempts.map((item) => item.attempt)).toEqual([1, 1_000_000_000]);
  });
});

describe("健全性の記録（GET /admin/health-events）", () => {
  const event = (overrides: Partial<HealthEvent> = {}): HealthEvent => ({
    id: crypto.randomUUID(),
    metric: "backlog-delay",
    target: "feed-fetch",
    state: "critical",
    lastState: "warning",
    startedAt: "2026-12-01T00:00:00.000Z",
    lastBadAt: "2026-12-01T00:30:00.000Z",
    endedAt: null,
    worstValue: 42,
    unit: "minutes",
    description: null,
    ...overrides,
  });
  /** OpenAPI の外の形の記録を返させる（壊した応答を試すテスト） */
  const sendRawEvents = (server: FakeSendo, events: Record<string, unknown>[]) =>
    breakResponseBody(server, "GET /admin/health-events", (body) => ({ ...body, events }));

  test("直近の 20 件を頼み、時刻をミリ秒の数にして、sendo が返した順で返す", async () => {
    const { server, admin } = setup();
    for (let i = 0; i < 25; i++) {
      server.adminHealthEvents.push(
        event({ startedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString() }),
      );
    }
    const events = await admin.recentHealthEvents();
    expect(events).toHaveLength(RECENT_HEALTH_EVENTS);
    expect(events[0]).toMatchObject({
      metric: "backlog-delay",
      target: "feed-fetch",
      state: "critical",
      lastState: "warning",
      startedAt: Date.UTC(2026, 11, 1, 0, 24),
      lastBadAt: Date.parse("2026-12-01T00:30:00.000Z"),
      endedAt: null,
      worstValue: 42,
      unit: "minutes",
    });
    expect(server.requests.filter((r) => r.startsWith("GET /admin/health-events"))).toHaveLength(1);
  });

  test.each([
    ["そのまま", "検索の索引が遅れています。", "検索の索引が遅れています。"],
    ["ちょうど 500 code point は切らない", "い".repeat(500), "い".repeat(500)],
    ["501 code point は 500 で切る", `${"い".repeat(499)}😀😀`, `${"い".repeat(499)}😀`],
    ["空の文字列は null", "", null],
    ["空白だけは null", "   ", null],
    ["null は null", null, null],
    ["真偽値は null", true, null],
    ["項目がない", undefined, null],
  ])("記録の説明の文（%s）", async (_, input, expected) => {
    const { server, admin } = setup();
    if (typeof input === "string" || input === null) {
      server.adminHealthEvents.push(event({ description: input }));
    } else {
      // 真偽値と、項目のない応答は OpenAPI の外なので、応答を替えて渡す
      const { description: _, ...withoutDescription } = event();
      sendRawEvents(server, [
        input === undefined ? withoutDescription : { ...withoutDescription, description: input },
      ]);
    }
    const [row] = await admin.recentHealthEvents();
    expect(row?.description).toBe(expected);
  });

  test("知らない指標の名前・対象・単位・状態と、空の対象、値のない行も受ける", async () => {
    const { server, admin } = setup();
    // 知らない状態は OpenAPI の外なので、応答を替えて渡す
    sendRawEvents(server, [
      {
        ...event({
          metric: "storage-pressure",
          target: "",
          endedAt: "2026-12-01T01:00:00.000Z",
          worstValue: null,
          unit: null,
        }),
        state: "severe",
        lastState: "severe",
      },
    ]);
    expect(await admin.recentHealthEvents()).toEqual([
      expect.objectContaining({
        metric: "storage-pressure",
        target: "",
        state: "severe",
        endedAt: Date.parse("2026-12-01T01:00:00.000Z"),
        worstValue: null,
        unit: null,
      }),
    ]);
  });

  test.each([
    ["空の ID", { id: "" }],
    ["状態が文字でない", { state: 1 }],
    ["時刻が読めない", { startedAt: "yesterday" }],
    ["値が負", { worstValue: -1 }],
    ["単位が文字でない", { unit: 3 }],
  ])("形が違えば投げる（%s）", async (_, overrides) => {
    const { server, admin } = setup();
    sendRawEvents(server, [{ ...event(), ...overrides }]);
    const error = (await admin.recentHealthEvents().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test("404 は not_found のまま投げ、管理者でない（403）と見分ける", async () => {
    const { server, admin } = setup();
    server.adminHealthEventsFailures = { status: 404, count: 1 };
    const error = (await admin.recentHealthEvents().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("not_found");
    expect(isAdminRequired(error)).toBe(false);
    const other = setup({ admin: false });
    expect(isAdminRequired(await other.admin.recentHealthEvents().catch((e: unknown) => e))).toBe(
      true,
    );
  });
});
