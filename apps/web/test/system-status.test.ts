import { type AdminStatus, ApiError } from "@sendo-reader/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { STATUS_INTERVAL_MS, StatusPoller, type Visibility } from "../src/lib/system-status.svelte";

class FakeVisibility implements Visibility {
  hidden = false;
  readonly #listeners = new Set<() => void>();
  addEventListener(_: "visibilitychange", listener: () => void): void {
    this.#listeners.add(listener);
  }
  removeEventListener(_: "visibilitychange", listener: () => void): void {
    this.#listeners.delete(listener);
  }
  set(hidden: boolean): void {
    this.hidden = hidden;
    for (const listener of this.#listeners) listener();
  }
  get listeners(): number {
    return this.#listeners.size;
  }
}

function status(collectedAt: number): AdminStatus {
  return {
    collectedAt,
    backlogs: [],
    jobQueue: [],
    running: [],
    storage: { usedBytes: 0, limitBytes: 0, databaseBytes: 0 },
    memory: { rssBytes: 0, heapUsedBytes: 0 },
    lastSampleAt: null,
    health: null,
  };
}

/** 呼ばれるたびに、テストが答えを決める読み出し */
function controllableLoad() {
  const calls: {
    signal: AbortSignal;
    resolve: (value: AdminStatus) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const load = (signal: AbortSignal) =>
    new Promise<AdminStatus>((resolve, reject) => calls.push({ signal, resolve, reject }));
  return { load, calls };
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("今の状態の読み直し", () => {
  test("開いたらすぐ読み、届いてから 15 秒ごとに読み直す", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    expect(calls).toHaveLength(1);
    expect(poller.loading).toBe(true);

    // 答えが遅くても、15 秒たっただけでは次を送らない（同時に 2 つを送らない）
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 2);
    expect(calls).toHaveLength(1);

    calls[0]?.resolve(status(1));
    await settle();
    expect(poller.status?.collectedAt).toBe(1);
    expect(poller.loading).toBe(false);

    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS - 1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    stop();
  });

  test("裏に回ったら読み直しを中断して待たず、前に戻ったらすぐ読み直す", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.resolve(status(1));
    await settle();

    // 待っている間に裏に回る
    visibility.set(true);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(calls).toHaveLength(1);

    visibility.set(false);
    expect(calls).toHaveLength(2);

    // 読み直しの途中で裏に回ると中断し、あとから届いた答えは使わない
    visibility.set(true);
    expect(calls[1]?.signal.aborted).toBe(true);
    calls[1]?.resolve(status(2));
    await settle();
    expect(poller.status?.collectedAt).toBe(1);
    expect(poller.loading).toBe(false);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(calls).toHaveLength(2);

    visibility.set(false);
    expect(calls).toHaveLength(3);
    calls[2]?.resolve(status(3));
    await settle();
    expect(poller.status?.collectedAt).toBe(3);
    stop();
  });

  test("裏で開いたら読まず、前に出たら読む", async () => {
    const visibility = new FakeVisibility();
    visibility.hidden = true;
    const { load, calls } = controllableLoad();
    const stop = new StatusPoller(load, visibility).start();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(calls).toHaveLength(0);
    visibility.set(false);
    expect(calls).toHaveLength(1);
    stop();
  });

  test("画面を離れたら、中断して読み直さない", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    stop();
    expect(calls[0]?.signal.aborted).toBe(true);
    expect(visibility.listeners).toBe(0);
    calls[0]?.resolve(status(1));
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(calls).toHaveLength(1);
    expect(poller.status).toBeNull();
  });

  test("失敗しても前の値を残し、15 秒ごとに読み直し続け、届けば失敗を消す", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.resolve(status(1));
    await settle();

    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    const failure = new ApiError("network", "届かない");
    calls[1]?.reject(failure);
    await settle();
    expect(poller.error).toBe(failure);
    expect(poller.status?.collectedAt).toBe(1);
    expect(poller.fatal).toBeNull();

    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(calls).toHaveLength(3);
    calls[2]?.resolve(status(3));
    await settle();
    expect(poller.error).toBeNull();
    expect(poller.status?.collectedAt).toBe(3);
    stop();
  });

  test("最初から失敗しても、15 秒ごとに読み直す。Retry は待たずに読む", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.reject(new ApiError("server", "500", 500));
    await settle();
    expect(poller.status).toBeNull();
    expect(poller.error).toBeInstanceOf(ApiError);

    poller.retry();
    expect(calls).toHaveLength(2);
    // 読み直しの途中の Retry は重ねない
    poller.retry();
    expect(calls).toHaveLength(2);
    calls[1]?.reject(new ApiError("server", "500", 500));
    await settle();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(calls).toHaveLength(3);
    stop();
  });

  test.each([
    [
      "403（admin_required）",
      new ApiError("invalid", "403", 403, "admin_required"),
      "admin_required",
    ],
    ["404（古い sendo）", new ApiError("not_found", "404", 404, "not_found"), "unavailable"],
  ] as const)("%s なら読み直しを止める", async (_, failure, fatal) => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.reject(failure);
    await settle();
    expect(poller.fatal).toBe(fatal);
    expect(poller.loading).toBe(false);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    visibility.set(true);
    visibility.set(false);
    poller.retry();
    expect(calls).toHaveLength(1);
    stop();
  });

  test("一度出したあとで 403 を受けても、読み直しを止め、画面全体を替える", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.resolve(status(1));
    await settle();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    calls[1]?.reject(new ApiError("invalid", "403", 403, "admin_required"));
    await settle();
    expect(poller.fatal).toBe("admin_required");
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(calls).toHaveLength(2);
    stop();
  });

  test("ログインが切れた（401）ときは、画面全体を替えず、失敗を添えて読み直しを続ける", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.resolve(status(1));
    await settle();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    const failure = new ApiError("unauthorized", "401", 401, "unauthorized");
    calls[1]?.reject(failure);
    await settle();
    expect(poller.fatal).toBeNull();
    expect(poller.error).toBe(failure);
    expect(poller.status?.collectedAt).toBe(1);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(calls).toHaveLength(3);
    stop();
  });

  test("ほかの読み込みで 404 を受けたら（fail）、読みかけを中断して、もう読み直さない", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.resolve(status(1));
    await settle();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(calls).toHaveLength(2);
    poller.fail("unavailable");
    expect(poller.fatal).toBe("unavailable");
    expect(calls[1]?.signal.aborted).toBe(true);
    calls[1]?.resolve(status(2));
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    visibility.set(true);
    visibility.set(false);
    poller.retry();
    expect(calls).toHaveLength(2);
    expect(poller.status?.collectedAt).toBe(1);
    stop();
  });

  test("ほかの 403 は、画面全体を替えず、読み直しを続ける", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility);
    const stop = poller.start();
    calls[0]?.reject(new ApiError("invalid", "403", 403, "forbidden"));
    await settle();
    expect(poller.fatal).toBeNull();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(calls).toHaveLength(2);
    stop();
  });
});

describe("健全性の直近の記録の読み直し（docs/decisions/system.md の 7）", () => {
  test("404 なら区画を出さないと決め（画面全体は替えない）、読み直しを止める", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility, STATUS_INTERVAL_MS, { unavailable: "hide" });
    const stop = poller.start();
    calls[0]?.reject(new ApiError("not_found", "404", 404, "not_found"));
    await settle();
    expect(poller.hidden).toBe(true);
    expect(poller.fatal).toBeNull();
    expect(poller.loading).toBe(false);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    visibility.set(true);
    visibility.set(false);
    poller.retry();
    expect(calls).toHaveLength(1);
    stop();
  });

  test("一度出したあとで 404 を受けても、区画を出さないと決める", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility, STATUS_INTERVAL_MS, { unavailable: "hide" });
    const stop = poller.start();
    calls[0]?.resolve(status(1));
    await settle();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    calls[1]?.reject(new ApiError("not_found", "404", 404, "not_found"));
    await settle();
    expect(poller.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(calls).toHaveLength(2);
    stop();
  });

  test("403 は区画を隠さず、画面全体を替える印を付ける", async () => {
    const visibility = new FakeVisibility();
    const { load, calls } = controllableLoad();
    const poller = new StatusPoller(load, visibility, STATUS_INTERVAL_MS, { unavailable: "hide" });
    const stop = poller.start();
    calls[0]?.reject(new ApiError("invalid", "403", 403, "admin_required"));
    await settle();
    expect(poller.fatal).toBe("admin_required");
    expect(poller.hidden).toBe(false);
    stop();
  });
});
