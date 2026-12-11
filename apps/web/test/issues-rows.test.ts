// Issues の行（issues-rows.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import {
  ApiError,
  type Bell,
  type Feed,
  type UserHealthMetric,
  type UserHealthTarget,
} from "@sendo-reader/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type DashboardReaderLike, flush, IssuesRowsLike, settle } from "./dashboard-parts.svelte";

// 行の失敗の文（errors.ts）が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * Issues のタブの行（#608 で components/dashboard/IssuesContent.svelte から分けた。docs/decisions/
 * dashboard-issues.md の 4・6）。IssuesContent.svelte と同じく、部品の初期化の中で IssuesRows を作って connect を
 * 呼び、行のボタンと同じ操作を呼ぶ（dashboard-parts.svelte.ts）
 */

function feed(id: string, extra: Partial<Feed> = {}): Feed {
  return {
    id,
    url: `https://example.com/${id}`,
    title: id,
    displayName: null,
    siteUrl: null,
    folderId: null,
    iconUrl: null,
    createdAt: 0,
    ...extra,
  } as Feed;
}

function bell(id: string, feedId: string | null, words: string | null): Bell {
  return { id, subscriptionId: null, createdAt: 0, feedId, words, matchKey: words } as Bell;
}

function target(
  id: string,
  value: number | null,
  unit: string | null = "minutes",
): UserHealthTarget {
  return { target: id, state: "warning", value, unit, description: null } as UserHealthTarget;
}

function metric(name: string, judgedAt: number | null = null): UserHealthMetric {
  return {
    metric: name,
    state: "warning",
    value: null,
    unit: null,
    judgedAt,
    description: null,
    targets: [],
  };
}

let current: IssuesRowsLike | undefined;

afterEach(() => {
  current?.destroy();
  current = undefined;
});

/** 行を出す。手元の購読・ベル・記事のあるフィードを読み終えさせる */
async function shown(setup: (reader: DashboardReaderLike) => void = () => {}) {
  const harness = new IssuesRowsLike(setup);
  current = harness;
  harness.reader.client.latestDates.at(-1)?.resolve(new Map([["f1", 1]]));
  await settle();
  flush();
  return harness;
}

describe("手元の購読とベル", () => {
  test("購読・記事のあるフィード・ベルを読み終えるまでは出さない。記事が読めなくても読み終えたとする", async () => {
    const harness = new IssuesRowsLike((reader) => {
      reader.feeds = [feed("f1")];
    });
    current = harness;
    await settle();
    expect(harness.rows.ready).toBe(false);
    harness.reader.client.latestDates[0]?.reject(new Error("db"));
    await settle();
    expect(harness.rows.ready).toBe(true);
    expect(harness.rows.withArticles).toBeNull();
  });

  test("範囲の一覧を読み直している間は、前に読めた購読のまま", async () => {
    const harness = await shown((reader) => {
      reader.workspaceIds = ["w1"];
      reader.feeds = [feed("f1")];
    });
    expect(harness.rows.feedOf("f1")?.id).toBe("f1");
    harness.reader.workspaceDataReady = false;
    harness.reader.feeds = [];
    flush();
    expect(harness.rows.feedOf("f1")?.id).toBe("f1");
    harness.reader.workspaceDataReady = true;
    flush();
    expect(harness.rows.feedOf("f1")).toBeNull();
  });

  test("対象の名前は、購読ならフィードの名前、ベルなら中身、手元になければ null、知らない指標は文字のまま", async () => {
    const harness = await shown((reader) => {
      reader.feeds = [feed("f1", { displayName: "One" })];
      reader.client.bells = [bell("b1", "f1", "rust"), bell("b2", "gone", null)];
    });
    const { rows } = harness;
    expect(rows.targetName("subscription-quiet", target("f1", 1))).toBe("One");
    expect(rows.targetName("subscription-quiet", target("f2", 1))).toBeNull();
    expect(rows.targetName("bell-limited", target("b1", 1))).toBe("One · rust");
    expect(rows.targetName("bell-limited", target("b2", 1))).toBeNull();
    expect(rows.targetName("bell-limited", target("b9", 1))).toBeNull();
    expect(rows.targetName("future-metric", target("x", 1))).toBe("x");
  });

  test("長く記事のない購読は、手元に記事が 1 件もなく、購読してからの長さと 1 分以内なら No articles", async () => {
    const judgedAt = 120 * 60_000;
    const harness = await shown((reader) => {
      reader.feeds = [feed("f1"), feed("f2")];
    });
    const { rows } = harness;
    const quiet = metric("subscription-quiet", judgedAt);
    // f2 は記事がなく、購読してから 120 分（ちょうど 1 分ずれても同じ）
    expect(rows.rowValue(quiet, target("f2", 121), feed("f2"))).toBe(
      "No articles · subscribed 2h 1m",
    );
    expect(rows.rowValue(quiet, target("f2", 122), feed("f2"))).toMatch(/^Last article /);
    // f1 は記事がある
    expect(rows.rowValue(quiet, target("f1", 120), feed("f1"))).toMatch(/^Last article /);
    // 手元に購読がなければ、最後の記事からの長さ
    expect(rows.rowValue(quiet, target("f9", 120))).toMatch(/^Last article /);
    expect(rows.rowValue(quiet, target("f2", null), feed("f2"))).toBe("");
    expect(rows.rowValue(metric("bell-limited"), target("b1", 1200, "notifications"))).toBe(
      "1,200 not sent",
    );
    expect(rows.rowValue(metric("subscription-fetch-failure"), target("f1", 5))).toMatch(
      /^Failing /,
    );
  });
});

describe("Subscribe", () => {
  test("候補を元の購読と同じワークスペースに足し、範囲の外に入ったら知らせて、指標を読み直す", async () => {
    const harness = await shown((reader) => {
      reader.workspaceIds = ["w1"];
    });
    const { rows, reader, loader } = harness;
    const running = rows.subscribeCandidate(feed("f1", { workspaceId: "w1" }), "https://new/");
    expect(rows.subscribing.has("f1")).toBe(true);
    // 待っている間に押しても、2 回は頼まない
    await rows.subscribeCandidate(feed("f1", { workspaceId: "w1" }), "https://new/");
    expect(reader.client.subscribes).toHaveLength(1);
    expect(reader.client.subscribes[0]?.args).toEqual({ url: "https://new/", workspace: "w1" });

    reader.client.subscribes[0]?.resolve(feed("f9", { workspaceId: "w2" }));
    await running;
    expect(rows.subscribing.size).toBe(0);
    expect(rows.rowNotices.get("f1")).toBe("購読しました。追加先は現在の閲覧範囲外です。");
    expect(loader.subscribedUrls.has("https://new/")).toBe(true);
    expect(rows.isSubscribed("https://new/")).toBe(true);
  });

  test("未割り当ての購読は sendo のデフォルトに入れ、所属を持たない手元の行には何も指定しない", async () => {
    const { rows, reader } = await shown();
    const unassigned = rows.subscribeCandidate(feed("f1", { workspaceId: null }), "https://a/");
    const unknown = rows.subscribeCandidate(feed("f2"), "https://b/");
    expect(reader.client.subscribes.map((call) => call.args.workspace)).toEqual([
      { useDefault: true },
      null,
    ]);
    reader.client.subscribes[0]?.resolve(null);
    reader.client.subscribes[1]?.resolve(feed("f8", { workspaceId: "w1" }));
    await Promise.all([unassigned, unknown]);
    // All を見ているので、範囲の外とは知らせない
    expect(rows.rowNotices.get("f1")).toBe("購読しました。");
    expect(rows.rowNotices.get("f2")).toBe("購読しました。");
  });

  test("元の購読の所属先が消えていたら、同期を頼み、行に失敗を出す。やり直すと前の失敗を消す", async () => {
    const { rows, reader, loader } = await shown();
    const first = rows.subscribeCandidate(feed("f1", { workspaceId: "w1" }), "https://new/");
    reader.client.subscribes[0]?.reject(
      new ApiError("not_found", "no workspace", 404, "workspace_not_found"),
    );
    await first;
    expect(reader.client.syncs).toBe(1);
    expect(rows.rowErrors.has("f1")).toBe(true);
    expect(loader.subscribedUrls.size).toBe(0);

    const again = rows.subscribeCandidate(feed("f1", { workspaceId: "w1" }), "https://new/");
    expect(rows.rowErrors.has("f1")).toBe(false);
    reader.client.subscribes[1]?.reject(new ApiError("network", "offline"));
    await again;
    expect(reader.client.syncs).toBe(1);
    expect(rows.rowErrors.has("f1")).toBe(true);
  });
});

describe("Unsubscribe", () => {
  test("確かめてからやめ、やめられたら窓を閉じる。やめられなければ窓に失敗を出す", async () => {
    const { rows, reader } = await shown();
    rows.askUnsubscribe(feed("f1"));
    expect(rows.confirmOpen).toBe(true);

    const failing = rows.unsubscribe();
    reader.client.unsubscribes[0]?.reject(new Error("db"));
    await failing;
    expect(rows.confirmOpen).toBe(true);
    expect(rows.confirmError).not.toBeNull();

    const ok = rows.unsubscribe();
    expect(rows.confirmError).toBeNull();
    expect(reader.client.unsubscribes.map((call) => call.args)).toEqual(["f1", "f1"]);
    reader.client.unsubscribes[1]?.resolve();
    await ok;
    expect(rows.confirmOpen).toBe(false);
  });
});

describe("Remove bell", () => {
  test("行をすぐ隠し、書けたら送り終えるのを待ち、書けなければ隠すのをやめて失敗を出す", async () => {
    const { rows, reader, loader } = await shown((reader) => {
      reader.client.bells = [bell("b1", null, "rust"), bell("b2", null, "go")];
    });
    expect(rows.bells.map((item) => item.id)).toEqual(["b1", "b2"]);

    const removing = rows.removeBell(bell("b1", null, "rust"));
    expect(loader.hiddenBells.has("b1")).toBe(true);
    // 書き込みを待たずに見込みを出す
    expect(rows.bells.map((item) => item.id)).toEqual(["b2"]);
    reader.client.bellRemovals[0]?.resolve();
    await removing;
    expect(loader.unsentBells).toBe(1);

    const failing = rows.removeBell(bell("b2", null, "go"));
    reader.client.bellRemovals[1]?.reject(new Error("db"));
    await failing;
    expect(loader.hiddenBells.has("b2")).toBe(false);
    expect(rows.rowErrors.has("b2")).toBe(true);
  });
});
