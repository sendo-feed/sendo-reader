// Dashboard の読み込み（dashboard-page.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { ApiError, type Article, type ReadingSummary, type UserHealth } from "@sendo-reader/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WhenCursor } from "../src/lib/dashboard/dashboard-page.svelte";
import { DashboardLike, flush, settle } from "./dashboard-parts.svelte";

// 行の失敗の文（errors.ts）が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * Dashboard の画面の読み込みのきっかけ（#608 で routes/Dashboard.svelte から分けた。docs/decisions/dashboard.md、
 * docs/decisions/dashboard-issues.md）。Dashboard.svelte と同じく、部品の初期化の中で DashboardPage を作って
 * connect を呼ぶ（dashboard-parts.svelte.ts）
 */

function summary(articleIds: string[] = []): ReadingSummary {
  return {
    totals: { views: 1, activeSeconds: 60, articles: articleIds.length, linkOpens: 0 },
    workspaces: null,
    articles: articleIds.map((articleId) => ({
      articleId,
      title: articleId,
      url: null,
      feedId: null,
      feedTitle: null,
      views: 1,
      activeSeconds: 60,
      maxDepth: null,
      linkOpens: 0,
      firstAt: 0,
      lastAt: 0,
      starred: null,
    })),
    articlesTruncated: false,
    feeds: [],
    feedsTruncated: false,
    slots: [],
  };
}

function health(...states: string[]): UserHealth {
  return {
    health: states.map((state) => ({
      metric: "subscription-fetch-failure",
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

/** 画面の document と window の代わり（テストは Node で動く） */
class FakeDocument extends EventTarget {
  visibilityState: "visible" | "hidden" = "visible";
}

let dashboard: DashboardLike;
let fakeDocument: FakeDocument;
let fakeWindow: EventTarget;

beforeEach(() => {
  fakeDocument = new FakeDocument();
  fakeWindow = new EventTarget();
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
  dashboard = new DashboardLike();
});

afterEach(() => {
  dashboard.destroy();
  vi.unstubAllGlobals();
});

/** 送られていない操作がないと答え、両方の読み込みを始めさせる */
async function noPendingOps(): Promise<void> {
  dashboard.reader.client.pendingChecks.at(-1)?.resolve(false);
  await settle();
}

describe("読むきっかけ", () => {
  test("開くと、送られていない操作を確かめてから Reading と Issues を別々に読み、入口の印を止める", async () => {
    const { client, issuesMark } = dashboard.reader;
    expect(issuesMark.attached).toBe(1);
    // 確かめ終えるまでは読まない
    expect(client.readings).toHaveLength(0);
    expect(client.healths).toHaveLength(0);
    expect(dashboard.page.reading.loading).toBe(true);

    await noPendingOps();
    expect(client.readings.map((call) => call.args.userId)).toEqual(["u1"]);
    expect(client.healths.map((call) => call.args.query)).toEqual([{}]);
    // Dashboard の読み込みも、入口の印の 15 分を数える時刻に入れる
    expect(issuesMark.started).toBe(1);

    client.healths[0]?.resolve(health("critical", "warning", "ok"));
    await settle();
    flush();
    // 印を Issues のタブの数と同じにする
    expect(issuesMark.shown.at(-1)).toEqual(health("critical", "warning", "ok"));
    expect(dashboard.page.issuesBadge).toEqual({
      count: 2,
      tone: "danger",
      conclusion: expect.any(String),
    });

    dashboard.destroy();
    expect(issuesMark.attached).toBe(0);
  });

  test("期間を変えると Reading だけを読み直し、範囲を変えると両方を読み直す", async () => {
    const { client } = dashboard.reader;
    await noPendingOps();
    expect(client.readings).toHaveLength(1);
    expect(client.healths).toHaveLength(1);

    dashboard.period = "7d";
    flush();
    expect(client.readings).toHaveLength(2);
    expect(client.healths).toHaveLength(1);

    dashboard.reader.workspaces = [{ id: "w1" }, { id: "w2" }];
    dashboard.reader.workspaceIds = ["w2", "w1", "gone"];
    flush();
    // 手元の一覧にないワークスペースは除き、並べて渡す
    expect(dashboard.page.scope).toEqual({ kind: "ids", ids: ["w1", "w2"] });
    expect(client.readings).toHaveLength(3);
    expect(client.healths.at(-1)?.args.query).toEqual({ workspaceIds: ["w1", "w2"] });
  });

  test("同期で手元の一覧を読み直している間は前の範囲のまま、引き継いだ選択を照らす前と 0 件選択は読まない", async () => {
    const { reader } = dashboard;
    reader.workspaceSelectionInherited = true;
    reader.workspaceIds = ["w1"];
    flush();
    expect(dashboard.page.scope).toBeNull();
    await noPendingOps();
    expect(reader.client.readings).toHaveLength(0);

    reader.workspaceSelectionInherited = false;
    reader.workspaces = [{ id: "w1" }];
    flush();
    expect(reader.client.readings).toHaveLength(1);

    reader.workspaceDataReady = false;
    reader.workspaces = [];
    flush();
    expect(dashboard.page.scope).toEqual({ kind: "ids", ids: ["w1"] });
    expect(reader.client.readings).toHaveLength(1);

    reader.workspaceDataReady = true;
    reader.workspaces = [{ id: "w1" }];
    reader.workspaceIds = [];
    flush();
    expect(dashboard.page.scope).toEqual({ kind: "none" });
    expect(reader.client.readings).toHaveLength(1);
    expect(dashboard.page.reading.loading).toBe(false);
  });

  test("ログアウトしたら読まない", async () => {
    dashboard.reader.user = null;
    flush();
    await noPendingOps();
    expect(dashboard.reader.client.readings).toHaveLength(0);
    expect(dashboard.reader.client.healths).toHaveLength(0);
  });
});

describe("送られていない操作", () => {
  test("購読の所属を変える操作が残っている間は読まず、未送信の数が変わったら確かめ直して読む", async () => {
    const { reader } = dashboard;
    reader.client.pendingChecks[0]?.resolve(true);
    await settle();
    expect(reader.client.readings).toHaveLength(0);
    expect(dashboard.page.reading.waitingForOps).toBe(true);

    reader.status = { pending: 0, syncing: false, error: null };
    flush();
    expect(reader.client.pendingChecks).toHaveLength(2);
    await noPendingOps();
    expect(reader.client.readings).toHaveLength(1);
    expect(reader.client.healths).toHaveLength(1);
  });

  test("確かめ直しが重なったら、後に始めた答えだけを使う", async () => {
    const { reader } = dashboard;
    reader.articlesVersion += 1;
    flush();
    expect(reader.client.pendingChecks).toHaveLength(2);
    // 後の確かめが先に「残っていない」と答え、前の確かめが遅れて「残っている」と答えた
    reader.client.pendingChecks[1]?.resolve(false);
    await settle();
    reader.client.pendingChecks[0]?.resolve(true);
    await settle();
    expect(dashboard.page.reading.waitingForOps).toBe(false);
    expect(reader.client.readings).toHaveLength(1);
  });

  test("確かめられない（版の違うタブなど）ときは読む", async () => {
    dashboard.reader.client.pendingChecks[0]?.reject(new Error("protocol"));
    await settle();
    expect(dashboard.reader.client.readings).toHaveLength(1);
    expect(dashboard.reader.client.healths).toHaveLength(1);
  });

  test("待っている間に同期がログイン切れか届かずに止まったら、そのわけを出し、Retry で同期を頼む", async () => {
    const { reader, page } = dashboard;
    reader.client.pendingChecks[0]?.resolve(true);
    await settle();
    reader.status = { pending: 1, syncing: true, error: null };
    flush();
    expect(page.readingStopped).toBeNull();

    reader.status = { pending: 1, syncing: false, error: "unauthorized" };
    flush();
    expect(page.readingStopped).toBe("unauthorized");
    expect(page.issuesStopped).toBe("unauthorized");

    reader.status = { pending: 1, syncing: false, error: "network" };
    flush();
    expect(page.readingStopped).toBe("unreachable");

    page.retryReading();
    page.retryIssues();
    await settle();
    expect(reader.client.syncs).toBe(2);
    expect(reader.client.readings).toHaveLength(0);
  });

  test("操作を待っていなければ、Retry は同じ範囲を読み直す", async () => {
    await noPendingOps();
    const { reader, page } = dashboard;
    reader.client.readings[0]?.reject(new ApiError("network", "offline"));
    await settle();
    page.retryReading();
    page.retryIssues();
    expect(reader.client.syncs).toBe(0);
    expect(reader.client.readings).toHaveLength(2);
    expect(reader.client.healths).toHaveLength(2);
  });
});

describe("外したベル", () => {
  test("外す操作を書き終えたら送り終えたかを確かめ、送り終えていたら指標を読み直す", async () => {
    const { reader, page } = dashboard;
    await noPendingOps();
    reader.client.healths[0]?.resolve(health("warning"));
    await settle();

    page.issues.hideBell("b1");
    flush();
    expect(reader.client.bellChecks).toHaveLength(0);
    page.issues.bellWritten("b1", true);
    flush();
    expect(reader.client.bellChecks).toHaveLength(1);

    // まだ送っていない
    reader.client.bellChecks[0]?.resolve(["b1"]);
    await settle();
    expect(reader.client.healths).toHaveLength(1);

    // 送り終えた（同期の様子の未送信の数が変わった）
    reader.status = { pending: 0, syncing: false, error: null };
    flush();
    reader.client.bellChecks[1]?.resolve([]);
    await settle();
    expect(reader.client.healths).toHaveLength(2);
    expect(page.issues.hiddenBells.has("b1")).toBe(true);
    reader.client.healths[1]?.resolve(health("ok"));
    await settle();
    expect(page.issues.hiddenBells.has("b1")).toBe(false);
  });

  test("確かめられないときは、送り終えたとみなして読み直す", async () => {
    const { reader, page } = dashboard;
    await noPendingOps();
    page.issues.hideBell("b1");
    page.issues.bellWritten("b1", true);
    flush();
    reader.client.bellChecks[0]?.reject(new Error("protocol"));
    await settle();
    expect(reader.client.healths).toHaveLength(2);
  });
});

describe("前に戻った・つながった・消した", () => {
  test("前に戻ったら両方を読み直し、つながったら届かなかった方だけを読み直す。閉じたら聞かない", async () => {
    const { reader } = dashboard;
    await noPendingOps();
    reader.client.readings[0]?.reject(new ApiError("network", "offline"));
    reader.client.healths[0]?.resolve(health("ok"));
    await settle();

    fakeWindow.dispatchEvent(new Event("online"));
    expect(reader.client.readings).toHaveLength(2);
    expect(reader.client.healths).toHaveLength(1);

    fakeDocument.visibilityState = "hidden";
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(reader.client.readings).toHaveLength(2);
    fakeDocument.visibilityState = "visible";
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(reader.client.readings).toHaveLength(3);
    expect(reader.client.healths).toHaveLength(2);

    dashboard.destroy();
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(reader.client.readings).toHaveLength(3);
    expect(reader.client.listeners).toBe(0);
  });

  test("手元のデータを消したら、出している集計と指標を捨て、読みかけの答えも使わない", async () => {
    const { reader, page } = dashboard;
    await noPendingOps();
    reader.client.readings[0]?.resolve(summary());
    await settle();
    expect(page.reading.summary).not.toBeNull();

    reader.client.clear();
    expect(page.reading.summary).toBeNull();
    reader.client.healths[0]?.resolve(health("warning"));
    await settle();
    expect(page.issues.health).toBeNull();
  });
});

describe("手元で開ける記事", () => {
  test("集計の記事のうち、手元にあって範囲に入るものを開ける。記事が増えたら確かめ直す", async () => {
    const { reader, page } = dashboard;
    reader.workspaces = [{ id: "w1" }];
    reader.workspaceIds = ["w1"];
    flush();
    await noPendingOps();
    reader.client.readings.at(-1)?.resolve(summary(["a", "b"]));
    await settle();
    flush();
    expect(reader.client.articleReads.map((call) => call.args)).toEqual([
      { ids: ["a", "b"], workspaceIds: ["w1"] },
    ]);
    reader.client.articleReads[0]?.resolve([{ id: "a" } as Article]);
    await settle();
    expect([...page.openable]).toEqual(["a"]);

    reader.articlesVersion += 1;
    flush();
    expect(reader.client.articleReads).toHaveLength(2);
    // 読めなかったら、どれも開けない
    reader.client.articleReads[1]?.reject(new Error("db"));
    await settle();
    expect(page.openable.size).toBe(0);
  });

  test("読み直しの途中で集計が消えたら、前の答えは使わない", async () => {
    const { reader, page } = dashboard;
    await noPendingOps();
    reader.client.readings[0]?.resolve(summary(["a"]));
    await settle();
    flush();
    dashboard.period = "30d";
    flush();
    reader.client.articleReads[0]?.resolve([{ id: "a" } as Article]);
    await settle();
    expect(page.openable.size).toBe(0);
  });
});

describe("When のマス", () => {
  test("キーで動かし、端で止まる。Home と End は同じ曜日の端の時。ほかのキーは動かさない", () => {
    const when = new WhenCursor();
    expect(when.move("ArrowUp")).toEqual({ weekday: 1, hour: 0 });
    expect(when.move("ArrowLeft")).toEqual({ weekday: 1, hour: 0 });
    expect(when.move("End")).toEqual({ weekday: 1, hour: 23 });
    expect(when.move("ArrowRight")).toEqual({ weekday: 1, hour: 23 });
    when.focusOn({ weekday: 7, hour: 5 });
    expect(when.active).toEqual({ weekday: 7, hour: 5 });
    expect(when.move("ArrowDown")).toEqual({ weekday: 7, hour: 5 });
    expect(when.move("Home")).toEqual({ weekday: 7, hour: 0 });
    expect(when.move("a")).toBeNull();
    expect(when.focus).toEqual({ weekday: 7, hour: 0 });
    when.leave();
    expect(when.active).toBeNull();
  });
});
