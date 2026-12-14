// 部品のソースを文字のまま読む（?raw）の型は vite が持つ
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import articleListSource from "../src/components/ArticleList.svelte?raw";
import {
  ARTICLE_SWIPE,
  ArticleSwipeMotion,
  articleDragX,
  articleSwipeArmed,
  articleSwipeProgress,
  END_SWIPE,
  EndPull,
  type EndScroll,
  endPullOffset,
  leavesToSystemBack,
  PULL_REFRESH,
  PullToRefresh,
  pullProgress,
  pullReady,
  ROW_SWIPE,
  RowSwipe,
  reachedEndSpace,
  SYSTEM_BACK_EDGE,
  singleTouch,
  type TouchInput,
  type TouchPoint,
} from "../src/lib/gestures";

/**
 * 指の動きのしきい値と判定（lib/gestures.ts）。部品と同じく、触れる → 動かす → 離す の順に、
 * タッチの出来事の形をしたオブジェクトを渡して確かめる
 */

function point(x: number, y: number, identifier = 0): TouchPoint {
  return { clientX: x, clientY: y, identifier };
}

/** 指を置いている（touchstart、touchmove）。points は触れている指のすべて */
function touching(points: TouchPoint[], timeStamp = 0): TouchInput {
  return { touches: points, changedTouches: points, timeStamp };
}

/** 指を離した（touchend）。触れている指はもうない */
function lifted(released: TouchPoint, timeStamp = 0): TouchInput {
  return { touches: [], changedTouches: [released], timeStamp };
}

const at = (x: number, y: number, timeStamp = 0) => touching([point(x, y)], timeStamp);

describe("singleTouch", () => {
  it("指が 1 本なら、その指", () => {
    expect(singleTouch(at(5, 6))).toEqual(point(5, 6));
  });

  it("2 本以上か、ないときは null", () => {
    expect(singleTouch(touching([point(0, 0), point(10, 10, 1)]))).toBeNull();
    expect(singleTouch(touching([]))).toBeNull();
  });
});

describe("RowSwipe（一覧の行のスワイプ）", () => {
  function swipe(dx: number, dy = 0) {
    const motion = new RowSwipe();
    expect(motion.start(at(100, 100))).toBe(true);
    const move = motion.move(at(100 + dx, 100 + dy));
    return { motion, move };
  }

  it(`${ROW_SWIPE}px 横に動かして離したら操作し、1px 手前では操作しない`, () => {
    expect(ROW_SWIPE).toBe(72);
    const reached = swipe(72);
    expect(reached.move).toEqual({ kind: "drag", dx: 72, began: true, armed: true });
    expect(reached.motion.end()).toBe(72);

    const short = swipe(-71);
    expect(short.move).toEqual({ kind: "drag", dx: -71, began: true, armed: false });
    expect(short.motion.end()).toBeNull();

    expect(swipe(-72).motion.end()).toBe(-72);
  });

  it("どちらの向きにも 10px より短いうちは、まだ向きを決めない", () => {
    expect(swipe(9, 9).move).toEqual({ kind: "wait" });
    expect(swipe(-9, -9).move).toEqual({ kind: "wait" });
    expect(swipe(10, 0).move).toMatchObject({ kind: "drag", dx: 10 });
    expect(swipe(0, 10).move).toEqual({ kind: "vertical" });
  });

  it("縦と横が同じ長さなら、縦の動き（一覧を動かす）", () => {
    expect(swipe(20, 20).move).toEqual({ kind: "vertical" });
    expect(swipe(-20, 20).move).toEqual({ kind: "vertical" });
    expect(swipe(21, 20).move).toMatchObject({ kind: "drag", dx: 21 });
  });

  it("横と決めたあとは、縦に動かしても横のまま。行は 72px の 1.6 倍より先へは動かない", () => {
    const { motion } = swipe(20);
    expect(motion.move(at(100 + 500, 300))).toEqual({
      kind: "drag",
      dx: ROW_SWIPE * 1.6,
      began: false,
      armed: true,
    });
    expect(motion.move(at(100 - 500, 300))).toMatchObject({ dx: -ROW_SWIPE * 1.6 });
  });

  it("操作するところまで動かしてから戻したら、操作しない", () => {
    const { motion } = swipe(80);
    expect(motion.move(at(100 + 71, 100))).toMatchObject({ armed: false });
    expect(motion.end()).toBeNull();
  });

  it("縦の動きのあとに離しても、操作しない", () => {
    const { motion, move } = swipe(80, 90);
    expect(move).toEqual({ kind: "vertical" });
    // 部品は、縦と分かったら追うのをやめる
    motion.reset();
    expect(motion.move(at(100 + 200, 100))).toBeNull();
    expect(motion.end()).toBeNull();
  });

  it("2 本の指で触れたら追わない", () => {
    const motion = new RowSwipe();
    expect(motion.start(touching([point(0, 0), point(50, 0, 1)]))).toBe(false);
    expect(motion.move(at(100, 0))).toBeNull();
    expect(motion.end()).toBeNull();
  });

  it("触れ直したら、前の指で動かした分を持ち越さない", () => {
    const motion = new RowSwipe();
    motion.start(at(0, 0));
    motion.move(at(90, 0));
    motion.reset();
    motion.start(at(0, 0));
    expect(motion.end()).toBeNull();
  });
});

describe("PullToRefresh（一覧の先頭で引いて更新）", () => {
  function pull(dy: number, dx = 0, top = true) {
    const motion = new PullToRefresh();
    motion.start(at(100, 100), () => true);
    const moved = motion.move(at(100 + dx, 100 + dy), () => top);
    return { motion, moved };
  }

  it(`引いた長さ ${PULL_REFRESH}px で離したら更新し、1px 手前では更新しない`, () => {
    expect(PULL_REFRESH).toBe(72);
    expect(pullReady(72)).toBe(true);
    expect(pullReady(71)).toBe(false);
    expect(pullProgress(36)).toBe(0.5);
    expect(pullProgress(200)).toBe(1);

    // 引いた長さは、指を動かした長さの 0.6 倍
    const reached = pull(120);
    expect(reached.moved).toBe(72);
    expect(reached.motion.end()).toBe(true);

    const short = pull(71 / 0.6);
    expect(short.moved).toBeCloseTo(71);
    expect(short.motion.end()).toBe(false);
  });

  it("どちらの向きにも 8px より短いうちは、まだ向きを決めない", () => {
    expect(pull(7, 7).moved).toBeNull();
    expect(pull(8).moved).toBeCloseTo(4.8);
  });

  it("縦と横が同じ長さなら、引く動きではない（行のスワイプ）", () => {
    const { motion, moved } = pull(200, 200);
    expect(moved).toBeNull();
    // 向きを決めたあとは、下へ動かしても引かない
    expect(motion.move(at(100, 400), () => true)).toBeNull();
    expect(motion.end()).toBe(false);
  });

  it("上へ動かした、途中で一覧が動いた、なら引く動きではない", () => {
    expect(pull(-200).moved).toBeNull();
    expect(pull(200, 0, false).moved).toBeNull();
  });

  it("引ける長さは 260px まで。上へ戻すと 0 まで", () => {
    const { motion } = pull(20);
    expect(motion.move(at(100, 100 + 1000), () => true)).toBe(260);
    expect(motion.move(at(100, 0), () => true)).toBe(0);
    expect(motion.end()).toBe(false);
  });

  it("先頭にないか更新の最中なら、触れても追わない。指が 2 本なら位置を読まない", () => {
    const motion = new PullToRefresh();
    motion.start(at(100, 100), () => false);
    expect(motion.move(at(100, 300), () => true)).toBeNull();

    let asked = false;
    motion.start(touching([point(0, 0), point(10, 0, 1)]), () => {
      asked = true;
      return true;
    });
    expect(asked).toBe(false);
    expect(motion.move(at(0, 300), () => true)).toBeNull();
  });

  it("取り消したら、更新しない", () => {
    const { motion } = pull(200);
    motion.cancel();
    expect(motion.end()).toBe(false);
  });
});

describe("EndPull（一覧の末尾で、読み切ったあとに上へ引く）", () => {
  /** 末尾に着いている一覧 */
  const atEnd: () => EndScroll = () => ({ limit: 1000, remaining: 0 });

  function endPull(distance: number, canContinue = true) {
    const motion = new EndPull();
    motion.start(point(100, 500), 0, canContinue);
    // 上へ動かす動きと決める（10px）
    expect(motion.move(touching([point(100, 490)]), atEnd)).toEqual({
      kind: "pull",
      distance: 10,
    });
    const move = motion.move(touching([point(100, 490 - (distance - 10))]), atEnd);
    return { motion, move };
  }

  it(`${END_SWIPE}px 上へ引いて離したら新しい記事を出し、1px 手前では出さない`, () => {
    expect(END_SWIPE).toBe(64);
    const reached = endPull(64);
    expect(reached.move).toEqual({ kind: "pull", distance: 64 });
    expect(reached.motion.end()).toBe(true);
    expect(endPull(63).motion.end()).toBe(false);
  });

  it("触れたときに読み切っていなければ、引いても新しい記事を出さない", () => {
    expect(endPull(200, false).motion.end()).toBe(false);
  });

  it("どちらの向きにも 10px より短いうちは、まだ向きを決めない", () => {
    const motion = new EndPull();
    motion.start(point(100, 500), 0, true);
    expect(motion.move(touching([point(109, 491)]), atEnd)).toEqual({ kind: "wait" });
  });

  it("縦と横が同じ長さか、下へ動かしたら、引く動きではない", () => {
    const sideways = new EndPull();
    sideways.start(point(100, 500), 0, true);
    expect(sideways.move(touching([point(120, 480)]), atEnd)).toEqual({ kind: "release" });

    const downward = new EndPull();
    downward.start(point(100, 500), 0, true);
    expect(downward.move(touching([point(100, 520)]), atEnd)).toEqual({ kind: "release" });
  });

  it("指が替わったか 2 本になったら、やめる", () => {
    const motion = new EndPull();
    motion.start(point(100, 500, 1), 0, true);
    expect(motion.move(touching([point(100, 400, 2)]), atEnd)).toEqual({ kind: "release" });
    expect(motion.move(touching([point(100, 400, 1), point(0, 0, 2)]), atEnd)).toEqual({
      kind: "release",
    });
  });

  it("末尾に着くまでは引かず、引いたあとに末尾から離れたらやめる", () => {
    const motion = new EndPull();
    // 末尾まで 30px 残っている
    motion.start(point(100, 500), 30, true);
    let scroll: EndScroll = { limit: 1000, remaining: 20 };
    expect(motion.move(touching([point(100, 490)]), () => scroll)).toEqual({ kind: "wait" });
    // 末尾に着いた動きは、通常のスクロールで使った 20px を引いた分だけ引く
    scroll = { limit: 1000, remaining: 0 };
    expect(motion.move(touching([point(100, 460)]), () => scroll)).toEqual({
      kind: "pull",
      distance: 10,
    });
    // 残りが 1px までは末尾とみなす
    scroll = { limit: 1000, remaining: 1 };
    expect(motion.move(touching([point(100, 450)]), () => scroll)).toEqual({
      kind: "pull",
      distance: 20,
    });
    scroll = { limit: 1000, remaining: 2 };
    expect(motion.move(touching([point(100, 440)]), () => scroll)).toEqual({ kind: "release" });
  });

  it("動かせない一覧（limit が 0）では、引かない", () => {
    const motion = new EndPull();
    motion.start(point(100, 500), 0, true);
    expect(motion.move(touching([point(100, 400)]), () => ({ limit: 0, remaining: 0 }))).toEqual({
      kind: "wait",
    });
  });

  it("やめたあとは追わない", () => {
    const { motion } = endPull(100);
    motion.reset();
    expect(motion.active).toBe(false);
    expect(motion.move(touching([point(100, 0)]), atEnd)).toEqual({ kind: "wait" });
    expect(motion.end()).toBe(false);
  });

  it("末尾の空きまで読み進めていれば、読み切ったとみなす（2px のぶれまで）", () => {
    expect(reachedEndSpace(74, 72)).toBe(true);
    expect(reachedEndSpace(75, 72)).toBe(false);
    expect(reachedEndSpace(2, 0)).toBe(true);
    expect(reachedEndSpace(3, 0)).toBe(false);
  });

  it("完了欄は、引くほど重くなり、24px より上へは動かない", () => {
    expect(endPullOffset(0)).toBe(-0);
    expect(endPullOffset(64)).toBe(-12);
    expect(endPullOffset(100_000)).toBeGreaterThan(-24);
  });
});

describe("ArticleSwipeMotion（記事のスワイプ）", () => {
  const canSwipe = () => true;
  const notSelecting = () => false;

  /** 触れて（時刻 0）、dx 動かして（時刻 moveAt）、そこで離す（時刻 endAt） */
  function swipe(
    dx: number,
    { dy = 0, moveAt = 1000, endAt }: { dy?: number; moveAt?: number; endAt?: number } = {},
  ) {
    const motion = new ArticleSwipeMotion(point(200, 300), 0);
    const move = motion.move(at(200 + dx, 300 + dy, moveAt), canSwipe);
    const end = motion.end(lifted(point(200 + dx, 300 + dy), endAt ?? moveAt), notSelecting);
    return { motion, move, end };
  }

  it(`${ARTICLE_SWIPE}px 横に動かして離したら操作し、1px 手前では操作しない`, () => {
    expect(ARTICLE_SWIPE).toBe(80);
    // ゆっくり（1 秒かけて）動かす。はじいたことにはならない
    expect(swipe(80).end).toEqual({ dx: 80, reached: true });
    expect(swipe(-80).end).toEqual({ dx: -80, reached: true });
    expect(swipe(79).end).toEqual({ dx: 79, reached: false });
  });

  it("はじく速さ 0.5px/ミリ秒ちょうどで 30px 以上なら操作し、少しでも遅いか短いと操作しない", () => {
    // 30px を 60 ミリ秒 → 0.5px/ミリ秒
    expect(swipe(30, { moveAt: 60 }).end).toEqual({ dx: 30, reached: true });
    expect(swipe(-30, { moveAt: 60 }).end).toEqual({ dx: -30, reached: true });
    // 30px を 61 ミリ秒 → 0.5 より遅い
    expect(swipe(30, { moveAt: 61 }).end).toEqual({ dx: 30, reached: false });
    // 29px を 58 ミリ秒 → 速さは 0.5 でも、短い
    expect(swipe(29, { moveAt: 58 }).end).toEqual({ dx: 29, reached: false });
  });

  it("指を止めてから 100 ミリ秒を超えて離したら、はじいたことにはしない", () => {
    expect(swipe(30, { moveAt: 60, endAt: 160 }).end).toEqual({ dx: 30, reached: true });
    expect(swipe(30, { moveAt: 60, endAt: 161 }).end).toEqual({ dx: 30, reached: false });
  });

  it("動かした向きと逆の速さでは、はじいたことにはしない", () => {
    const motion = new ArticleSwipeMotion(point(200, 300), 0);
    motion.move(at(300, 300, 1000), canSwipe);
    // 右へ 100px 動かしてから、すばやく左へ 60px 戻す
    motion.move(at(240, 300, 1010), canSwipe);
    expect(motion.end(lifted(point(240, 300), 1010), notSelecting)).toEqual({
      dx: 40,
      reached: false,
    });
  });

  it("どちらの向きにも 10px より短いうちは、まだ向きを決めない", () => {
    const motion = new ArticleSwipeMotion(point(200, 300), 0);
    expect(motion.move(at(209, 309), canSwipe)).toBeNull();
    expect(motion.dragging).toBe(false);
    expect(motion.move(at(210, 300), canSwipe)).toEqual({ dx: 10, began: true });
    expect(motion.dragging).toBe(true);
    expect(motion.move(at(220, 300), canSwipe)).toEqual({ dx: 20, began: false });
  });

  it("横が縦の 2 倍ちょうどなら、縦の動き（読み進める）", () => {
    expect(swipe(40, { dy: 20 }).move).toBeNull();
    expect(swipe(40, { dy: 20 }).end).toBeNull();
    expect(swipe(41, { dy: 20 }).move).toEqual({ dx: 41, began: true });
  });

  it("縦と横が同じ長さなら、縦の動き", () => {
    const { motion, move, end } = swipe(100, { dy: 100 });
    expect(move).toBeNull();
    expect(end).toBeNull();
    expect(motion.dragging).toBe(false);
  });

  it("縦と決めたあとは、横に動かしてもスワイプにしない", () => {
    const motion = new ArticleSwipeMotion(point(200, 300), 0);
    expect(motion.move(at(200, 340), canSwipe)).toBeNull();
    expect(motion.move(at(400, 340), canSwipe)).toBeNull();
    expect(motion.end(lifted(point(400, 340)), notSelecting)).toBeNull();
  });

  it("文字を選んでいるか、その向きに操作がなければ、スワイプにしない。canSwipe は横のときだけ聞く", () => {
    const asked: number[] = [];
    const refuse = (dx: number) => {
      asked.push(dx);
      return false;
    };
    const vertical = new ArticleSwipeMotion(point(200, 300), 0);
    expect(vertical.move(at(200, 340), refuse)).toBeNull();
    expect(asked).toEqual([]);

    const sideways = new ArticleSwipeMotion(point(200, 300), 0);
    expect(sideways.move(at(260, 300), refuse)).toBeNull();
    expect(asked).toEqual([60]);
    expect(sideways.move(at(300, 300), () => true)).toBeNull();
  });

  it("動かす途中を受け取らないまま離したら、離したところで向きと文字の選択を確かめる", () => {
    const quick = new ArticleSwipeMotion(point(200, 300), 0);
    expect(quick.end(lifted(point(300, 300), 50), notSelecting)).toEqual({
      dx: 100,
      reached: true,
    });

    const selecting = new ArticleSwipeMotion(point(200, 300), 0);
    expect(selecting.end(lifted(point(300, 300), 50), () => true)).toBeNull();

    const vertical = new ArticleSwipeMotion(point(200, 300), 0);
    expect(vertical.end(lifted(point(300, 350), 50), notSelecting)).toBeNull();
  });

  it("横と決めたあとは、離すときに文字の選択を聞かない", () => {
    const motion = new ArticleSwipeMotion(point(200, 300), 0);
    motion.move(at(300, 300, 1000), canSwipe);
    expect(motion.end(lifted(point(300, 300), 1000), () => true)).toEqual({
      dx: 100,
      reached: true,
    });
  });

  it("記事をずらした量が 80px ちょうどで操作するところ。手前では手前", () => {
    expect(articleSwipeArmed(80)).toBe(true);
    expect(articleSwipeArmed(-80)).toBe(true);
    expect(articleSwipeArmed(79)).toBe(false);
    expect(articleSwipeProgress(40)).toBe(0.5);
    expect(articleSwipeProgress(-200)).toBe(1);
  });

  it("記事をずらす量：割り当てのない向きは 1 割、開いたまま行う操作は 112px まで", () => {
    expect(articleDragX(100, false, false)).toBe(10);
    expect(articleDragX(200, true, true)).toBe(112);
    expect(articleDragX(-200, true, true)).toBe(-112);
    expect(articleDragX(-200, true, false)).toBe(-200);
  });
});

describe("leavesToSystemBack（ホーム画面のアプリの左端の帯）", () => {
  it("ホーム画面のアプリでは、左端の帯の中から始めた指を OS に任せる", () => {
    expect(SYSTEM_BACK_EDGE).toBe(24);
    expect(leavesToSystemBack(0, true)).toBe(true);
    expect(leavesToSystemBack(SYSTEM_BACK_EDGE - 1, true)).toBe(true);
  });

  it("帯の幅ちょうどと、その外は、記事のスワイプとして受ける", () => {
    expect(leavesToSystemBack(SYSTEM_BACK_EDGE, true)).toBe(false);
    expect(leavesToSystemBack(200, true)).toBe(false);
  });

  it("ホーム画面のアプリでなければ、左端からでも記事のスワイプとして受ける", () => {
    expect(leavesToSystemBack(0, false)).toBe(false);
  });
});

/**
 * 検査：指の動きのしきい値と判定は lib/gestures.ts にだけ書く。apps/web/src の、gestures.ts のほかのファイル
 * （部品も lib/ のコントローラーも）を見る。
 * - タッチの出来事の指（touches、changedTouches、targetTouches）を読まない。追う役に出来事ごと渡す
 * - しきい値らしい名前に、数を入れない。名前の大文字と小文字は問わない（SWIPE_THRESHOLD も swipeDistance も）。
 *   const ／ let ／ var のほか、入れ直しとクラスの欄（swipeDistance = 72）も見る
 */
const GESTURES = "../src/lib/gestures.ts";
const SOURCES = import.meta.glob<string>("../src/**/*.{svelte,ts}", {
  query: "?raw",
  import: "default",
  eager: true,
});

const TOUCH_READ = /\.\s*(?:touches|changedTouches|targetTouches)\b/;
/**
 * 名前（型の注釈があってもよい）に、数をそのまま入れる。== と => と <= などの比べる式は当たらない。0 だけを
 * 入れるのは、数え始めと戻すことで、しきい値ではないので当たらない（読んだ長さの reached = 0 など）
 */
const NUMERIC_ASSIGNMENT =
  /(?<![\w$=!<>])(?:(?:const|let|var|readonly|static|private|protected|public)\s+)*#?([A-Za-z_$][\w$]*)\s*(?::\s*number\s*)?=(?![=>])\s*[-+]?(?!0(?![.\d]))\.?\d/g;
const GESTURE_NAME =
  /swipe|pull|flick|edge|drag|slop|threshold|reach|speed|velocity|distance|gesture|touch/i;

/** ソースの中の、gestures.ts のほかに書いてはいけないもの */
function gestureViolations(source: string): string[] {
  const found: string[] = [];
  const touch = source.match(TOUCH_READ);
  if (touch !== null) found.push(`タッチの出来事の指を読んでいる（${touch[0]}）`);
  for (const [, name] of source.matchAll(NUMERIC_ASSIGNMENT)) {
    if (name !== undefined && GESTURE_NAME.test(name)) found.push(`しきい値の定数（${name}）`);
  }
  return found;
}

describe("指の動きのしきい値と判定を、lib/gestures.ts のほかに書かない", () => {
  it("部品とコントローラーのソースを読めている", () => {
    const paths = Object.keys(SOURCES);
    expect(paths).toContain("../src/components/ArticleList.svelte");
    expect(paths).toContain("../src/components/ArticleView.svelte");
    expect(paths).toContain("../src/routes/Reader.svelte");
    expect(paths).toContain("../src/lib/article/article-swipe.svelte.ts");
    expect(paths).toContain("../src/lib/list/list-row-swipe.ts");
    expect(paths).toContain(GESTURES);
  });

  it("gestures.ts のほかのどのファイルにもない", () => {
    const violations = Object.entries(SOURCES)
      .filter(([path]) => path !== GESTURES)
      .flatMap(([path, source]) =>
        gestureViolations(source).map((violation) => `${path}: ${violation}`),
      );
    expect(violations).toEqual([]);
  });

  it("gestures.ts のしきい値は、検査に当たる（検査が見落としていない）", () => {
    const gestures = SOURCES[GESTURES] ?? "";
    expect(gestureViolations(gestures)).toEqual(
      expect.arrayContaining(["しきい値の定数（ROW_SWIPE）", "しきい値の定数（PULL_REFRESH）"]),
    );
  });

  it("lib/article/article-swipe.svelte.ts に const SWIPE_THRESHOLD = 72 を書くと落ちる", () => {
    const swipe = SOURCES["../src/lib/article/article-swipe.svelte.ts"] ?? "";
    expect(gestureViolations(swipe)).toEqual([]);
    expect(gestureViolations(`${swipe}\nconst SWIPE_THRESHOLD = 72;`)).toEqual([
      "しきい値の定数（SWIPE_THRESHOLD）",
    ]);
  });

  it("部品に swipeDistance = 72 を書くと落ちる", () => {
    expect(gestureViolations(`${articleListSource}\nswipeDistance = 72;`)).toEqual([
      "しきい値の定数（swipeDistance）",
    ]);
    expect(gestureViolations("  let swipeDistance = 72;")).toEqual([
      "しきい値の定数（swipeDistance）",
    ]);
  });

  it("しきい値の定数か、指を読むところを足すと落ちる", () => {
    expect(gestureViolations(`${articleListSource}\nconst SWIPE = 72;`)).toEqual([
      "しきい値の定数（SWIPE）",
    ]);
    expect(gestureViolations("  let PULL_THRESHOLD = 72;")).toEqual([
      "しきい値の定数（PULL_THRESHOLD）",
    ]);
    expect(gestureViolations("  const pullThreshold: number = 72;")).toEqual([
      "しきい値の定数（pullThreshold）",
    ]);
    expect(gestureViolations("  readonly #minFlickSpeed = 0.5;")).toEqual([
      "しきい値の定数（minFlickSpeed）",
    ]);
    expect(gestureViolations("  this.dragLimit = -112;")).toEqual(["しきい値の定数（dragLimit）"]);
    expect(gestureViolations("const x = event.touches[0];")).toHaveLength(1);
    expect(gestureViolations("const x = event.changedTouches[0];")).toHaveLength(1);
    // 動きの時間や、指の動きと関係のない定数はよい
    expect(gestureViolations("const SETTLE = 200;\nconst PAGE_SIZE = 20;")).toEqual([]);
    // 比べる式、0 に戻すこと以外の、数でない値はよい
    expect(gestureViolations("if (swipeDistance === 72) go();")).toEqual([]);
    expect(gestureViolations("if (swipeDistance <= 72) go();")).toEqual([]);
    expect(gestureViolations("const swipe = (dx) => 72;")).toEqual([]);
    expect(gestureViolations("swipeDistance = ROW_SWIPE;")).toEqual([]);
    expect(gestureViolations("let reached = 0;\nthis.dragX = 0;")).toEqual([]);
    expect(gestureViolations("const minSwipe = 0.5;")).toEqual(["しきい値の定数（minSwipe）"]);
  });
});
