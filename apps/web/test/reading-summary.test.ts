import {
  ACCOUNT_CHANGED,
  ApiError,
  type ReadingSummary,
  type ReadingSummaryQuery,
} from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import { ReadingLoader, type ReadingRequest } from "../src/lib/dashboard/reading-summary.svelte";

/** Reading の区画の読み込み（docs/decisions/dashboard.md の 3・5） */

function summary(views: number): ReadingSummary {
  return {
    totals: { views, activeSeconds: views * 60, articles: views, linkOpens: 0 },
    workspaces: null,
    articles: [],
    articlesTruncated: false,
    feeds: [],
    feedsTruncated: false,
    slots: [],
  };
}

interface Call {
  userId: string;
  query: ReadingSummaryQuery;
  resolve: (value: ReadingSummary) => void;
  reject: (error: unknown) => void;
}

function harness(start = Date.parse("2026-12-01T03:00:00Z")) {
  const calls: Call[] = [];
  let now = start;
  const loader = new ReadingLoader(
    (userId, query) =>
      new Promise((resolve, reject) => calls.push({ userId, query, resolve, reject })),
    { now: () => now, timeZone: () => "Asia/Tokyo" },
  );
  return {
    loader,
    calls,
    setNow(value: number) {
      now = value;
    },
  };
}

const ALL: ReadingRequest = {
  key: "all-today",
  userId: "user-1",
  period: "today",
  scope: { kind: "all" },
};
const WORK: ReadingRequest = {
  key: "work-today",
  userId: "user-1",
  period: "today",
  scope: { kind: "ids", ids: ["w1"] },
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ReadingLoader", () => {
  test("操作が残っているかが分かるまで読まない。分かったら、期間の端とタイムゾーンと範囲を渡して読む", async () => {
    const { loader, calls } = harness();
    loader.setRequest(WORK);
    expect(calls).toHaveLength(0);
    expect(loader.loading).toBe(true);
    loader.setPending(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toEqual({
      since: "2026-12-01T00:00:00+09:00",
      until: "2026-12-02T00:00:00+09:00",
      timeZone: "Asia/Tokyo",
      workspaceIds: ["w1"],
    });
    calls[0]?.resolve(summary(2));
    await flush();
    expect(loader.summary?.totals.views).toBe(2);
    expect(loader.loading).toBe(false);
  });

  test("All ではワークスペースを渡さない", () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    expect(calls[0]?.query).not.toHaveProperty("workspaceIds");
  });

  test("範囲を変えたら、前の表示を消し、前の読み込みの答えは使わない", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    loader.setRequest(WORK);
    expect(loader.summary).toBeNull();
    expect(loader.loading).toBe(true);
    // 途中で All に戻し、先に始めた WORK の答えが遅れて届く
    loader.setRequest(ALL);
    calls[1]?.resolve(summary(99));
    await flush();
    expect(loader.summary).toBeNull();
    calls[2]?.resolve(summary(3));
    await flush();
    expect(loader.summary?.totals.views).toBe(3);
  });

  test("同じ期間と範囲を読み直すときは前の表示を残す。届かなければ前の表示に失敗を添える", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    loader.refresh();
    expect(loader.summary?.totals.views).toBe(1);
    calls[1]?.reject(new ApiError("network", "offline"));
    await flush();
    expect(loader.summary?.totals.views).toBe(1);
    expect(loader.failure).toBe("unreachable");
    // つながったら読み直す
    loader.refreshIfUnreachable();
    calls[2]?.resolve(summary(4));
    await flush();
    expect(loader.summary?.totals.views).toBe(4);
    expect(loader.failure).toBeNull();
    // 失敗していなければ、つながっても読み直さない
    loader.refreshIfUnreachable();
    expect(calls).toHaveLength(3);
  });

  test("400・401 は表示を消して文に替える", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    const cases: [ApiError, string][] = [
      [new ApiError("invalid", "bad", 400), "rejected"],
      [new ApiError("unauthorized", "signed out", 401), "unauthorized"],
    ];
    for (const [error, failure] of cases) {
      loader.refresh();
      calls.at(-1)?.reject(error);
      await flush();
      expect(loader.summary).toBeNull();
      expect(loader.failure).toBe(failure);
    }
  });

  test("404 は届かないときと同じに、前の表示を残して失敗を添え、つながったら読み直す", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    loader.refresh();
    calls[1]?.reject(new ApiError("not_found", "gone", 404));
    await flush();
    expect(loader.summary?.totals.views).toBe(1);
    expect(loader.failure).toBe("unreachable");
    loader.refreshIfUnreachable();
    calls[2]?.resolve(summary(2));
    await flush();
    expect(loader.summary?.totals.views).toBe(2);
    expect(loader.failure).toBeNull();
  });

  test("ユーザーが替わったと分かったら、表示を消し、読み込み中のままにする", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    loader.refresh();
    calls[1]?.reject(new ApiError("unauthorized", "switched", undefined, ACCOUNT_CHANGED));
    await flush();
    expect(loader.summary).toBeNull();
    expect(loader.failure).toBeNull();
    expect(loader.loading).toBe(true);
  });

  test("手元のデータを消した知らせで、出している集計と読みかけの答えを捨てる", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    loader.refresh();
    loader.discard();
    expect(loader.summary).toBeNull();
    calls[1]?.resolve(summary(5));
    await flush();
    expect(loader.summary).toBeNull();
  });

  test("操作が積まれたら表示を消して待ち、送り終えたら読む", async () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    // 読み直しの途中で積まれた
    loader.refresh();
    loader.setPending(true);
    expect(loader.summary).toBeNull();
    expect(loader.waitingForOps).toBe(true);
    calls[1]?.resolve(summary(7));
    await flush();
    expect(loader.summary).toBeNull();
    // 待っている間は、読み直しを頼まれても読まない
    loader.refresh();
    expect(calls).toHaveLength(2);
    loader.setPending(false);
    expect(calls).toHaveLength(3);
    calls[2]?.resolve(summary(8));
    await flush();
    expect(loader.summary?.totals.views).toBe(8);
    expect(loader.waitingForOps).toBe(false);
  });

  test("日付が変わってから読み直すと、前の日の表示を消してから読む", async () => {
    const { loader, calls, setNow } = harness(Date.parse("2026-12-01T14:00:00Z"));
    loader.setPending(false);
    loader.setRequest(ALL);
    calls[0]?.resolve(summary(1));
    await flush();
    setNow(Date.parse("2026-12-01T15:30:00Z"));
    loader.refresh();
    expect(loader.summary).toBeNull();
    expect(calls[1]?.query.since).toBe("2026-12-02T00:00:00+09:00");
  });

  test("読まない頼み（null）では読み込み中にしない", () => {
    const { loader, calls } = harness();
    loader.setPending(false);
    loader.setRequest(null);
    expect(loader.loading).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
