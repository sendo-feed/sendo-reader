import type { Table, UnreadCounts } from "@sendo-reader/core";
import { expect, test } from "vitest";
import { showUnreadBadge } from "../src/lib/app-badge";

/**
 * にせものの窓口とバッジとページ。手元の DB の読み出し（countUnread）は、テストが答えるまで待たせる。
 * バッジに書いた数を calls に覚え、fail のときは書くのに失敗する
 */
function setup() {
  const reads: { answer: (total: number) => void; fail: () => void }[] = [];
  const listeners: ((tables: ReadonlySet<Table>) => void)[] = [];
  const calls: (number | "clear")[] = [];
  const badge = { fail: false };
  const write = (value: number | "clear") => {
    calls.push(value);
    return badge.fail ? Promise.reject(new Error("通知を許可していない")) : Promise.resolve();
  };
  const page = Object.assign(new EventTarget(), {
    visibilityState: "visible" as DocumentVisibilityState,
  });
  const refresh = showUnreadBadge(
    {
      countUnread: () =>
        new Promise<UnreadCounts>((resolve, reject) => {
          reads.push({
            answer: (total) =>
              resolve({ total, feeds: new Map(), folders: new Map(), tags: new Map() }),
            fail: () => reject(new Error("版が合わない")),
          });
        }),
      onChange: (listener) => {
        listeners.push(listener);
        return () => {};
      },
    },
    { setAppBadge: write, clearAppBadge: () => write("clear") },
    page,
  );
  const setVisibility = (visibility: DocumentVisibilityState) => {
    page.visibilityState = visibility;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  const changeArticles = () => {
    for (const listener of listeners) listener(new Set<Table>(["articles"]));
  };
  const read = async (index: number, total: number) => {
    reads[index]?.answer(total);
    await new Promise((resolve) => setTimeout(resolve));
  };
  return { reads, calls, badge, changeArticles, setVisibility, read, refresh };
}

test("読んでいる間にまた変わったら、あとの読み出しの数を出し、先の答えが遅れて届いても書き戻さない", async () => {
  const { calls, changeArticles, read } = setup();
  changeArticles();
  await read(1, 11);
  await read(0, 12);
  expect(calls).toEqual([11]);
});

test("数え直すたびに、前と同じ数でも書く。書けなかったら、次に数え直したときにまた書く", async () => {
  const { calls, badge, changeArticles, read } = setup();
  badge.fail = true;
  await read(0, 12);
  badge.fail = false;
  changeArticles();
  await read(1, 12);
  changeArticles();
  await read(2, 12);
  expect(calls).toEqual([12, 12, 12]);
});

test("数えられなければ書かず、次に記事の表が変わったときに数え直す", async () => {
  const { reads, calls, changeArticles, read } = setup();
  reads[0]?.fail();
  await new Promise((resolve) => setTimeout(resolve));
  expect(calls).toEqual([]);
  changeArticles();
  await read(1, 0);
  expect(calls).toEqual(["clear"]);
});

test("前に出たら、同じ数でも数え直して書く。裏に回っただけでは数え直さない", async () => {
  const { reads, calls, setVisibility, read } = setup();
  await read(0, 12);
  // 裏にある間に、push の app_badge でブラウザーが別の数を書いたかもしれない
  setVisibility("hidden");
  expect(reads).toHaveLength(1);
  setVisibility("visible");
  await read(1, 12);
  expect(calls).toEqual([12, 12]);
});

test("通知を許可したら（refresh）、手元の数が変わっていなくても数え直して書く", async () => {
  const { calls, badge, read, refresh } = setup();
  // iOS では、許可の前は書くのに失敗する
  badge.fail = true;
  await read(0, 4);
  expect(calls).toEqual([4]);
  badge.fail = false;
  refresh();
  await read(1, 4);
  expect(calls).toEqual([4, 4]);
});
