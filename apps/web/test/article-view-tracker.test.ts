import type { ArticleViewStart, ArticleViewValues, LinkOpenInput } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  ACTIVE_WINDOW_MS,
  ArticleViewTracker,
  DEPTH_GROUP_ATTRIBUTE,
  DEPTH_LENGTH_ATTRIBUTE,
  type DepthBlockElement,
  type DepthLengthNode,
  depthBlocks,
  depthLength,
  depthOf,
  FLUSH_INTERVAL_MS,
  IDLE_END_MS,
} from "../src/lib/article/article-view-tracker";

/** 時計とタイマーを手で進める環境と、呼び出しを覚える client */
function harness() {
  let monotonic = 0;
  let wall = Date.parse("2026-12-01T03:00:00Z");
  let attentive = true;
  let onScreen = { articleId: "a", depth: 0 };
  let recordFails = 0;
  let timer: { fn: () => void; ms: number; next: number } | null = null;
  const calls: { method: "record" | "touch"; values: ArticleViewValues }[] = [];
  const links: LinkOpenInput[] = [];
  const begun: string[] = [];
  let memo: ArticleViewStart | null = null;
  let beginGate: Promise<void> | null = null;
  let beginFails = 0;
  const client = {
    async beginArticleView(articleId: string): Promise<ArticleViewStart> {
      begun.push(articleId);
      if (beginGate !== null) await beginGate;
      if (beginFails > 0) {
        beginFails -= 1;
        throw new Error("worker is gone");
      }
      if (memo?.articleId !== articleId) {
        memo = {
          userId: "user",
          articleId,
          eventId: `event-${begun.length}`,
          startedAt: wall,
          activeMs: 0,
          depth: 0,
          updatedAt: wall,
        };
      }
      return { ...memo };
    },
    async touchArticleView(values: ArticleViewValues) {
      calls.push({ method: "touch", values });
    },
    async recordLinkOpen(input: LinkOpenInput) {
      links.push(input);
    },
    async recordArticleView(values: ArticleViewValues) {
      if (recordFails > 0) {
        recordFails -= 1;
        throw new Error("worker is gone");
      }
      calls.push({ method: "record", values });
    },
  };
  const tracker = new ArticleViewTracker(client, {
    monotonic: () => monotonic,
    wall: () => wall,
    attentive: () => attentive,
    currentDepth: (articleId) => (articleId === onScreen.articleId ? onScreen.depth : 0),
    setInterval: (fn, ms) => {
      timer = { fn, ms, next: monotonic + ms };
      return timer;
    },
    clearInterval: (handle) => {
      if (handle === timer) timer = null;
    },
  });
  /** 時間を進め、その間に来るタイマーを流す */
  async function advance(ms: number) {
    const end = monotonic + ms;
    while (timer !== null && timer.next <= end) {
      const step = timer.next - monotonic;
      monotonic += step;
      wall += step;
      const current = timer;
      current.next += current.ms;
      current.fn();
      await tracker.settled();
    }
    wall += end - monotonic;
    monotonic = end;
    await tracker.settled();
  }
  return {
    tracker,
    calls,
    links,
    begun,
    advance,
    setAttentive(value: boolean) {
      attentive = value;
    },
    setOnScreen(depth: number, articleId = "a") {
      onScreen = { articleId, depth };
    },
    failRecord(times: number) {
      recordFails = times;
    },
    forget() {
      memo = null;
    },
    holdBegin() {
      let release = () => {};
      beginGate = new Promise((resolve) => {
        release = () => {
          beginGate = null;
          resolve();
        };
      });
      return release;
    },
    failBegin(times: number) {
      beginFails = times;
    },
    setWall(value: number) {
      wall = value;
    },
    now: () => wall,
  };
}

describe("記事の閲覧を測る（docs/decisions/activity.md）", () => {
  test("操作が続いている間だけを数え、60 秒ごとと終わりに積む", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.tracker.settled();
    expect(h.calls).toEqual([]);

    // 40 秒ごとに操作し、70 秒読んでから閉じる
    await h.advance(40_000);
    h.tracker.operation();
    await h.advance(30_000);
    h.tracker.show(null);
    await h.tracker.settled();

    expect(h.calls.map(({ method, values }) => [method, values.activeMs])).toEqual([
      ["record", 60_000],
      ["record", 70_000],
    ]);
    expect(h.calls.every(({ values }) => values.eventId === "event-1")).toBe(true);
  });

  test("最後の操作から 60 秒を過ぎた分と、見えていない・フォーカスのない間は数えない", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.advance(ACTIVE_WINDOW_MS + 30_000);
    // フォーカスが外れている 20 秒は数えない。戻ったら、それが操作になる
    h.setAttentive(false);
    h.tracker.attentionChanged();
    await h.advance(20_000);
    h.setAttentive(true);
    h.tracker.attentionChanged();
    await h.advance(10_000);
    h.tracker.hide();
    await h.tracker.settled();
    expect(h.calls.at(-1)?.values.activeMs).toBe(ACTIVE_WINDOW_MS + 10_000);
  });

  test("値が増えない 60 秒ごとは、積まずに覚えの更新した時刻だけを書く", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.advance(FLUSH_INTERVAL_MS);
    await h.advance(FLUSH_INTERVAL_MS);
    expect(h.calls.map(({ method }) => method)).toEqual(["record", "touch"]);
    expect(h.calls[1]?.values.touchedAt).toBe(h.now());
  });

  test("操作のない 10 分で終え、更新した時刻は最後の操作の時刻にし、次の操作で新しく始める", async () => {
    const h = harness();
    h.tracker.show("a");
    const lastOperation = h.now() + 5_000;
    await h.advance(5_000);
    h.tracker.operation();
    await h.advance(IDLE_END_MS + FLUSH_INTERVAL_MS);
    const ended = h.calls.at(-1);
    expect(ended?.values.touchedAt).toBe(lastOperation);
    expect(h.begun).toEqual(["a"]);

    h.forget();
    h.tracker.operation();
    await h.tracker.settled();
    expect(h.begun).toEqual(["a", "a"]);
  });

  test("覚えの値に、この画面で数えた分を足して積み、どこまで読んだかは大きいほうを残す", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.advance(10_000);
    h.tracker.depth("a", 60);
    h.tracker.depth("a", 30);
    h.tracker.hide();
    await h.tracker.settled();
    // 同じ記事を開き直すと、覚えの続き（覚えの値は client が返す）
    h.tracker.show("a");
    await h.advance(5_000);
    h.tracker.hide();
    await h.tracker.settled();
    expect(h.calls.map(({ values }) => [values.eventId, values.depth])).toEqual([
      ["event-1", 60],
      ["event-1", 0],
    ]);
  });

  test("ログアウトなどで捨てた閲覧は積まない", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.advance(30_000);
    h.tracker.discard();
    h.tracker.hide();
    await h.advance(FLUSH_INTERVAL_MS);
    expect(h.calls).toEqual([]);
  });

  test("どこまで読んだかは、画面に入ったかたまりまでの文字数の割合", () => {
    expect(depthOf([100, 100, 200], -1)).toBe(0);
    expect(depthOf([100, 100, 200], 0)).toBe(25);
    expect(depthOf([100, 100, 200], 1)).toBe(50);
    expect(depthOf([100, 100, 200], 2)).toBe(100);
    expect(depthOf([0, 0, 0], 1)).toBe(0);
    expect(depthOf([0, 0, 0], 2)).toBe(100);
    expect(depthOf([], 0)).toBe(0);
  });

  test("かたまりは、根と入れ物の div の中に降りて選ぶ（入れ子も同じ。入れ物でない要素には降りない）", () => {
    interface Fake extends DepthBlockElement {
      name: string;
      children: Fake[];
    }
    const el = (name: string, children: Fake[] = [], group = false): Fake => ({
      name,
      children,
      hasAttribute: (attribute) => group && attribute === DEPTH_GROUP_ATTRIBUTE,
    });
    const names = (root: Fake) => depthBlocks(root).map((block) => block.name);
    // ページから抜いた全文のように、本文全体が 1 つの div に包まれている
    const wrapped = el("body", [
      el("div", [el("h2"), el("p1"), el("div", [el("span"), el("p2")], true), el("p3")], true),
    ]);
    expect(names(wrapped)).toEqual(["h2", "p1", "span", "p2", "p3"]);
    // 入れ物でない要素（引用、表の横スクロールの入れ物など）の中には降りない
    const blockquote = el("blockquote", [el("p")]);
    const table = el("table-scroll", [el("table")]);
    expect(names(el("body", [blockquote, table]))).toEqual(["blockquote", "table-scroll"]);
    // 空の入れ物は、かたまりにならない。入れ物だけの本文は、かたまりがない
    expect(names(el("body", [el("p1"), el("div", [], true), el("p2")]))).toEqual(["p1", "p2"]);
    expect(names(el("body", [el("div", [el("div", [], true)], true)]))).toEqual([]);
    expect(names(el("body"))).toEqual([]);
  });

  test("かたまりの文字数は文字の数。印（data-depth-length）の付いた要素は、その値で数える", () => {
    type Fake = DepthLengthNode & { childNodes: Fake[] };
    const text = (value: string): Fake => ({ nodeType: 3, textContent: value, childNodes: [] });
    const comment = (value: string): Fake => ({ nodeType: 8, textContent: value, childNodes: [] });
    const el = (children: Fake[], marked?: string): Fake => {
      const node: Fake = {
        nodeType: 1,
        childNodes: children,
        get textContent() {
          return children
            .filter((child) => child.nodeType !== 8)
            .map((child) => child.textContent ?? "")
            .join("");
        },
        getAttribute: (name) => (name === DEPTH_LENGTH_ATTRIBUTE ? (marked ?? null) : null),
        querySelector: () => (has(children) ? {} : null),
      };
      return node;
    };
    const has = (nodes: Fake[]): boolean =>
      nodes.some(
        (node) => node.getAttribute?.(DEPTH_LENGTH_ATTRIBUTE) != null || has(node.childNodes),
      );
    // 印がなければ、文字の数
    expect(depthLength(el([text("あいう"), el([text("えお")])]))).toBe(5);
    // 段落を分けた YouTube の動画：前の文（3）＋ 動画（元のリンクの文字 20）＋ あとの文（2）
    const video = el([text("Open on YouTube"), comment("svelte")], "20");
    expect(depthLength(el([el([text("前の文")]), video, el([text("後ろ")])]))).toBe(25);
    // かたまりそのものが動画
    expect(depthLength(video)).toBe(20);
    expect(depthLength(el([text("x")], "0"))).toBe(0);
    // 数でない印は、文字の数で数える
    expect(depthLength(el([text("Open")], "abc"))).toBe(4);
  });

  test("操作のない 10 分で終えたあと、同じ記事を出し続けているだけでは始め直さない", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.advance(IDLE_END_MS + FLUSH_INTERVAL_MS);
    h.tracker.show("a");
    await h.tracker.settled();
    expect(h.begun).toEqual(["a"]);
  });

  test("始めるときは、いま画面に入っているかたまりで測り直し、閲覧がない間や前の閲覧の値は使わない", async () => {
    const h = harness();
    // 照合の間（閲覧がない）に測った値は捨て、始めたときに画面に入っている分で測る
    h.tracker.depth("a", 90);
    h.setOnScreen(100);
    h.tracker.show("a");
    await h.advance(5_000);
    h.tracker.hide();
    await h.tracker.settled();
    expect(h.calls.at(-1)?.values.depth).toBe(100);

    // 下まで読んで先頭に戻り、操作のない 10 分で終えたあとの閲覧は、先頭の分から測る
    const g = harness();
    g.tracker.show("a");
    g.tracker.depth("a", 100);
    g.tracker.depth("a", 10);
    g.setOnScreen(10);
    await g.advance(IDLE_END_MS + FLUSH_INTERVAL_MS);
    g.forget();
    g.tracker.operation();
    await g.advance(5_000);
    g.tracker.hide();
    await g.tracker.settled();
    const depths = g.calls.map(({ values }) => [values.eventId, values.depth]);
    expect(depths.at(-1)).toEqual(["event-2", 10]);
    expect(depths.slice(0, -1).every(([id, depth]) => id === "event-1" && depth === 100)).toBe(
      true,
    );
  });

  test("begin の答えを待つ間に閲覧が終わっても積み、begin が失敗したら次の 60 秒でやり直す", async () => {
    const h = harness();
    const release = h.holdBegin();
    h.tracker.show("a");
    h.tracker.depth("a", 40);
    // begin の答えが来る前に閲覧が終わる
    h.tracker.hide();
    release();
    await h.tracker.settled();
    expect(h.calls.map(({ method, values }) => [method, values.eventId, values.depth])).toEqual([
      ["record", "event-1", 40],
    ]);

    const g = harness();
    g.failBegin(1);
    g.tracker.show("b");
    await g.tracker.settled();
    await g.advance(FLUSH_INTERVAL_MS);
    // 1 回目の begin は失敗し、60 秒目でやり直して積む
    expect(g.begun).toEqual(["b", "b"]);
    await g.advance(FLUSH_INTERVAL_MS);
    expect(g.calls.length).toBeGreaterThan(0);

    // begin が失敗したまま 60 秒になる前に閉じても、終わりの前にやり直して積む
    const f = harness();
    f.failBegin(1);
    f.tracker.show("c");
    await f.advance(10_000);
    f.tracker.hide();
    await f.tracker.settled();
    expect(f.begun).toEqual(["c", "c"]);
    expect(f.calls.map(({ method, values }) => [method, values.activeMs])).toEqual([
      ["record", 10_000],
    ]);
  });

  test("スリープで単調な時計が止まっても、壁の時計で 10 分を過ぎたら閲覧を終える", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.advance(5_000);
    const lastOperation = h.now();
    h.tracker.operation();
    // 単調な時計は 1 分しか進まず、壁の時計は一晩進んだ
    h.setWall(h.now() + 8 * 60 * 60 * 1000);
    await h.advance(FLUSH_INTERVAL_MS);
    expect(h.calls.at(-1)?.values.touchedAt).toBe(lastOperation);
    h.tracker.show("b");
    await h.tracker.settled();
    expect(h.begun).toEqual(["a", "b"]);
  });

  test("begin の答えを待つ間に閉じ、そのあと begin が失敗しても、終わりの書き込みでやり直して積む", async () => {
    const h = harness();
    const release = h.holdBegin();
    h.failBegin(1);
    h.tracker.show("a");
    // begin が動き出してから閉じる
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.tracker.depth("a", 30);
    h.tracker.hide();
    release();
    await h.tracker.settled();
    expect(h.begun).toEqual(["a", "a"]);
    expect(h.calls.map(({ method, values }) => [method, values.depth])).toEqual([["record", 30]]);
  });

  test("終わりの書き込みで begin をやり直している間にログアウトしたら、積まない", async () => {
    const h = harness();
    h.failBegin(1);
    h.tracker.show("a");
    await h.tracker.settled();
    // 最初の begin は失敗した。終わりの書き込みでやり直す begin の答えを止める
    const release = h.holdBegin();
    h.tracker.hide();
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.tracker.discard();
    release();
    await h.tracker.settled();
    expect(h.begun).toEqual(["a", "a"]);
    expect(h.calls).toEqual([]);
  });

  test("スリープから戻った操作が 60 秒ごとの確かめより先に来ても、10 分を過ぎた閲覧は終えて新しく始める", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.advance(5_000);
    const lastOperation = h.now();
    h.tracker.operation();
    await h.tracker.settled();
    h.setWall(h.now() + 8 * 60 * 60 * 1000);
    h.forget();
    h.tracker.operation();
    await h.tracker.settled();
    expect(h.calls.at(-1)?.values).toMatchObject({ eventId: "event-1", touchedAt: lastOperation });
    expect(h.begun).toEqual(["a", "a"]);
  });

  test("リンクのときの begin のやり直しも失敗したら、閲覧なしとして積む", async () => {
    const h = harness();
    h.failBegin(2);
    h.tracker.show("a");
    await h.tracker.settled();
    h.tracker.linkOpened("a", "body", "https://example.com/x");
    await h.tracker.settled();
    expect(h.links).toEqual([expect.objectContaining({ viewEventId: null, userId: null })]);
  });

  test("リンクのときの begin のやり直しを待つ間にログアウトしたら、積まない", async () => {
    const h = harness();
    h.failBegin(1);
    h.tracker.show("a");
    await h.tracker.settled();
    const release = h.holdBegin();
    h.tracker.linkOpened("a", "body", "https://example.com/x");
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.tracker.discard();
    release();
    await h.tracker.settled();
    expect(h.begun).toEqual(["a", "a"]);
    expect(h.links).toEqual([]);
  });

  test("閲覧の begin が失敗したままリンクを開いたら、begin をやり直して閲覧のイベント ID を渡す", async () => {
    const h = harness();
    h.failBegin(1);
    h.tracker.show("a");
    await h.tracker.settled();
    h.tracker.linkOpened("a", "body", "https://example.com/x");
    await h.tracker.settled();
    expect(h.begun).toEqual(["a", "a"]);
    expect(h.links).toEqual([expect.objectContaining({ viewEventId: "event-2", userId: "user" })]);
  });

  test("列で待っている頼みは、その間にログアウトしたら、次のユーザーで始めず積まない", async () => {
    const h = harness();
    const release = h.holdBegin();
    h.tracker.show("a");
    // a の begin が動き出してから閉じる
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.tracker.hide();
    // b の begin は、a の begin と終わりの書き込みのあとに並ぶ
    h.tracker.show("b");
    h.tracker.discard();
    release();
    await h.tracker.settled();
    expect(h.begun).toEqual(["a"]);
    expect(h.calls).toEqual([]);
  });

  test("別の記事に替えた直後は、前の記事のかたまりで測った値を新しい閲覧に使わない", async () => {
    const h = harness();
    h.setOnScreen(100, "a");
    h.tracker.show("a");
    await h.advance(5_000);
    // 前の記事の見張りが片付く前に、次の記事の閲覧が始まり、前の記事の知らせも届く
    h.tracker.show("b");
    h.tracker.depth("a", 100);
    await h.advance(5_000);
    h.tracker.hide();
    await h.tracker.settled();
    expect(h.calls.map(({ values }) => [values.articleId, values.depth])).toEqual([
      ["a", 100],
      ["b", 0],
    ]);
  });

  test("積むのに失敗した値は、増えていなくても次の 60 秒でもう一度積む", async () => {
    const h = harness();
    h.tracker.show("a");
    h.failRecord(1);
    await h.advance(FLUSH_INTERVAL_MS);
    expect(h.calls).toEqual([]);
    // 操作はなく、値は増えない
    await h.advance(FLUSH_INTERVAL_MS);
    expect(h.calls.map(({ method, values }) => [method, values.activeMs])).toEqual([
      ["record", ACTIVE_WINDOW_MS],
    ]);
  });

  test("閲覧の中で開いたリンクは閲覧のイベント ID とユーザーを渡し、閲覧がなければ渡さない", async () => {
    const h = harness();
    const release = h.holdBegin();
    h.tracker.show("a");
    // begin の答えを待つ間に開いても、答えを使う
    h.tracker.linkOpened("a", "body", "https://example.com/x");
    release();
    await h.tracker.settled();
    // 別の記事（一覧の先読みなど）と、閲覧を終えたあとは閲覧なし
    h.tracker.linkOpened("b", "original", "https://example.com/b");
    h.tracker.hide();
    h.tracker.linkOpened("a", "original", "https://example.com/a");
    await h.tracker.settled();
    expect(h.links).toEqual([
      {
        articleId: "a",
        kind: "body",
        url: "https://example.com/x",
        viewEventId: "event-1",
        userId: "user",
      },
      {
        articleId: "b",
        kind: "original",
        url: "https://example.com/b",
        viewEventId: null,
        userId: null,
      },
      {
        articleId: "a",
        kind: "original",
        url: "https://example.com/a",
        viewEventId: null,
        userId: null,
      },
    ]);
  });

  test("ログアウトの前に頼んだリンクの記録は、列で待っている間にログアウトしたら積まない", async () => {
    const h = harness();
    const release = h.holdBegin();
    h.tracker.show("a");
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.tracker.linkOpened("a", "body", "https://example.com/x");
    h.tracker.discard();
    release();
    await h.tracker.settled();
    expect(h.links).toEqual([]);
  });

  test("ログアウトなどで捨てたあとは、操作があっても前の記事で始めない", async () => {
    const h = harness();
    h.tracker.show("a");
    await h.tracker.settled();
    h.tracker.discard();
    h.tracker.operation();
    await h.tracker.settled();
    expect(h.begun).toEqual(["a"]);
  });
});
