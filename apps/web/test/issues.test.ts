import {
  ACCOUNT_CHANGED,
  ApiError,
  type Bell,
  type Feed,
  type UserHealth,
  type UserHealthMetric,
  type UserHealthQuery,
} from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  bellContent,
  formatIssueValue,
  isNoArticles,
  issueCount,
  issueDescriptions,
  issueHeadingId,
  issueMetricLabel,
  issueRows,
  issuesJudgedAt,
  issueTargets,
  parseTab,
  scopeLine,
  tabParam,
} from "../src/lib/issues";
import { IssuesLoader, type IssuesRequest } from "../src/lib/issues-loader.svelte";

/** Dashboard の Issues のタブ（docs/decisions/dashboard-issues.md） */

function metric(state: string, extra: Partial<UserHealthMetric> = {}): UserHealthMetric {
  return {
    metric: "subscription-fetch-failure",
    state,
    value: null,
    unit: null,
    judgedAt: null,
    description: null,
    targets: [],
    ...extra,
  };
}

describe("タブ", () => {
  test("issues だけを Issues として読み、知らない値とないときは Reading。Reading はクエリに付けない", () => {
    expect(parseTab("issues")).toBe("issues");
    expect(parseTab("foo")).toBe("reading");
    expect(parseTab(null)).toBe("reading");
    expect(tabParam("reading")).toBeNull();
    expect(tabParam("issues")).toBe("issues");
  });

  test("タブの名前の数は危険と注意の指標の数の和。危険があれば赤、注意だけなら黄。unknown と知らない状態は数えない", () => {
    expect(issueCount([metric("critical"), metric("warning")])).toEqual({
      count: 2,
      tone: "danger",
    });
    expect(issueCount([metric("warning"), metric("ok")])).toEqual({ count: 1, tone: "warning" });
    expect(issueCount([metric("unknown"), metric("surprising"), metric("ok")])).toBeNull();
    expect(issueCount([])).toBeNull();
  });
});

describe("カード", () => {
  test("呼び名は知っている指標だけ。知らない名前は文字のまま 64 文字で切る", () => {
    expect(issueMetricLabel("subscription-fetch-failure")).toBe("Fetch failures");
    expect(issueMetricLabel("subscription-quiet")).toBe("Quiet subscriptions");
    expect(issueMetricLabel("bell-limited")).toBe("Limited bells");
    expect(issueMetricLabel("constructor")).toBe("constructor");
    expect(issueMetricLabel("x".repeat(65))).toBe(`${"x".repeat(64)}…`);
    expect(issueHeadingId("bell-limited")).toBe("dashboard-issue-bell-limited");
    expect(issueHeadingId("constructor")).toBeNull();
  });

  test("今の値：minutes は長さ、notifications は 1 なら単数。ほかは Health と同じ", () => {
    expect(formatIssueValue(4560, "minutes")).toBe("3d 4h");
    expect(formatIssueValue(1, "notifications")).toBe("1 notification");
    expect(formatIssueValue(5, "notifications")).toBe("5 notifications");
    expect(formatIssueValue(0, "notifications")).toBe("0 notifications");
    expect(formatIssueValue(null, null)).toBe("—");
    expect(formatIssueValue(3, "widgets")).toBe("3 widgets");
  });

  test("判定した時刻は null を除いていちばん古いもの。すべて null なら null", () => {
    expect(
      issuesJudgedAt([
        metric("ok", { judgedAt: 30 }),
        metric("ok"),
        metric("ok", { judgedAt: 20 }),
      ]),
    ).toBe(20);
    expect(issuesJudgedAt([metric("ok"), metric("ok")])).toBeNull();
  });

  test("補足は unknown 以外を 3 つまで名前で、残りは数、unknown は数だけ。手元にない対象は Not synced", () => {
    const target = (name: string, state = "warning") => ({
      target: name,
      state,
      value: null,
      unit: null,
      description: null,
    });
    const names: Record<string, string> = { a: "Alpha", b: "Beta", d: "D".repeat(70) };
    const name = (t: { target: string }) => names[t.target] ?? null;
    expect(
      issueTargets(
        [target("a"), target("b"), target("c"), target("d"), target("u", "unknown")],
        name,
      ),
    ).toBe("Alpha, Beta, Not synced +1 · 1 unknown");
    expect(issueTargets([target("d")], name)).toBe(`${"D".repeat(64)}…`);
    expect(issueTargets([target("u", "unknown")], name)).toBe("1 unknown");
    expect(issueTargets([], name)).toBeNull();
  });
});

describe("区画", () => {
  const described = (target: string, state: string, description: string | null) => ({
    target,
    state,
    value: 1,
    unit: "minutes",
    description,
  });

  test("説明の文は同じ文を 1 つにまとめて返した順に、行は ok と unknown を除き、unknown は数だけ", () => {
    const item = metric("critical", {
      targets: [
        described("a", "critical", "止まっています。"),
        described("b", "warning", "失敗しています。"),
        described("c", "warning", "止まっています。"),
        described("d", "unknown", null),
        described("e", "ok", null),
      ],
    });
    expect(issueDescriptions(item)).toEqual(["止まっています。", "失敗しています。"]);
    const { rows, unknown } = issueRows(item);
    expect(rows.map((row) => row.target)).toEqual(["a", "b", "c"]);
    expect(unknown).toBe(1);
  });

  test("ベルの中身は Settings の Bells と同じ書き方。購読が手元になければ null", () => {
    const feed = { id: "f1", title: "News", displayName: null, url: "https://n.example" } as Feed;
    const base = { id: "b", subscriptionId: null, createdAt: 0 };
    expect(
      bellContent({ ...base, feedId: "f1", words: null, matchKey: null } as Bell, [feed]),
    ).toBe("News");
    expect(
      bellContent({ ...base, feedId: "f1", words: "rust", matchKey: "rust" } as Bell, [feed]),
    ).toBe("News · rust");
    expect(
      bellContent({ ...base, feedId: null, words: "<script>", matchKey: "x" } as Bell, []),
    ).toBe("<script>");
    expect(bellContent({ ...base, feedId: "gone", words: null, matchKey: null } as Bell, [])).toBe(
      null,
    );
  });

  test("記事のない購読：値が購読した時刻から判定した時刻までの長さと 1 分以内で同じで、手元に記事がないときだけ", () => {
    const subscribedAt = Date.parse("2026-10-01T00:00:30Z");
    const judgedAt = subscribedAt + 45 * 86_400_000;
    const minutes = 45 * 1440;
    const input = { unit: "minutes", subscribedAt, judgedAt, hasArticles: false };
    expect(isNoArticles({ ...input, value: minutes })).toBe(true);
    expect(isNoArticles({ ...input, value: minutes + 1 })).toBe(true);
    expect(isNoArticles({ ...input, value: minutes - 1 })).toBe(true);
    expect(isNoArticles({ ...input, value: minutes + 2 })).toBe(false);
    expect(isNoArticles({ ...input, value: minutes, hasArticles: true })).toBe(false);
    expect(isNoArticles({ ...input, value: minutes, judgedAt: null })).toBe(false);
    expect(isNoArticles({ ...input, value: null })).toBe(false);
  });
});

describe("範囲の表示", () => {
  test("出しているタブの答えを先にし、なければもう片方、どちらもなければ読み込み中か出さない", () => {
    const work = { workspaces: [{ id: "w", name: "Work" }] };
    const home = { workspaces: [{ id: "h", name: "Home" }] };
    expect(scopeLine({ shown: work, other: home, loading: false })).toEqual({
      kind: "names",
      names: ["Work"],
    });
    expect(scopeLine({ shown: null, other: home, loading: true })).toEqual({
      kind: "names",
      names: ["Home"],
    });
    expect(scopeLine({ shown: null, other: null, loading: true })).toEqual({ kind: "loading" });
    expect(scopeLine({ shown: null, other: null, loading: false })).toBeNull();
    expect(scopeLine({ shown: { workspaces: null }, other: null, loading: false })).toEqual({
      kind: "all",
    });
    expect(scopeLine({ shown: { workspaces: [] }, other: null, loading: false })).toEqual({
      kind: "empty",
    });
  });
});

interface Call {
  userId: string;
  query: UserHealthQuery;
  resolve: (value: UserHealth) => void;
  reject: (error: unknown) => void;
}

function harness() {
  const calls: Call[] = [];
  const loader = new IssuesLoader(
    (userId, query) =>
      new Promise((resolve, reject) => calls.push({ userId, query, resolve, reject })),
  );
  return { loader, calls };
}

const ALL: IssuesRequest = { key: "all", userId: "user-1", scope: { kind: "all" } };
const WORK: IssuesRequest = { key: "work", userId: "user-1", scope: { kind: "ids", ids: ["w1"] } };

function health(state: string): UserHealth {
  return { health: [metric(state)], workspaces: null };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("IssuesLoader", () => {
  test("操作を確かめるまでは読まず、All は workspaceIds を付けず、集合は付けて読む", async () => {
    const { loader, calls } = harness();
    loader.setRequest(ALL);
    expect(calls).toHaveLength(0);
    expect(loader.loading).toBe(true);
    loader.setPending(false);
    expect(calls[0]?.query).toEqual({});
    calls[0]?.resolve(health("ok"));
    await flush();
    expect(loader.health?.health[0]?.state).toBe("ok");
    expect(loader.loading).toBe(false);

    loader.setRequest(WORK);
    // 範囲を替えたら前の表示を消す
    expect(loader.health).toBeNull();
    expect(calls[1]?.query).toEqual({ workspaceIds: ["w1"] });
  });

  test("前の読み込みの途中で次を始めたら、前の答えは使わない", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    loader.setRequest(WORK);
    calls[1]?.resolve(health("warning"));
    calls[0]?.resolve(health("critical"));
    await flush();
    expect(loader.health?.health[0]?.state).toBe("warning");
  });

  test("同じ範囲を読み直すときは前の表示を残し、届かなければ残したまま失敗を添える", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(health("warning"));
    await flush();
    loader.refresh();
    expect(loader.health).not.toBeNull();
    calls[1]?.reject(new ApiError("network", "offline"));
    await flush();
    expect(loader.health?.health[0]?.state).toBe("warning");
    expect(loader.failure).toBe("unreachable");
    loader.refreshIfUnreachable();
    expect(calls).toHaveLength(3);
  });

  test("400 と 401 は表示を消して文に替える", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(health("warning"));
    await flush();
    loader.refresh();
    calls[1]?.reject(new ApiError("invalid", "bad", 400));
    await flush();
    expect(loader.health).toBeNull();
    expect(loader.failure).toBe("rejected");
    loader.refresh();
    calls[2]?.reject(new ApiError("unauthorized", "no"));
    await flush();
    expect(loader.failure).toBe("unauthorized");
  });

  test("404 のあとは、範囲を替えても、操作を送り終えても、読み直しても読まない", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.reject(new ApiError("not_found", "nope"));
    await flush();
    expect(loader.unavailable).toBe(true);
    loader.setRequest(WORK);
    loader.setPending(true);
    loader.setPending(false);
    loader.refresh();
    loader.discard();
    expect(calls).toHaveLength(1);
    expect(loader.unavailable).toBe(true);
    expect(loader.waitingForOps).toBe(false);
  });

  test("購読の所属を変える操作が積まれたら表示を消して待ち、送り終えたら読む", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(health("warning"));
    await flush();
    loader.setPending(true);
    expect(loader.health).toBeNull();
    expect(loader.waitingForOps).toBe(true);
    expect(loader.loading).toBe(true);
    loader.refresh();
    expect(calls).toHaveLength(1);
    loader.setPending(false);
    expect(calls).toHaveLength(2);
  });

  test("onCleared を受けたら出している指標を捨て、読みかけの答えも使わない。ユーザーが替わったら読み込み中のまま", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(health("warning"));
    await flush();
    loader.refresh();
    loader.discard();
    expect(loader.health).toBeNull();
    calls[1]?.resolve(health("critical"));
    await flush();
    expect(loader.health).toBeNull();

    loader.refresh();
    calls[2]?.reject(new ApiError("unauthorized", "changed", undefined, ACCOUNT_CHANGED));
    await flush();
    expect(loader.health).toBeNull();
    expect(loader.failure).toBeNull();
    expect(loader.loading).toBe(true);
  });
});
