import {
  ApiError,
  type Feed,
  type FeedCandidate,
  type SubscriptionPreview,
} from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  AddFeedActions,
  type AddFeedReader,
  type SubscribeRequest,
} from "../src/lib/manage/add-feed";

/**
 * 購読を足す操作（#621 で components/manage/AddFeed.svelte から分けた）。部品と同じく、reader を渡して作り、
 * 入れた URL で find、選んだもので subscribe を呼ぶ
 */

type Page = Extract<SubscriptionPreview, { kind: "page" }>["page"];

function page(extra: Partial<Page> = {}): Page {
  return { url: "https://site.test/news", title: "News", articles: [], sitemap: null, ...extra };
}

function sitemap(groups: number): Page["sitemap"] {
  return { groups: Array.from({ length: groups }, () => ({})) } as unknown as Page["sitemap"];
}

function article(): Page["articles"][number] {
  return {} as Page["articles"][number];
}

function harness(answers: {
  discover?: () => Promise<FeedCandidate[]>;
  preview?: () => Promise<SubscriptionPreview>;
  subscribe?: () => Promise<Feed | null>;
  workspaceIds?: readonly string[] | undefined;
}) {
  const calls: unknown[][] = [];
  let syncs = 0;
  const reader: AddFeedReader & { workspaceIds: readonly string[] | undefined } = {
    workspaceIds: answers.workspaceIds,
    client: {
      discoverFeeds: async (url: string) => {
        calls.push(["discoverFeeds", url]);
        return (await answers.discover?.()) ?? [];
      },
      previewSubscription: async (url: string) => {
        calls.push(["previewSubscription", url]);
        if (answers.preview === undefined) throw new Error("preview");
        return answers.preview();
      },
      subscribe: async (...args: unknown[]) => {
        calls.push(["subscribe", ...args]);
        return answers.subscribe === undefined ? null : answers.subscribe();
      },
      syncNow: async () => {
        syncs += 1;
        return {} as never;
      },
    } as unknown as AddFeedReader["client"],
  };
  return { actions: new AddFeedActions(reader), reader, calls, syncs: () => syncs };
}

const REQUEST: SubscribeRequest = {
  url: "https://site.test/feed",
  folderId: "folder",
  workspace: "w1",
  sitemapPrefixes: null,
};

describe("見つける", () => {
  test("フィードが見つかれば、記事の一覧のページとしては読まない", async () => {
    const candidates = [{ url: "https://site.test/feed", title: "Site" }];
    const { actions, calls } = harness({ discover: async () => candidates });
    let paged = false;
    const found = await actions.find("https://site.test/", () => {
      paged = true;
    });
    expect(found).toEqual({ kind: "feeds", candidates });
    expect(paged).toBe(false);
    expect(calls).toEqual([["discoverFeeds", "https://site.test/"]]);
  });

  test("フィードがなければ、知らせてから記事の一覧のページとして読む。フィードとして読めたら候補にする", async () => {
    const candidate = { url: "https://site.test/rss", title: null };
    const { actions, calls } = harness({
      preview: async () => ({ kind: "feed", feed: candidate }),
    });
    const order: string[] = [];
    const found = await actions.find("https://site.test/", () => order.push("page"));
    expect(found).toEqual({ kind: "feeds", candidates: [candidate] });
    expect(order).toEqual(["page"]);
    expect(calls.map(([name]) => name)).toEqual(["discoverFeeds", "previewSubscription"]);
  });

  test("区切りの候補があるか、カードがなければ区切りの方式、区切りの候補がなくカードがあればカードの方式を勧める", async () => {
    const cases: [Page, "sitemap" | "cards"][] = [
      [page({ sitemap: sitemap(1), articles: [article()] }), "sitemap"],
      [page({ sitemap: sitemap(0), articles: [] }), "sitemap"],
      [page({ sitemap: sitemap(0), articles: [article()] }), "cards"],
      [page({ sitemap: null, articles: [article()] }), "cards"],
    ];
    for (const [preview, method] of cases) {
      const { actions } = harness({ preview: async () => ({ kind: "page", page: preview }) });
      expect(await actions.find("https://site.test/", () => {})).toEqual({
        kind: "page",
        page: preview,
        method,
      });
    }
  });

  test("読めなければ失敗を投げる", async () => {
    const { actions } = harness({});
    await expect(actions.find("https://site.test/", () => {})).rejects.toThrow("preview");
  });
});

describe("購読する", () => {
  test("頼みをそのまま窓口に渡し、足した先が選んでいる範囲の内か外かを返す", async () => {
    const cases: [readonly string[] | undefined, string | null | undefined, boolean][] = [
      [undefined, "w2", false],
      [["w1"], "w1", false],
      [["w1"], "w2", true],
      [["w1"], null, true],
      [["w1"], undefined, false],
    ];
    for (const [workspaceIds, workspaceId, outside] of cases) {
      const added = { id: "f1", workspaceId } as Feed;
      const { actions, calls } = harness({ subscribe: async () => added, workspaceIds });
      expect(await actions.subscribe(REQUEST)).toEqual({ ok: true, feed: added, outside });
      expect(calls).toEqual([["subscribe", "https://site.test/feed", "folder", "w1", null]]);
    }
  });

  test("購読している間に選んだ範囲が替わったら、替わったあとの範囲で判定する", async () => {
    let finish: (feed: Feed) => void = () => {};
    const { actions, reader } = harness({
      subscribe: () => new Promise((resolve) => (finish = resolve)),
      workspaceIds: ["w1"],
    });
    const done = actions.subscribe(REQUEST);
    reader.workspaceIds = ["w2"];
    finish({ id: "f1", workspaceId: "w2" } as Feed);
    expect(await done).toMatchObject({ ok: true, outside: false });
  });

  test("手元にまだ届いていなければ feed は null", async () => {
    const { actions } = harness({ workspaceIds: ["w1"] });
    expect(await actions.subscribe(REQUEST)).toEqual({ ok: true, feed: null, outside: false });
  });

  test("ワークスペースがないと断られたら、そのワークスペースを返して同期する", async () => {
    const error = new ApiError("not_found", "no workspace", 404, "workspace_not_found");
    const { actions, syncs } = harness({ subscribe: () => Promise.reject(error) });
    expect(await actions.subscribe(REQUEST)).toEqual({ ok: false, error, rejectedWorkspace: "w1" });
    expect(syncs()).toBe(1);
  });

  test("デフォルトのワークスペースに足すときは、断られても外すワークスペースはなく、同期しない", async () => {
    const error = new ApiError("not_found", "no workspace", 404, "workspace_not_found");
    const { actions, syncs } = harness({ subscribe: () => Promise.reject(error) });
    const result = await actions.subscribe({ ...REQUEST, workspace: { useDefault: true } });
    expect(result).toEqual({ ok: false, error, rejectedWorkspace: null });
    expect(syncs()).toBe(0);
  });

  test("同期の続きの印が古いと断られたら同期する。ほかの失敗では同期しない", async () => {
    const cursor = new ApiError("cursor_invalid", "cursor", 400, "invalid_cursor");
    const first = harness({ subscribe: () => Promise.reject(cursor) });
    expect(await first.actions.subscribe(REQUEST)).toEqual({
      ok: false,
      error: cursor,
      rejectedWorkspace: null,
    });
    expect(first.syncs()).toBe(1);

    const network = new ApiError("network", "offline");
    const second = harness({ subscribe: () => Promise.reject(network) });
    expect(await second.actions.subscribe(REQUEST)).toMatchObject({ ok: false, error: network });
    expect(second.syncs()).toBe(0);
  });
});
