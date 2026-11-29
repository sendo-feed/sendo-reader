import { describe, expect, test } from "vitest";
import {
  type ApiError,
  createAccountApi,
  createAdminApi,
  isAdminRequired,
  isAdminUnavailable,
} from "../src";
import { FakeSendo, USER } from "./fake-sendo";

function setup({ admin = true }: { admin?: boolean } = {}) {
  const server = new FakeSendo();
  server.signInAs();
  if (admin) server.adminEmails.add(USER.email);
  const options = { baseUrl: "https://sendo.test/api/v1", fetch: server.fetch };
  return { server, admin: createAdminApi(options), account: createAccountApi(options) };
}

describe("管理者か（GET /me の isAdmin）", () => {
  test("ADMIN_EMAILS にあるユーザーは true、ないユーザーは false", async () => {
    expect(await setup().account.isAdmin()).toBe(true);
    expect(await setup({ admin: false }).account.isAdmin()).toBe(false);
  });

  test("isAdmin のない古い sendo では false", async () => {
    const { server, account } = setup();
    server.adminSupported = false;
    expect(await account.isAdmin()).toBe(false);
  });

  test("ログインしていなければ unauthorized", async () => {
    const { server, account } = setup();
    server.cookie = null;
    const error = (await account.isAdmin().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("unauthorized");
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
      },
      { name: "translation", pending: 0, oldestPendingAt: null, lastProgressAt: null },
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
    const body = server.defaultAdminStatus();
    body.backlogs = [
      { name: "new-mechanism", pending: 1, oldestPendingAt: null, lastProgressAt: null },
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
    server.adminStatus = body;
    const status = await admin.status();
    expect(status.backlogs.map((backlog) => backlog.name)).toEqual(["new-mechanism"]);
    expect(status.jobQueue.map((item) => item.type)).toEqual(["invalid"]);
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
    expect(isAdminUnavailable(error)).toBe(false);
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
    server.adminStatus = { ...server.defaultAdminStatus(), ...patch };
    const error = (await admin.status().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe("server");
  });

  test("管理者でなければ 403（admin_required）", async () => {
    const { admin } = setup({ admin: false });
    const error = await admin.status().catch((e: unknown) => e);
    expect(isAdminRequired(error)).toBe(true);
    expect(isAdminUnavailable(error)).toBe(false);
  });

  test("管理者の API のない古い sendo では not_found", async () => {
    const { server, admin } = setup();
    server.adminSupported = false;
    const error = await admin.status().catch((e: unknown) => e);
    expect(isAdminUnavailable(error)).toBe(true);
    expect(isAdminRequired(error)).toBe(false);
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
    server.addAdminSample(server.now - MINUTE, { storage: null });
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

  test("管理者でなければ 403、古い sendo では not_found", async () => {
    const range = { since: 0, until: 60 * MINUTE };
    const notAdmin = setup({ admin: false });
    expect(isAdminRequired(await notAdmin.admin.samples(range).catch((e: unknown) => e))).toBe(
      true,
    );
    const old = setup();
    old.server.adminSupported = false;
    expect(isAdminUnavailable(await old.admin.samples(range).catch((e: unknown) => e))).toBe(true);
  });
});
