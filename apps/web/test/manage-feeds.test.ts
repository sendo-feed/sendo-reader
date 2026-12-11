// 購読の管理の Feeds（manage-feeds.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { afterEach, describe, expect, test, vi } from "vitest";
import { bell, feed, flush, ManageFeedsLike, settle } from "./manage-parts.svelte";

/**
 * 購読の管理の Feeds の読み込みと購読ごとの操作（#621 で components/manage/Feeds.svelte から分けた）。
 * Feeds.svelte と同じく、部品の初期化の中で ManageFeeds を作って connect を呼ぶ（manage-parts.svelte.ts）
 */

const offers = vi.hoisted(() => [] as (() => boolean)[]);
vi.mock("../src/lib/notifications/notification-suggestion.svelte", () => ({
  notificationSuggestion: {
    offer: async (wanted: () => boolean) => {
      offers.push(wanted);
    },
  },
}));

let page: ManageFeedsLike | undefined;

afterEach(() => {
  page?.destroy();
  page = undefined;
  offers.length = 0;
});

function open(setup?: ConstructorParameters<typeof ManageFeedsLike>[0]): ManageFeedsLike {
  page = new ManageFeedsLike(setup);
  return page;
}

const TIMES = { lastFetchedAt: 1, lastSuccessfulFetchAt: 1, sitemap: null };
const NEWER = { lastFetchedAt: 2, lastSuccessfulFetchAt: 2, sitemap: null };

describe("最新記事の日付", () => {
  test("開いたときに読み、記事か購読の表が変わったら読み直す。前の読み込みの答えは使わない", async () => {
    const { reader, feeds } = open();
    expect(reader.client.latestDates).toHaveLength(1);
    expect(feeds.latestArticleDates).toBeNull();

    reader.client.change("bells");
    expect(reader.client.latestDates).toHaveLength(1);
    reader.client.change("articles");
    reader.client.change("feeds");
    expect(reader.client.latestDates).toHaveLength(3);

    reader.client.latestDates[2]?.resolve(new Map([["f1", 3]]));
    reader.client.latestDates[0]?.resolve(new Map([["f1", 1]]));
    reader.client.latestDates[1]?.resolve(new Map([["f1", 2]]));
    await settle();
    expect(feeds.latestArticleDates).toEqual(new Map([["f1", 3]]));
  });

  test("読めなければ、読んでいないまま（—）にする", async () => {
    const { reader, feeds } = open();
    reader.client.latestDates[0]?.reject(new Error("db"));
    await settle();
    expect(feeds.latestArticleDates).toBeNull();
  });

  test("ユーザーが替わったら消して読み直し、ログアウトしたら読まない。閉じたら知らせを受けない", async () => {
    const { reader, feeds, destroy } = open();
    reader.client.latestDates[0]?.resolve(new Map([["f1", 1]]));
    await settle();

    reader.user = { id: "u2" };
    flush();
    expect(feeds.latestArticleDates).toBeNull();
    expect(reader.client.latestDates).toHaveLength(2);

    reader.user = null;
    flush();
    reader.client.latestDates[1]?.resolve(new Map([["f1", 9]]));
    await settle();
    expect(feeds.latestArticleDates).toBeNull();
    expect(reader.client.listeners).toBe(0);

    reader.user = { id: "u2" };
    flush();
    destroy();
    page = undefined;
    expect(reader.client.listeners).toBe(0);
  });

  test("Oldest first は、最新記事の古い順に並べ、記事のない購読は後ろにする", async () => {
    const { reader, feeds } = open();
    reader.client.latestDates[0]?.resolve(
      new Map([
        ["new", 30],
        ["old", 10],
      ]),
    );
    await settle();
    const sorted = feeds.oldestFirst([feed("none"), feed("new"), feed("old")]);
    expect(sorted.map((item) => item.id)).toEqual(["old", "new", "none"]);
  });
});

describe("取得時刻", () => {
  test("窓を開いたら手元の記録を出してから sendo に聞き直し、閉じたら読まない", async () => {
    const { reader, feeds } = open();
    expect(reader.client.cachedTimes).toHaveLength(0);

    page?.open("f1");
    expect(feeds.fetchTimesStatus).toBe("loading");
    expect(reader.client.cachedTimes.map((call) => call.args)).toEqual(["f1"]);
    reader.client.cachedTimes[0]?.resolve(TIMES);
    await settle();
    expect(feeds.fetchTimes).toEqual(TIMES);
    expect(feeds.fetchTimesStatus).toBe("loading");

    reader.client.latestTimes[0]?.resolve(NEWER);
    await settle();
    expect(feeds.fetchTimes).toEqual(NEWER);
    expect(feeds.fetchTimesStatus).toBe("ready");

    if (page !== undefined) page.menuOpen = false;
    flush();
    expect(feeds.fetchTimes).toBeNull();
    expect(feeds.fetchTimesStatus).toBe("loading");
  });

  test("sendo に届かなければ、手元の記録を残して unavailable にする", async () => {
    const { reader, feeds } = open();
    page?.open("f1");
    reader.client.cachedTimes[0]?.resolve(TIMES);
    await settle();
    reader.client.latestTimes[0]?.resolve(null);
    await settle();
    expect(feeds.fetchTimes).toEqual(TIMES);
    expect(feeds.fetchTimesStatus).toBe("unavailable");
  });

  test("手元の記録を読めなければ unavailable にする", async () => {
    const { reader, feeds } = open();
    page?.open("f1");
    reader.client.cachedTimes[0]?.reject(new Error("db"));
    await settle();
    expect(feeds.fetchTimes).toBeNull();
    expect(feeds.fetchTimesStatus).toBe("unavailable");
  });

  test("聞いている間に別の購読に替えたら、前の購読の答えは使わない", async () => {
    const { reader, feeds } = open();
    page?.open("f1");
    page?.open("f2");
    reader.client.cachedTimes[0]?.resolve(TIMES);
    await settle();
    expect(feeds.fetchTimes).toBeNull();
    expect(reader.client.latestTimes).toHaveLength(0);

    reader.client.cachedTimes[1]?.resolve(NEWER);
    await settle();
    expect(feeds.fetchTimes).toEqual(NEWER);
    expect(reader.client.latestTimes.map((call) => call.args)).toEqual(["f2"]);
  });
});

describe("ベル", () => {
  test("押したらすぐ付けた見込みを出し、書き込みを待つ。付けたら通知を勧める", async () => {
    const { reader, feeds } = open();
    await settle();
    expect(feeds.hasBell("f1")).toBe(false);

    const done = feeds.toggleBell("f1");
    expect(feeds.hasBell("f1")).toBe(true);
    expect(reader.client.bellWrites.map((call) => call.args)).toEqual([{ feedId: "f1", on: true }]);
    reader.client.bells = [bell("b1", "f1")];
    reader.client.bellWrites[0]?.resolve();
    await done;
    expect(feeds.hasBell("f1")).toBe(true);
    // 勧めるのは、確かめ終えたときにまだ付いていれば
    expect(offers.map((wanted) => wanted())).toEqual([true]);
  });

  test("外すときは勧めない。書けなければ失敗を投げ、手元の DB の状態に戻る", async () => {
    const { reader, feeds } = open((reader) => {
      reader.client.bells = [bell("b1", "f1")];
    });
    await settle();
    expect(feeds.hasBell("f1")).toBe(true);

    const done = feeds.toggleBell("f1");
    expect(feeds.hasBell("f1")).toBe(false);
    reader.client.bellWrites[0]?.reject(new Error("db"));
    await expect(done).rejects.toThrow("db");
    expect(feeds.hasBell("f1")).toBe(true);
    expect(offers).toHaveLength(0);
  });

  test("出している言葉と、ほかのベルがあるかを答える", async () => {
    const { feeds } = open((reader) => {
      reader.client.bells = [bell("b1", "f1", "go"), bell("b2", "f1", "rust"), bell("b3", "f2")];
    });
    await settle();
    expect(feeds.bellWords("f1")).toBe("rust");
    expect(feeds.bellWords("f2")).toBe("");
    expect(feeds.hasOtherBells("f1")).toBe(true);
    expect(feeds.hasOtherBells("f2")).toBe(false);
  });

  test("言葉：上限を超えるものと、もうその組のものは積まない。変われば積む", async () => {
    const { reader, feeds } = open((reader) => {
      reader.client.bells = [bell("b1", "f1", "rust")];
    });
    await settle();

    expect(await feeds.setBellWords("f1", "x".repeat(1000))).toBe("invalid");
    expect(await feeds.setBellWords("f1", "rust")).toBe("unchanged");
    expect(reader.client.bellWrites).toHaveLength(0);

    const done = feeds.setBellWords("f1", "");
    expect(reader.client.bellWrites.map((call) => call.args)).toEqual([
      { feedId: "f1", words: "" },
    ]);
    // 空は購読だけのベル
    expect(feeds.bellWords("f1")).toBe("");
    reader.client.bellWrites[0]?.resolve();
    expect(await done).toBe("saved");
  });
});

describe("購読の操作", () => {
  test("自動のタグ、フォルダ、ワークスペース、購読をやめる操作を窓口に渡す", async () => {
    const { reader, feeds } = open();
    await feeds.setAutoTagging("f1", false);
    await feeds.moveToFolder("f1", null);
    expect(await feeds.moveToWorkspace(feed("f1", { subscriptionId: "s1" }), "w1")).toBe(true);
    await feeds.unsubscribe("f1");
    expect(reader.client.calls).toEqual([
      ["setFeedAutoTagging", "f1", false],
      ["moveFeed", "f1", null],
      ["moveFeedToWorkspace", "f1", "s1", "w1"],
      ["unsubscribe", "f1"],
    ]);
  });

  test("購読の ID がまだない購読は、ワークスペースへ移さない", async () => {
    const { reader, feeds } = open();
    expect(await feeds.moveToWorkspace(feed("f1"), "w1")).toBe(false);
    expect(reader.client.calls).toEqual([]);
  });
});
