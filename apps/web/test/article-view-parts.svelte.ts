import { flushSync, untrack } from "svelte";
import {
  type EnteredPosition,
  type PdfPosition,
  ReadingPosition,
} from "../src/lib/article/article-position.svelte";
import {
  ArticleSwipeController,
  type ArticleSwipes,
} from "../src/lib/article/article-swipe.svelte";
import type { ArticleViewClient } from "../src/lib/article/article-view-tracker";
import {
  ArticleViewing,
  type ArticleViewingSource,
  type DepthEntry,
} from "../src/lib/article/article-viewing.svelte";
import { ArticleEmbeds } from "../src/lib/embeds/article-embeds.svelte";

/**
 * 記事の画面（ArticleView）の読書位置（#605）。部品と同じく、記事を替える effect で open を呼び、そのあと
 * connect で位置を戻す effect を作る。本文の高さが決まったか（settled）は、部品では記事・訳文・タグ・本文を
 * 読み終えたかで決まるので、ここではテストから決める（記事を替えたら、新しい記事を読み終えるまで決まらない）
 */
export class PositionViewLike {
  articleId = $state<string | null>(null);
  settled = $state(false);
  pdfShown = $state(false);
  pdfReady = $state(false);
  /** スクロールの位置（px） */
  top = 0;
  /** 動かした先（順に） */
  readonly scrolled: number[] = [];
  /** PDF の部品（まだなければ null） */
  pdf: { position: PdfPosition; distance: (pdf: PdfPosition) => number } | null = null;
  /** 次に開く記事の、戻す位置（router.takeArticle の答え） */
  entered: EnteredPosition | null = null;
  readonly position: ReadingPosition;
  readonly destroy: () => void;

  constructor() {
    this.position = new ReadingPosition({
      articleId: () => this.articleId,
      settled: () => this.settled,
      pdfShown: () => this.pdfShown,
      pdfReady: () => this.pdfReady,
      scrollTop: () => this.top,
      scrollTo: (top) => {
        this.top = top;
        this.scrolled.push(top);
      },
      pdfPosition: () => this.pdf?.position ?? null,
      pdfDistance: (pdf) => this.pdf?.distance(pdf) ?? null,
    });
    this.destroy = $effect.root(() => {
      // 記事を替えた
      $effect(() => {
        const id = this.articleId;
        untrack(() => {
          const entered = this.entered;
          this.entered = null;
          this.position.open(id, id === null ? null : entered);
        });
      });
      this.position.connect();
    });
  }

  /** 記事を開く（entered があれば、戻る・進むで来た） */
  open(id: string | null, entered: EnteredPosition | null = null): void {
    this.entered = entered;
    this.articleId = id;
    // 新しい記事は、読み終えるまで本文の高さが決まらない
    this.settled = false;
    flushSync();
  }

  /** 本文の高さが決まった */
  settle(): void {
    this.settled = true;
    flushSync();
  }
}

/** 文書（見えているか、フォーカスがあるか）。visibilitychange を投げて切り替える */
export class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  focused = true;
  hasFocus(): boolean {
    return this.focused;
  }
}

/** 作った IntersectionObserver。callback に、かたまりが入った・出たを渡す */
export interface FakeObserver {
  callback: (entries: readonly DepthEntry[]) => void;
  targets: Element[];
  disconnected: boolean;
}

/** 本文の入れ物。直下に要約の段落（文字数がそのまま重み）を持つ */
export function contentWith(paragraphs: readonly string[]): {
  element: Element;
  blocks: Element[];
} {
  const blocks = paragraphs.map(
    (text) =>
      ({
        nodeType: 1,
        textContent: text,
        childNodes: [],
        children: [],
        hasAttribute: () => false,
      }) as unknown as Element,
  );
  const element = {
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector === ":scope > p.summary" ? blocks : []),
  } as unknown as Element;
  return { element, blocks };
}

/**
 * 記事の画面（components/ArticleView.svelte）の閲覧の見張りを、部品と同じく connect でつなぐ。開いている
 * 記事（articleId）と出している記事（shownId）は、部品では記事を替える effect と読み直しで替わるので、
 * ここではテストから替える。時計とタイマー、window、document、IntersectionObserver は偽物にする
 */
export class ViewingViewLike {
  articleId = $state<string | null>(null);
  shownId = $state<string | null>(null);
  scopeChecking = $state(false);
  content = $state<Element | undefined>(undefined);
  pending = $state(false);
  pdfShown = $state(false);
  /** 出す本文（替えると、かたまりを選び直す） */
  body = $state<unknown>(null);
  monotonic = 0;
  wall = Date.parse("2026-12-01T03:00:00Z");
  readonly window = new EventTarget();
  readonly document = new FakeDocument();
  readonly observers: FakeObserver[] = [];
  readonly viewing: ArticleViewing;
  readonly destroy: () => void;
  #cleared: (() => void) | null = null;

  constructor(client: ArticleViewClient) {
    const source: ArticleViewingSource = Object.assign(Object.create(client) as ArticleViewClient, {
      onCleared: (listener: () => void) => {
        this.#cleared = listener;
        return () => {
          this.#cleared = null;
        };
      },
    });
    this.viewing = new ArticleViewing(
      { client: source },
      {
        articleId: () => this.articleId,
        shownId: () => this.shownId,
        scopeChecking: () => this.scopeChecking,
        content: () => this.content,
        scroller: () => undefined,
        pending: () => this.pending,
        pdfShown: () => this.pdfShown,
        body: () => this.body,
      },
      {
        monotonic: () => this.monotonic,
        wall: () => this.wall,
        setInterval: () => null,
        clearInterval: () => {},
        window: this.window,
        document: this.document,
        observe: (callback) => {
          const observer: FakeObserver = { callback, targets: [], disconnected: false };
          this.observers.push(observer);
          return {
            observe: (target) => observer.targets.push(target),
            disconnect: () => {
              observer.disconnected = true;
            },
          };
        },
      },
    );
    this.destroy = $effect.root(() => this.viewing.connect());
  }

  /** 記事を開いて出す（一覧にある記事は、開いたらすぐ出す） */
  open(id: string | null): void {
    this.articleId = id;
    this.shownId = id;
    flushSync();
  }

  /** 文書が裏に回った（hidden）・前に戻った（visible） */
  visibility(state: DocumentVisibilityState): void {
    this.document.visibilityState = state;
    this.document.dispatchEvent(new Event("visibilitychange"));
    flushSync();
  }

  /** ログアウトした・ユーザーが替わった */
  clear(): void {
    this.#cleared?.();
  }
}

/** 触れている指（clientX、clientY） */
export type Point = readonly [number, number];

const touches = (points: readonly Point[]) =>
  points.map(([clientX, clientY], identifier) => ({ clientX, clientY, identifier }));

/** 触れ始めた要素に届く、touchmove ／ touchend ／ touchcancel */
export function touchEvent(
  type: "touchmove" | "touchend" | "touchcancel",
  now: readonly Point[],
  changed: readonly Point[],
  timeStamp: number,
): Event {
  const event = new Event(type, { cancelable: true });
  Object.defineProperties(event, {
    touches: { value: touches(now) },
    changedTouches: { value: touches(changed) },
    timeStamp: { value: timeStamp },
  });
  return event;
}

/**
 * 記事の画面（components/ArticleView.svelte）のスワイプを、部品と同じく、記事の画面の touchstart で start、
 * 記事を替える effect で abandon を呼んでつなぐ。指の動きは、触れ始めた要素（target）に出来事を投げる。
 * 動きの時間は 0 にする（動きを減らす設定）
 */
export class SwipeViewLike {
  articleId = $state<string | null>(null);
  article = $state<{ id: string; starredAt: number | null } | null>(null);
  link = $state<string | null>("https://example.com/a");
  standalone = $state(false);
  swipes: ArticleSwipes = { articleLeft: "next", articleRight: "back" };
  canStart = true;
  selecting = false;
  /** 起きた操作（順に） */
  readonly calls: string[] = [];
  /** 次・前の記事に移ったら開く記事 */
  stepTo: string | null = null;
  readonly swipe: ArticleSwipeController;
  readonly destroy: () => void;

  constructor() {
    this.swipe = new ArticleSwipeController({
      articleId: () => this.articleId,
      article: () => this.article,
      link: () => this.link,
      standalone: () => this.standalone,
      swipes: () => this.swipes,
      homeScreenApp: false,
      canStart: () => this.canStart,
      selectingText: () => this.selecting,
      width: () => 400,
      reflow: () => {},
      reducedMotion: () => true,
      slideMs: 220,
      peek: (on) => this.calls.push(`peek:${on}`),
      step: (delta) => {
        this.calls.push(`step:${delta}`);
        if (this.stepTo !== null) this.open(this.stepTo);
      },
      back: () => {
        this.calls.push("back");
        this.open(null);
      },
      openOriginal: () => this.calls.push("openOriginal"),
      star: () => this.calls.push("star"),
    });
    this.destroy = $effect.root(() => {
      let shown: string | null = null;
      // 記事を替えた
      $effect(() => {
        const id = this.articleId;
        untrack(() => {
          if (id !== shown) this.swipe.abandon();
          shown = id;
        });
      });
    });
  }

  open(id: string | null): void {
    this.articleId = id;
    this.article = id === null ? null : { id, starredAt: null };
    flushSync();
  }

  /** 触れる。触れた要素を返す（そこに動きを投げる） */
  touch(at: Point, timeStamp = 0, target: EventTarget = new EventTarget()): EventTarget {
    this.swipe.start({
      touches: touches([at]),
      changedTouches: touches([at]),
      timeStamp,
      target,
      preventDefault: () => {},
    });
    return target;
  }
}

/** 本文の中の X の投稿を読み込む先の偽物。渡された値を順に覚える */
export class FakeXPosts {
  readonly calls: string[] = [];
  readonly frames = new Set<Element>();
  connect(): () => void {
    this.calls.push("connect");
    return () => this.calls.push("disconnect");
  }
  setArea(root: Element | null, margin: string): void {
    this.calls.push(`area:${root === null ? "page" : "scroller"}:${margin}`);
  }
  setEnabled(enabled: boolean): void {
    this.calls.push(`enabled:${enabled}`);
  }
  setReady(ready: boolean): void {
    this.calls.push(`ready:${ready}`);
  }
  contains(element: Element): boolean {
    return this.frames.has(element);
  }
}

/**
 * 記事の画面（components/ArticleView.svelte）の埋め込みのつなぎを、部品と同じく、ほかの effect より先に
 * connect でつなぐ。フォーカスの外れる先（window）といまフォーカスのある要素は、テストから決める
 */
export class EmbedsViewLike {
  pageScroll = $state(false);
  scroller = $state<Element | undefined>(undefined);
  toolbarHeight = $state(52.4);
  xPostsEnabled = $state(true);
  positioned = $state(false);
  active: Element | null = null;
  focused = 0;
  readonly xPosts = new FakeXPosts();
  readonly players = new FakeXPosts();
  readonly window = new EventTarget();
  readonly destroy: () => void;

  constructor(withXPosts = true) {
    const content = {
      focus: () => {
        this.focused += 1;
      },
    } as unknown as HTMLElement;
    const embeds = new ArticleEmbeds(
      withXPosts ? this.xPosts : null,
      this.players,
      {
        pageScroll: () => this.pageScroll,
        scroller: () => this.scroller,
        toolbarHeight: () => this.toolbarHeight,
        content: () => content,
        xPostsEnabled: () => this.xPostsEnabled,
        positioned: () => this.positioned,
      },
      {
        addEventListener: (type, listener) => this.window.addEventListener(type, listener),
        removeEventListener: (type, listener) => this.window.removeEventListener(type, listener),
        activeElement: () => this.active,
      },
    );
    this.destroy = $effect.root(() => embeds.connect());
    flushSync();
  }

  /** reader の窓からフォーカスが外れ、element に移った */
  blurTo(element: Element | null): void {
    this.active = element;
    this.window.dispatchEvent(new Event("blur"));
  }
}

/** iframe の要素（tagName だけを見る） */
export const iframe = (): Element => ({ tagName: "IFRAME" }) as Element;
