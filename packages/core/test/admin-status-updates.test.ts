import { describe, expect, test } from "vitest";
import {
  ADMIN_UPDATES_GOING_AWAY_DELAY_MS,
  ADMIN_UPDATES_MAX_DELAY_MS,
  ADMIN_UPDATES_STABLE_CONNECTION_MS,
  ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS,
  AdminStatusUpdates,
  adminStatusUpdatesUrl,
} from "../src/admin-status-updates";
import type { WebSocketLike } from "../src/sync/updates";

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
  send(data: unknown): void {
    this.onmessage?.({ data });
  }
  /** サーバーが閉じた（または、つながらなかった） */
  end(code: number): void {
    this.onerror?.({});
    this.onclose?.({ code });
  }
}

function setup(options: { random?: number; connectThrows?: () => boolean } = {}) {
  let now = 0;
  const timers: { fn: () => void; at: number; id: number }[] = [];
  let nextId = 1;
  const sockets: FakeSocket[] = [];
  const calls = { changed: 0, checkSession: 0 };
  const updates = new AdminStatusUpdates({
    connect: () => {
      if (options.connectThrows?.()) throw new SyntaxError("bad url");
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onChanged: () => {
      calls.changed += 1;
    },
    checkSession: () => {
      calls.checkSession += 1;
    },
    now: () => now,
    random: () => options.random ?? 0,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ fn, at: now + ms, id });
      return id;
    },
    clearTimeout: (handle) => {
      const index = timers.findIndex((timer) => timer.id === handle);
      if (index >= 0) timers.splice(index, 1);
    },
  });
  /** ms だけ時間を進め、そのあいだの予定を動かす */
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (next === undefined || next.at > until) break;
      timers.shift();
      now = next.at;
      next.fn();
    }
    now = until;
  };
  /** 次の予定までの時間 */
  const nextDelay = () => {
    const at = Math.min(...timers.map((timer) => timer.at));
    return Number.isFinite(at) ? at - now : null;
  };
  const last = () => {
    const socket = sockets.at(-1);
    if (socket === undefined) throw new Error("つないでいない");
    return socket;
  };
  return { updates, sockets, calls, advance, nextDelay, last };
}

describe("今の状態の通知（docs/decisions/system.md の 3）", () => {
  test("見えたらつなぎ、開いたときと status_changed を受けたときに知らせる", () => {
    const { updates, sockets, calls, last } = setup();
    expect(sockets).toHaveLength(0);
    updates.resume();
    expect(sockets).toHaveLength(1);
    expect(calls.changed).toBe(0);

    last().open();
    expect(updates.connected).toBe(true);
    // 閉じていた間の変化を拾うため、開いたらすぐ 1 回
    expect(calls.changed).toBe(1);

    last().send(JSON.stringify({ type: "status_changed" }));
    expect(calls.changed).toBe(2);
    // 知らない形、同期の知らせ、こわれた知らせでは知らせない
    last().send(JSON.stringify({ type: "sync_required" }));
    last().send(JSON.stringify({ type: "something_new" }));
    last().send("not json");
    last().send(JSON.stringify(null));
    last().send(new Uint8Array([1]));
    expect(calls.changed).toBe(2);

    // 2 回続けて resume しても、2 本目はつながない
    updates.resume();
    expect(sockets).toHaveLength(1);
  });

  test("裏に回ったら閉じ、前に戻ったらすぐつなぎ直す", () => {
    const { updates, sockets, last } = setup();
    updates.resume();
    last().open();
    const first = last();
    updates.pause();
    expect(first.closedWith).toBe(1000);
    expect(updates.connected).toBe(false);
    // 自分で閉じたあとに届いた close では、つなぎ直さない
    first.end(1000);
    expect(sockets).toHaveLength(1);

    updates.resume();
    expect(sockets).toHaveLength(2);
  });

  test("1006 などは 2 秒から倍々に、最大 5 分の間でつなぎ直す", () => {
    const { updates, sockets, last, nextDelay, advance } = setup();
    updates.resume();
    const delays: (number | null)[] = [];
    for (let i = 0; i < 10; i++) {
      last().end(1006);
      delays.push(nextDelay());
      advance(nextDelay() ?? 0);
    }
    expect(delays).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
    ]);
    expect(sockets).toHaveLength(11);
  });

  test("ずらしても最大 5 分を超えない", () => {
    const { updates, last, nextDelay, advance } = setup({ random: 0.99 });
    updates.resume();
    last().end(1006);
    expect(nextDelay()).toBe(Math.round(2_000 * (1 + 0.99 * 0.25)));
    for (let i = 0; i < 9; i++) {
      advance(nextDelay() ?? 0);
      last().end(1006);
    }
    expect(nextDelay()).toBe(ADMIN_UPDATES_MAX_DELAY_MS);
  });

  test("つなげなかった（connect が投げた）ときも、間を延ばしてつなぎ直す", () => {
    let fail = true;
    const { updates, sockets, nextDelay, advance } = setup({ connectThrows: () => fail });
    updates.resume();
    expect(sockets).toHaveLength(0);
    expect(nextDelay()).toBe(2_000);
    fail = false;
    advance(2_000);
    expect(sockets).toHaveLength(1);
  });

  test("間を初めに戻すのは、60 秒以上つながっていた接続が切れたときだけ", () => {
    const { updates, last, nextDelay, advance } = setup();
    updates.resume();
    last().end(1006);
    advance(nextDelay() ?? 0);
    last().end(1006);
    expect(nextDelay()).toBe(4_000);
    advance(4_000);

    // 開いてすぐ切られる接続では戻さない
    last().open();
    advance(ADMIN_UPDATES_STABLE_CONNECTION_MS - 1);
    last().end(1006);
    expect(nextDelay()).toBe(8_000);
    advance(8_000);

    // 境界ちょうど（60 秒）つながっていたら戻す
    last().open();
    advance(ADMIN_UPDATES_STABLE_CONNECTION_MS);
    last().end(1006);
    expect(nextDelay()).toBe(2_000);
  });

  test("1001 は数秒待ってつなぎ直す", () => {
    const { updates, sockets, last, nextDelay, advance } = setup();
    updates.resume();
    last().open();
    last().end(1001);
    expect(nextDelay()).toBe(ADMIN_UPDATES_GOING_AWAY_DELAY_MS);
    advance(ADMIN_UPDATES_GOING_AWAY_DELAY_MS - 1);
    expect(sockets).toHaveLength(1);
    advance(1);
    expect(sockets).toHaveLength(2);
  });

  test("1013 は 1 分以上待ってつなぎ直す", () => {
    const { updates, sockets, last, nextDelay, advance } = setup();
    updates.resume();
    last().end(1013);
    expect(nextDelay()).toBe(ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS);
    advance(ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS - 1);
    expect(sockets).toHaveLength(1);
    advance(1);
    expect(sockets).toHaveLength(2);
  });

  test("1008 はすぐにはつなぎ直さず確かめを頼み、読めたら間を延ばしてつなぎ直す", () => {
    const { updates, sockets, calls, last, nextDelay, advance } = setup();
    updates.resume();
    last().open();
    last().end(1008);
    expect(calls.checkSession).toBe(1);
    expect(nextDelay()).toBeNull();
    // 確かめの結果を待つ間は、時間がたっても、前に戻ってもつながない
    advance(ADMIN_UPDATES_MAX_DELAY_MS * 2);
    updates.pause();
    updates.resume();
    expect(sockets).toHaveLength(1);

    updates.sessionChecked("ok");
    expect(nextDelay()).toBe(2_000);
    advance(2_000);
    expect(sockets).toHaveLength(2);
    // 確かめを頼んでいないときの結果は無視する
    updates.sessionChecked("unauthorized");
    last().open();
    expect(updates.connected).toBe(true);
  });

  test("1008 のあとと、つなげなかったあとのつなぎ直しも、ずらして最大 5 分を超えない", () => {
    let fail = false;
    const { updates, last, nextDelay, advance } = setup({
      random: 0.99,
      connectThrows: () => fail,
    });
    updates.resume();
    for (let i = 0; i < 9; i++) {
      last().end(1006);
      advance(nextDelay() ?? 0);
    }
    last().end(1008);
    updates.sessionChecked("ok");
    expect(nextDelay()).toBe(ADMIN_UPDATES_MAX_DELAY_MS);
    fail = true;
    advance(nextDelay() ?? 0);
    expect(nextDelay()).toBe(ADMIN_UPDATES_MAX_DELAY_MS);
  });

  test("1008 のあとの確かめで 401 なら、restart まで、前に戻ってもつながない", () => {
    const { updates, sockets, calls, last, nextDelay, advance } = setup();
    updates.resume();
    last().end(1006);
    advance(nextDelay() ?? 0);
    last().end(1008);
    expect(calls.checkSession).toBe(1);
    updates.sessionChecked("unauthorized");
    expect(nextDelay()).toBeNull();
    updates.pause();
    updates.resume();
    advance(ADMIN_UPDATES_MAX_DELAY_MS * 2);
    expect(sockets).toHaveLength(2);

    // Retry で読めたら、延ばした間を捨てて、すぐつなぐ
    updates.restart();
    expect(sockets).toHaveLength(3);
    last().end(1006);
    expect(nextDelay()).toBe(2_000);
  });

  test("restart を裏で受けたら、前に戻ったときにつなぐ", () => {
    const { updates, sockets, last } = setup();
    updates.resume();
    last().end(1008);
    updates.sessionChecked("unauthorized");
    updates.pause();
    updates.restart();
    expect(sockets).toHaveLength(1);
    updates.resume();
    expect(sockets).toHaveLength(2);
  });

  test("裏に回ったら待ちを止め、前に戻ったら、待ちの終わる時刻を過ぎていればすぐ、まだならその時刻につなぐ", () => {
    const { updates, sockets, last, nextDelay, advance } = setup();
    updates.resume();
    last().end(1013);
    expect(nextDelay()).toBe(ADMIN_UPDATES_TRY_AGAIN_LATER_DELAY_MS);

    // 裏に回ると待ちを止める（裏にいる間はつながない）
    advance(10_000);
    updates.pause();
    expect(nextDelay()).toBeNull();
    advance(20_000);

    // 前に戻っても、1013 の待ちを飛ばさない（終わる時刻まで残り 30 秒）
    updates.resume();
    expect(sockets).toHaveLength(1);
    expect(nextDelay()).toBe(30_000);

    // 待ちの終わる時刻を過ぎてから前に戻れば、すぐつなぐ
    updates.pause();
    advance(30_000);
    expect(sockets).toHaveLength(1);
    updates.resume();
    expect(sockets).toHaveLength(2);

    // 延ばした間も覚えている（1013 で 1 回数えたので、次は 4 秒）
    last().end(1006);
    expect(nextDelay()).toBe(4_000);
  });

  test("stop のあとは、閉じてもう何をしてもつながない", () => {
    const { updates, sockets, calls, last, nextDelay } = setup();
    updates.resume();
    const socket = last();
    socket.open();
    updates.stop();
    expect(socket.closedWith).toBe(1000);
    socket.send(JSON.stringify({ type: "status_changed" }));
    socket.end(1008);
    expect(calls.changed).toBe(1);
    expect(calls.checkSession).toBe(0);
    updates.resume();
    updates.restart();
    expect(sockets).toHaveLength(1);
    expect(nextDelay()).toBeNull();
  });

  test("確かめの途中で stop したら、結果が届いてもつながない", () => {
    const { updates, sockets, last, nextDelay } = setup();
    updates.resume();
    last().end(1008);
    updates.stop();
    updates.sessionChecked("ok");
    expect(nextDelay()).toBeNull();
    expect(sockets).toHaveLength(1);
  });

  test("通知の入口の URL", () => {
    expect(adminStatusUpdatesUrl("/api/v1", "https://reader.example/system")).toBe(
      "wss://reader.example/api/v1/admin/status/updates",
    );
    expect(adminStatusUpdatesUrl("/api/v1/", "http://localhost:5173/system")).toBe(
      "ws://localhost:5173/api/v1/admin/status/updates",
    );
  });
});
