import { describe, expect, test } from "vitest";
import type { Table } from "../src";
import { setup } from "./helpers";

// 操作を送ったあとと、断られて戻したあとに知らせる表（src/sync/operations/ の sentTables と rejectedTables）が、
// 操作の種類ごとに今までと同じかを確かめる。操作は画面と同じ ReaderCore の窓口から積み、同期で送る

/** 記事が 1 件ある状態で同期を済ませる */
async function withArticle() {
  const context = await setup();
  const feed = context.server.subscribe({ url: "https://example.com/feed.xml" });
  const article = context.server.deliver(feed.id, { title: "a" });
  const tag = context.server.addTag("AI");
  await context.core.sync();
  return { ...context, feed, article, tag };
}

type Context = Awaited<ReturnType<typeof withArticle>>;

const CASES: [string, (context: Context) => Promise<unknown>, Table[], Table[]][] = [
  // [操作, 積む, 受け付けられたときに知らせる表, 断られたときに知らせる表]
  [
    "スター",
    ({ core, article }) => core.setStarred(article.id, true),
    [],
    ["articles", "feeds", "folders"],
  ],
  [
    "ワークスペースの名前",
    async ({ core, server }) => {
      const workspace = server.createWorkspace("Work");
      await core.sync();
      await core.renameWorkspace(workspace.id, "Office");
    },
    [],
    ["feeds", "workspaces"],
  ],
  [
    "あとで読む",
    ({ core }) => core.savePage("https://example.com/page"),
    ["savedPages"],
    ["savedPages"],
  ],
  ["ベル", ({ core, feed }) => core.setFeedBell(feed.id, true), ["bells"], ["bells"]],
  [
    "記事のタグ",
    ({ core, article, tag }) => core.setArticleTag(article.id, tag.id, "on"),
    ["tags"],
    ["tags"],
  ],
  [
    "設定",
    ({ core }) => core.changeSettings("mobile", { put: [{ name: "reader.theme", value: "dark" }] }),
    [],
    ["settings"],
  ],
];

/**
 * 操作を送ってから（GET のほかの最初のリクエスト）、次の取り込み（GET /sync）を始めるまでに知らせた表と、
 * 断られたことを知らせたときの直前の知らせ。rejectStatus を渡せば、送る操作をその状態コードで断る
 */
function watch(context: Context, rejectStatus: number | null) {
  const { core, server } = context;
  let sending = false;
  let pulling = false;
  const afterSend: Table[][] = [];
  const atReject: Table[][] = [];
  core.onChange((tables) => {
    if (sending && !pulling) afterSend.push([...tables].sort());
  });
  core.onReject(() => atReject.push(afterSend.at(-1) ?? []));
  server.onRequest = async (path) => {
    if (sending && path.startsWith("GET /sync")) pulling = true;
    if (sending || path.startsWith("GET ")) return;
    sending = true;
    if (rejectStatus !== null) server.failNext(rejectStatus);
  };
  return { afterSend, atReject };
}

describe("操作のあとに知らせる表", () => {
  test.each(CASES)("%s：受け付けられたら、決まった表を知らせる", async (_name, act, sent) => {
    const context = await withArticle();
    await act(context);
    const { afterSend } = watch(context, null);
    const result = await context.core.sync();
    expect(result.push.rejected).toHaveLength(0);
    expect(await context.core.countPending()).toBe(0);
    // 送ってから取り込みを始めるまでの知らせ（取り込みの知らせは、届いた行で決まり、操作によらない）
    expect(afterSend).toEqual(sent.length > 0 ? [[...sent].sort()] : []);
  });

  test.each(CASES)(
    "%s：断られたら（4xx）、操作を捨てて決まった表を知らせる",
    async (_name, act, _sent, rejected) => {
      const context = await withArticle();
      await act(context);
      const { atReject } = watch(context, 400);
      const result = await context.core.sync();
      expect(result.push.rejected).toHaveLength(1);
      expect(await context.core.countPending()).toBe(0);
      expect(atReject).toEqual([[...rejected].sort()]);
    },
  );
});
