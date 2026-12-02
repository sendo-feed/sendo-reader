import {
  ADMIN_UPDATES_GOING_AWAY_DELAY_MS,
  ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS,
  type AdminHealthEvent,
  type AdminStatus,
  ApiError,
  type WebSocketLike,
} from "@sendo-reader/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  STATUS_INTERVAL_MS,
  StatusPoller,
  StatusUpdatesConnection,
  type Visibility,
} from "../src/lib/system-status.svelte";
import { flushEffects, startLikeSystemPage } from "./system-effects.svelte";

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
  flushEffects();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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

class FakeSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closedWith: number | null = null;

  close(code?: number): void {
    this.closedWith = code ?? 1005;
  }
  open(): void {
    this.onopen?.({});
  }
  changed(): void {
    this.onmessage?.({ data: JSON.stringify({ type: "status_changed" }) });
  }
  end(code: number): void {
    this.onerror?.({});
    this.onclose?.({ code });
  }
}

/** System の画面と同じ順で、今の状態と Recent issues の読み直しと、状態の通知を始める */
function systemPage() {
  // つなぎ直す時刻をずらさない
  vi.spyOn(Math, "random").mockReturnValue(0);
  const visibility = new FakeVisibility();
  const statusLoad = controllableLoad();
  const healthCalls: {
    signal: AbortSignal;
    resolve: (value: AdminHealthEvent[]) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const healthLoad = (signal: AbortSignal) =>
    new Promise<AdminHealthEvent[]>((resolve, reject) =>
      healthCalls.push({ signal, resolve, reject }),
    );
  const sockets: FakeSocket[] = [];
  const poller: StatusPoller<AdminStatus> = new StatusPoller(
    statusLoad.load,
    visibility,
    STATUS_INTERVAL_MS,
    { onResumed: () => connection.resumed() },
  );
  const health: StatusPoller<AdminHealthEvent[]> = new StatusPoller(
    healthLoad,
    visibility,
    STATUS_INTERVAL_MS,
    { unavailable: "hide", onResumed: () => connection.resumed() },
  );
  const connection = new StatusUpdatesConnection(poller, health, {
    visibility,
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  });
  const destroy = startLikeSystemPage(poller, health, connection);
  const socket = () => {
    const last = sockets.at(-1);
    if (last === undefined) throw new Error("つないでいない");
    return last;
  };
  /** 読みかけの今の状態と Recent issues に、まとめて答える */
  const answerAll = async (collectedAt: number) => {
    for (const call of statusLoad.calls) call.resolve(status(collectedAt));
    for (const call of healthCalls) call.resolve([]);
    await settle();
  };
  return {
    visibility,
    poller,
    health,
    connection,
    statusCalls: statusLoad.calls,
    healthCalls,
    sockets,
    socket,
    answerAll,
    stop: () => destroy(),
  };
}

const unauthorized = () => new ApiError("unauthorized", "401", 401, "unauthorized");

describe("状態の通知で読み直す（docs/decisions/system.md の 3）", () => {
  test("開くとつなぎ、つながったらすぐ、知らせが届いたら 15 秒を待たずに今の状態と Recent issues を読み直す", async () => {
    const page = systemPage();
    expect(page.sockets).toHaveLength(1);
    expect(page.statusCalls).toHaveLength(1);
    expect(page.healthCalls).toHaveLength(1);
    await page.answerAll(1);

    page.socket().open();
    expect(page.statusCalls).toHaveLength(2);
    expect(page.healthCalls).toHaveLength(2);
    await page.answerAll(2);

    await vi.advanceTimersByTimeAsync(5_000);
    page.socket().changed();
    expect(page.statusCalls).toHaveLength(3);
    expect(page.healthCalls).toHaveLength(3);
    await page.answerAll(3);
    expect(page.poller.status?.collectedAt).toBe(3);

    // 最後に読み直してから 15 秒を数える（知らせの読み直しも含む）
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS - 1);
    expect(page.statusCalls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.statusCalls).toHaveLength(4);
    expect(page.healthCalls).toHaveLength(4);
    page.stop();
  });

  test("読み直しの途中に知らせが続いても、同時に 2 つは送らず、終わったあとに 1 回だけ読み直す", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().open();
    expect(page.statusCalls).toHaveLength(2);
    // 開いたときの読み直しの途中に、知らせが 3 つ届く
    page.socket().changed();
    page.socket().changed();
    page.socket().changed();
    expect(page.statusCalls).toHaveLength(2);
    expect(page.healthCalls).toHaveLength(2);

    page.statusCalls[1]?.resolve(status(2));
    await settle();
    expect(page.statusCalls).toHaveLength(3);
    // Recent issues は、自分の読み直しが終わるまで待つ
    expect(page.healthCalls).toHaveLength(2);
    page.healthCalls[1]?.resolve([]);
    await settle();
    expect(page.healthCalls).toHaveLength(3);

    await page.answerAll(3);
    // まとめた 1 回のあとは、15 秒ごとに戻る
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS - 1);
    expect(page.statusCalls).toHaveLength(3);
    page.stop();
  });

  test("裏に回ると閉じ、知らせの印を捨て、前に戻るとつなぎ直してすぐ読み直す", async () => {
    const page = systemPage();
    await page.answerAll(1);
    const first = page.socket();
    first.open();
    first.changed();
    expect(page.statusCalls).toHaveLength(2);

    page.visibility.set(true);
    expect(first.closedWith).toBe(1000);
    expect(page.statusCalls[1]?.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(page.statusCalls).toHaveLength(2);
    expect(page.sockets).toHaveLength(1);

    page.visibility.set(false);
    expect(page.sockets).toHaveLength(2);
    // 前に戻ったときの読み直しの 1 回だけ（捨てた印でもう 1 回読まない）
    expect(page.statusCalls).toHaveLength(3);
    await page.answerAll(2);
    expect(page.statusCalls).toHaveLength(3);
    page.stop();
  });

  test("画面を離れたら閉じ、知らせが届いても読み直さない", async () => {
    const page = systemPage();
    await page.answerAll(1);
    const socket = page.socket();
    socket.open();
    await page.answerAll(2);
    page.stop();
    expect(socket.closedWith).toBe(1000);
    socket.changed();
    page.visibility.set(true);
    page.visibility.set(false);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(page.statusCalls).toHaveLength(2);
    expect(page.sockets).toHaveLength(1);
  });

  test("つながらない（古い sendo、断られた）ときも、15 秒ごとに読み直し、間を延ばしてつなぎ直す", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().end(1006);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(page.statusCalls).toHaveLength(2);
    expect(page.healthCalls).toHaveLength(2);
    // 2 秒から倍々（2、4、8 秒）
    expect(page.sockets.length).toBeGreaterThanOrEqual(2);
    page.stop();
  });

  test("1001 は数秒待ち、1013 は 1 分以上待ってつなぎ直す", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().open();
    await page.answerAll(2);
    page.socket().end(1001);
    await vi.advanceTimersByTimeAsync(ADMIN_UPDATES_GOING_AWAY_DELAY_MS - 1);
    expect(page.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.sockets).toHaveLength(2);

    page.socket().end(1013);
    await vi.advanceTimersByTimeAsync(ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS - 1);
    expect(page.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.sockets).toHaveLength(3);
    page.stop();
  });

  test("1013 の待ちは、裏に回って前に戻っても飛ばさない", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().end(1013);
    await vi.advanceTimersByTimeAsync(10_000);
    page.visibility.set(true);
    page.visibility.set(false);
    expect(page.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS - 10_000 - 1);
    expect(page.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.sockets).toHaveLength(2);
    page.stop();
  });

  test("1008 は今の状態を 1 回読み直して確かめ、読めたら間を延ばしてつなぎ直す", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().open();
    await page.answerAll(2);
    page.socket().end(1008);
    // 確かめは今の状態だけ。Recent issues は読まない
    expect(page.statusCalls).toHaveLength(3);
    expect(page.healthCalls).toHaveLength(2);
    expect(page.sockets).toHaveLength(1);
    page.statusCalls[2]?.resolve(status(3));
    await settle();
    expect(page.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(page.sockets).toHaveLength(2);
    page.stop();
  });

  test("1008 を読み直しの途中に受けたら、その結果は確かめに使わず、終わったあとの 1 回で確かめる", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().open();
    expect(page.statusCalls).toHaveLength(2);
    page.socket().end(1008);
    // 同時に 2 つは送らない
    expect(page.statusCalls).toHaveLength(2);
    page.statusCalls[1]?.resolve(status(2));
    await settle();
    // 途中の読み直しが通っても、まだつながない
    expect(page.sockets).toHaveLength(1);
    expect(page.statusCalls).toHaveLength(3);
    page.statusCalls[2]?.reject(unauthorized());
    await settle();
    expect(page.poller.signedOut).toBe(true);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(page.sockets).toHaveLength(1);
    expect(page.statusCalls).toHaveLength(3);
    page.stop();
  });

  test("1008 の確かめで 401 なら、つなぎ直しも読み直しもやめ、前に戻っただけでは再開しない。Retry で読めたら、すぐつなぎ直す", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().open();
    await page.answerAll(2);
    page.socket().end(1008);
    const failure = unauthorized();
    page.statusCalls[2]?.reject(failure);
    await settle();
    expect(page.poller.signedOut).toBe(true);
    expect(page.poller.error).toBe(failure);
    // Recent issues も止め、同じ失敗を出す
    expect(page.health.signedOut).toBe(true);
    expect(page.health.error).toBe(failure);

    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    page.visibility.set(true);
    page.visibility.set(false);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(page.statusCalls).toHaveLength(3);
    expect(page.healthCalls).toHaveLength(2);
    expect(page.sockets).toHaveLength(1);

    // Retry でまた 401 なら、止めたまま
    page.poller.retry();
    expect(page.statusCalls).toHaveLength(4);
    page.statusCalls[3]?.reject(unauthorized());
    await settle();
    expect(page.poller.signedOut).toBe(true);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(page.statusCalls).toHaveLength(4);
    expect(page.sockets).toHaveLength(1);

    // Recent issues の Retry で読めたら、今の状態も読み直し、すぐつなぎ直す
    page.health.retry();
    expect(page.healthCalls).toHaveLength(3);
    page.healthCalls[2]?.resolve([]);
    await settle();
    expect(page.health.signedOut).toBe(false);
    expect(page.poller.signedOut).toBe(false);
    expect(page.statusCalls).toHaveLength(5);
    expect(page.sockets).toHaveLength(2);
    page.statusCalls[4]?.resolve(status(5));
    await settle();
    expect(page.poller.error).toBeNull();
    // 15 秒ごとの読み直しも戻る
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(page.statusCalls).toHaveLength(6);
    page.stop();
  });

  test("401 で止めたあと、両方の区画の Retry が続けて通っても、つなぎ直すのは 1 回", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().open();
    await page.answerAll(2);
    page.socket().end(1008);
    page.statusCalls[2]?.reject(unauthorized());
    await settle();
    page.poller.retry();
    page.health.retry();
    page.statusCalls[3]?.resolve(status(4));
    await settle();
    expect(page.sockets).toHaveLength(2);
    const reconnected = page.socket();
    page.healthCalls.at(-1)?.resolve([]);
    await settle();
    expect(page.sockets).toHaveLength(2);
    expect(reconnected.closedWith).toBeNull();
    page.stop();
  });

  test("1008 の確かめが一時的に読めなかった（オフラインなど）ときは、失敗を出し、間を延ばしてつなぎ直す", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().end(1008);
    page.statusCalls[1]?.reject(new ApiError("network", "offline", 0, "network"));
    await settle();
    expect(page.poller.signedOut).toBe(false);
    expect(page.poller.error).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(page.sockets).toHaveLength(2);
    page.stop();
  });

  test("1008 の確かめを裏に回って中断したら、前に戻ったときのすぐの読み直しで確かめる", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().open();
    await page.answerAll(2);
    page.socket().end(1008);
    expect(page.statusCalls).toHaveLength(3);
    page.visibility.set(true);
    expect(page.statusCalls[2]?.signal.aborted).toBe(true);
    page.visibility.set(false);
    // 確かめの結果を待つので、まだつながない
    expect(page.sockets).toHaveLength(1);
    expect(page.statusCalls).toHaveLength(4);
    page.statusCalls[3]?.reject(unauthorized());
    await settle();
    expect(page.poller.signedOut).toBe(true);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(page.sockets).toHaveLength(1);
    page.stop();
  });

  test("1008 の確かめで 403 なら、画面全体を替え、つなぎ直しも読み直しもやめる", async () => {
    const page = systemPage();
    await page.answerAll(1);
    page.socket().end(1008);
    page.statusCalls[1]?.reject(new ApiError("invalid", "403", 403, "admin_required"));
    await settle();
    expect(page.poller.fatal).toBe("admin_required");
    // System.svelte はこれを見て Recent issues も止める
    page.health.fail("admin_required");
    page.connection.stop();
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(page.sockets).toHaveLength(1);
    expect(page.statusCalls).toHaveLength(2);
    expect(page.healthCalls).toHaveLength(1);
    page.stop();
  });

  test("Recent issues を出さないと決めたら（404）、知らせを受けても Recent issues は読み直さない", async () => {
    const page = systemPage();
    page.statusCalls[0]?.resolve(status(1));
    page.healthCalls[0]?.reject(new ApiError("not_found", "404", 404, "not_found"));
    await settle();
    expect(page.health.hidden).toBe(true);
    page.socket().open();
    page.socket().changed();
    await page.answerAll(2);
    expect(page.statusCalls.length).toBeGreaterThan(1);
    expect(page.healthCalls).toHaveLength(1);
    page.stop();
  });
});
