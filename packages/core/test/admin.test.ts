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
