import { ApiError, type UserHealth, type UserHealthQuery } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  IssuesMark,
  type IssuesMarkRequest,
  issuesMarkLabel,
  MARK_REFRESH_MS,
} from "../src/lib/dashboard/issues-mark.svelte";

function health(...states: string[]): UserHealth {
  return {
    health: states.map((state, i) => ({
      metric: `m${i}`,
      state,
      value: null,
      unit: null,
      judgedAt: null,
      description: null,
      targets: [],
    })),
    workspaces: null,
  };
}

/** 呼ばれるたびに、テストが答えを決める読み込み */
function controllableRead() {
  const calls: {
    userId: string;
    query: UserHealthQuery;
    resolve: (value: UserHealth) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const read = (userId: string, query: UserHealthQuery) =>
    new Promise<UserHealth>((resolve, reject) => calls.push({ userId, query, resolve, reject }));
  return { read, calls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function all(userId = "u1"): IssuesMarkRequest {
  return { key: `${userId}:all`, userId, scope: { kind: "all" } };
}

function ids(userId: string, ...list: string[]): IssuesMarkRequest {
  return { key: `${userId}:${list.join(",")}`, userId, scope: { kind: "ids", ids: list } };
}

/** 起動したときと同じ順（範囲が決まり、操作が残っていないと分かる）で始める */
function started(now: { value: number } = { value: 0 }) {
  const { read, calls } = controllableRead();
  const mark = new IssuesMark(read, () => now.value);
  mark.setRequest(all());
  mark.setPending(false);
  return { mark, calls, now };
}

describe("入口の印の数と書き方", () => {
  test("危険と注意の和を出し、危険があれば赤、注意だけなら黄。title と読み上げに数を書く", async () => {
    const { mark, calls } = started();
    calls[0]?.resolve(health("critical", "warning", "ok"));
    await settle();
    expect(mark.mark).toEqual({ count: 2, tone: "danger" });
    expect(issuesMarkLabel(mark.mark)).toBe("Dashboard（対処の要る問題が 2 つあります）");

    const second = started();
    second.calls[0]?.resolve(health("warning"));
    await settle();
    expect(second.mark.mark).toEqual({ count: 1, tone: "warning" });
  });

  test("unknown と知らない状態は数えず、危険も注意もなければ出さない", async () => {
    const { mark, calls } = started();
    calls[0]?.resolve(health("unknown", "degraded", "ok"));
    await settle();
    expect(mark.mark).toBeNull();
    expect(issuesMarkLabel(mark.mark)).toBe("Dashboard");
  });
});

describe("入口の印を読む時機", () => {
  test("範囲が決まって、操作が残っていないと分かってから 1 回だけ読む。答えを待つ間は印を出さない", async () => {
    const { read, calls } = controllableRead();
    const mark = new IssuesMark(read, () => 0);
    mark.setPending(false);
    expect(calls).toHaveLength(0);
    mark.setRequest(ids("u1", "w1", "w2"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.userId).toBe("u1");
    expect(calls[0]?.query).toEqual({ workspaceIds: ["w1", "w2"] });
    expect(mark.mark).toBeNull();
    mark.setPending(false);
    expect(calls).toHaveLength(1);

    const other = controllableRead();
    const all0 = new IssuesMark(other.read, () => 0);
    all0.setRequest(all());
    expect(other.calls).toHaveLength(0);
    all0.setPending(false);
    expect(other.calls).toHaveLength(1);
    expect(other.calls[0]?.query).toEqual({});
  });

  test("前に戻ったとき、前に読み始めてからちょうど 15 分なら読み、14 分 59 秒なら読まない", async () => {
    const { mark, calls, now } = started({ value: 1_000 });
    calls[0]?.resolve(health("warning"));
    await settle();
    now.value = 1_000 + MARK_REFRESH_MS - 1_000;
    mark.visible();
    expect(calls).toHaveLength(1);
    now.value = 1_000 + MARK_REFRESH_MS;
    mark.visible();
    expect(calls).toHaveLength(2);
    // 同じ範囲を読み直す間は、前の印を残す
    expect(mark.mark).toEqual({ count: 1, tone: "warning" });
    calls[1]?.resolve(health("critical"));
    await settle();
    expect(mark.mark).toEqual({ count: 1, tone: "danger" });
  });

  test("15 分は、読めなかった読み込みも含め、読み始めた時刻から数える", async () => {
    const { mark, calls, now } = started({ value: 0 });
    calls[0]?.reject(new ApiError("network", "届かない"));
    await settle();
    now.value = MARK_REFRESH_MS - 1;
    mark.visible();
    expect(calls).toHaveLength(1);
  });

  test("範囲を替えたら、読み直す前に印を消して読む。0 件選択などの読まない範囲では読まず、印を出さない", async () => {
    const { mark, calls } = started();
    calls[0]?.resolve(health("warning"));
    await settle();
    expect(mark.mark).not.toBeNull();

    mark.setRequest(ids("u1", "w1"));
    expect(mark.mark).toBeNull();
    expect(calls).toHaveLength(2);
    calls[1]?.resolve(health("critical"));
    await settle();
    expect(mark.mark).toEqual({ count: 1, tone: "danger" });

    mark.setRequest(null);
    expect(mark.mark).toBeNull();
    expect(calls).toHaveLength(2);
    // 読まない範囲のまま前に戻っても読まない
    mark.visible();
    expect(calls).toHaveLength(2);
  });

  test("同じ範囲を置き直しても読まない", () => {
    const { mark, calls } = started();
    mark.setRequest(all());
    expect(calls).toHaveLength(1);
  });

  test("購読を移す操作かやめる操作が残っている間は読まず、印を消す。送り終えたら読む", async () => {
    const { mark, calls, now } = started();
    calls[0]?.resolve(health("warning"));
    await settle();
    mark.setPending(true);
    expect(mark.mark).toBeNull();
    // 残っている間は、範囲を替えても前に戻っても読まない
    mark.setRequest(ids("u1", "w1"));
    now.value = MARK_REFRESH_MS * 2;
    mark.visible();
    expect(calls).toHaveLength(1);
    mark.setPending(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.query).toEqual({ workspaceIds: ["w1"] });
    // 送り終えたあとに確かめ直しても、もう一度は読まない
    mark.setPending(false);
    expect(calls).toHaveLength(2);
  });

  test("操作が積まれたら、読みかけの答えは使わない", async () => {
    const { mark, calls } = started();
    mark.setPending(true);
    calls[0]?.resolve(health("warning"));
    await settle();
    expect(mark.mark).toBeNull();
  });
});

describe("入口の印とユーザー、失敗", () => {
  test("ユーザーが替わったら、読み直す前に印を消し、前のユーザーの答えがあとから届いても使わない", async () => {
    const stale = controllableRead();
    const switching = new IssuesMark(stale.read, () => 0);
    switching.setRequest(all("u1"));
    switching.setPending(false);
    switching.setRequest(all("u2"));
    expect(switching.mark).toBeNull();
    expect(stale.calls.map((call) => call.userId)).toEqual(["u1", "u2"]);
    stale.calls[0]?.resolve(health("critical"));
    await settle();
    expect(switching.mark).toBeNull();
    stale.calls[1]?.resolve(health("warning"));
    await settle();
    expect(switching.mark).toEqual({ count: 1, tone: "warning" });
  });

  test("ログアウトでは範囲がなくなり、印を消す。手元を消した知らせでも消し、読みかけの答えを使わない", async () => {
    const { mark, calls } = started();
    calls[0]?.resolve(health("warning"));
    await settle();
    mark.setRequest(null);
    expect(mark.mark).toBeNull();

    const second = started();
    second.mark.discard();
    second.calls[0]?.resolve(health("warning"));
    await settle();
    expect(second.mark.mark).toBeNull();
  });

  test.each([
    ["届かない", new ApiError("network", "届かない")],
    ["404", new ApiError("not_found", "ない")],
    ["400", new ApiError("invalid", "断られた", 400)],
    ["401", new ApiError("unauthorized", "ログインが切れた")],
    ["sendo のユーザーが違う", new ApiError("unauthorized", "違う", 401, "account_changed")],
  ])("%s のときは、前の印も消す", async (_name, error) => {
    const { mark, calls, now } = started();
    calls[0]?.resolve(health("critical"));
    await settle();
    now.value = MARK_REFRESH_MS;
    mark.visible();
    calls[1]?.reject(error);
    await settle();
    expect(mark.mark).toBeNull();
  });
});

describe("入口の印と Dashboard", () => {
  test("開いている間は裏で読まず、印はタブの答えの数と同じ。消したら消え、閉じても残す", async () => {
    const { mark, calls, now } = started();
    calls[0]?.resolve(health("warning"));
    await settle();
    const detach = mark.attachDashboard();
    mark.showDashboard(null);
    expect(mark.mark).toBeNull();
    mark.dashboardStarted();
    mark.showDashboard(health("critical", "warning"));
    expect(mark.mark).toEqual({ count: 2, tone: "danger" });

    now.value = MARK_REFRESH_MS * 3;
    mark.visible();
    mark.setRequest(ids("u1", "w1"));
    mark.setPending(true);
    mark.setPending(false);
    expect(calls).toHaveLength(1);
    // 範囲を替えて Dashboard が消したら、印も消える
    mark.showDashboard(null);
    expect(mark.mark).toBeNull();
    mark.showDashboard(health("warning"));
    detach();
    expect(mark.mark).toEqual({ count: 1, tone: "warning" });
    // 閉じたあとは渡されても使わない
    mark.showDashboard(health("critical"));
    expect(mark.mark).toEqual({ count: 1, tone: "warning" });
  });

  test("Dashboard の読み込みも 15 分を数える時刻に入る", () => {
    const { mark, calls, now } = started({ value: 0 });
    const detach = mark.attachDashboard();
    now.value = 10 * 60_000;
    mark.dashboardStarted();
    detach();
    now.value = 10 * 60_000 + MARK_REFRESH_MS - 1;
    mark.visible();
    expect(calls).toHaveLength(1);
    now.value = 10 * 60_000 + MARK_REFRESH_MS;
    mark.visible();
    expect(calls).toHaveLength(2);
  });

  test("開いたときに読みかけていた裏の答えは使わない", async () => {
    const { mark, calls } = started();
    mark.attachDashboard();
    mark.showDashboard(health("warning"));
    calls[0]?.resolve(health("critical", "critical"));
    await settle();
    expect(mark.mark).toEqual({ count: 1, tone: "warning" });
  });
});
