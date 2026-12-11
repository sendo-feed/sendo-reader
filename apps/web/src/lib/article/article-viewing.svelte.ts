import { untrack } from "svelte";
import {
  type ArticleViewClient,
  type ArticleViewEnvironment,
  ArticleViewTracker,
  depthBlocks,
  depthLength,
  depthOf,
} from "./article-view-tracker";

/** 閲覧を積む先（reader.client）。ログアウトとユーザーの切り替え（onCleared）では、閲覧を積まずに捨てる */
export interface ArticleViewingSource extends ArticleViewClient {
  onCleared(listener: () => void): () => void;
}

/** 記事の画面（ArticleView.svelte）から受け取る、いまの状態と DOM */
export interface ArticleViewingView {
  /** 開いている記事 */
  articleId(): string | null;
  /** 出している記事の ID（開いている記事と違うこともある。読み直しを待っている間など） */
  shownId(): string | null;
  /** 一覧の範囲を確かめている間（記事の画面を隠している）。閲覧にしない */
  scopeChecking(): boolean;
  /** 本文（見出しと本文）の要素。どこまで読んだかを、この中のかたまりで測る */
  content(): Element | null | undefined;
  /** 記事の画面の要素（スクロールする欄）。この中でリンクを開いたことを拾う */
  scroller(): Element | null | undefined;
  /** 出す本文を確かめている・取っている間（高さが決まらないので、まだ測らない） */
  pending(): boolean;
  /** PDF を出している（1 ページを 1 つのかたまりとして数える） */
  pdfShown(): boolean;
  /** 出す本文。替わったら、かたまりを選び直す（中身は見ず、読んで替わったことだけを知る） */
  body(): unknown;
}

/** 本文のかたまりが画面に入ったかを知らせる（IntersectionObserver と同じ形） */
export interface DepthObserver {
  observe(target: Element): void;
  disconnect(): void;
}

export interface DepthEntry {
  readonly target: Element;
  readonly isIntersecting: boolean;
}

/** DOM と時計。本番は browserViewingEnvironment、テストは偽物を渡す */
export interface ArticleViewingEnvironment
  extends Omit<ArticleViewEnvironment, "attentive" | "currentDepth"> {
  window: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  document: Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
    readonly visibilityState: DocumentVisibilityState;
    hasFocus(): boolean;
  };
  observe(callback: (entries: readonly DepthEntry[]) => void): DepthObserver;
}

export function browserViewingEnvironment(): ArticleViewingEnvironment {
  return {
    monotonic: () => performance.now(),
    wall: () => Date.now(),
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (handle) => window.clearInterval(handle as number),
    window,
    document,
    observe: (callback) => new IntersectionObserver(callback),
  };
}

/** 操作の知らせ（読んでいた時間を数える）。どれも、時刻を覚えるだけ */
const OPERATIONS = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"] as const;

/**
 * 記事の画面（ArticleView.svelte）の閲覧の見張り（docs/decisions/activity.md）。測って積むのは
 * ArticleViewTracker で、ここは画面の出来事と本文の DOM を tracker につなぐ。
 *
 * - 見えている記事の画面に記事を出している間を閲覧にする（決定の 1）。開いている記事と出している記事が
 *   そろうまで（読み直しを待っている間）と、一覧の範囲を確かめている間は、閲覧にしない。先読み、一覧の
 *   既読操作、本文の取り直しでは始めない
 * - 操作（キー、ポインター、ホイール、タッチ）、フォーカス、見えるかを tracker に知らせる（決定の 2）。
 *   ページを離れたら終え、ログアウトとユーザーの切り替えでは積まずに捨てる
 * - どこまで読んだか（決定の 3）は、本文の取得が済んでから、本文のかたまり（根と入れ物の div の子）が
 *   画面に入ったかで測る。出す本文が替わったら測り直す（大きいほうは tracker が残す）。記事を替えた直後は、
 *   前の記事の見張りが残っていても、その値を新しい記事に使わない
 * - 見出しのリンク（元の記事）と本文の中のリンクを開いたことを積む（決定の 6）
 * - 見張りは、connect で作る effect が持つ。部品の初期化の中で呼ぶ（effect の順は、部品のほかの effect との
 *   間で意味を持つ。記事を替える effect のあとに作る）
 */
export class ArticleViewing {
  readonly #source: ArticleViewingSource;
  readonly #view: ArticleViewingView;
  readonly #env: ArticleViewingEnvironment;
  readonly #tracker: ArticleViewTracker;
  /** 文書が見えている */
  #visible = $state(false);
  /** 記事があるか（記事の読み直しのたびに、どこまで読んだかの見張りを作り直さないため） */
  readonly #hasArticle = $derived.by(() => this.#view.shownId() !== null);
  /** いま画面に入っているかたまりで、その記事を測る（閲覧を始めるときに読む）。見張りがなければ 0 */
  #currentDepth = (_articleId: string) => 0;

  /** 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs） */
  constructor(
    reader: { readonly client: ArticleViewingSource },
    view: ArticleViewingView,
    env: ArticleViewingEnvironment = browserViewingEnvironment(),
  ) {
    const source = reader.client;
    this.#source = source;
    this.#view = view;
    this.#env = env;
    this.#visible = env.document.visibilityState === "visible";
    this.#tracker = new ArticleViewTracker(source, {
      monotonic: env.monotonic,
      wall: env.wall,
      attentive: () => env.document.visibilityState === "visible" && env.document.hasFocus(),
      currentDepth: (id) => this.#currentDepth(id),
      setInterval: env.setInterval,
      clearInterval: env.clearInterval,
    });
  }

  /** 見張る effect を作る。部品の初期化の中で（$effect を書ける所で）呼ぶ */
  connect(): void {
    $effect(() => {
      const id = this.#view.articleId();
      const shown =
        this.#visible && !this.#view.scopeChecking() && id !== null && this.#view.shownId() === id
          ? id
          : null;
      untrack(() => this.#tracker.show(shown));
    });
    $effect(() => this.#listen());
    $effect(() => this.#measure());
    $effect(() => {
      const element = this.#view.scroller();
      if (element === undefined || element === null) return;
      return this.#watchLinks(element);
    });
  }

  /** 元の記事を新しいタブで開いた（More actions、v、スワイプ） */
  originalOpened(articleId: string, url: string): void {
    this.#tracker.linkOpened(articleId, "original", url);
  }

  /** 書き込みを待つ（テスト用） */
  settled(): Promise<void> {
    return this.#tracker.settled();
  }

  #listen(): () => void {
    const { window, document } = this.#env;
    const tracker = this.#tracker;
    // 操作のたびには時刻を覚えるだけ（DB には書かない。決定の 2）
    const operation = () => tracker.operation();
    const attention = () => tracker.attentionChanged();
    const visibility = () => {
      this.#visible = document.visibilityState === "visible";
      tracker.attentionChanged();
    };
    const leave = () => tracker.hide();
    const options = { capture: true, passive: true } as const;
    for (const type of OPERATIONS) window.addEventListener(type, operation, options);
    window.addEventListener("focus", attention);
    window.addEventListener("blur", attention);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", leave);
    const offCleared = this.#source.onCleared(() => tracker.discard());
    return () => {
      for (const type of OPERATIONS) window.removeEventListener(type, operation, options);
      window.removeEventListener("focus", attention);
      window.removeEventListener("blur", attention);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", leave);
      offCleared();
      tracker.destroy();
    };
  }

  #measure(): (() => void) | undefined {
    const element = this.#view.content();
    const pending = this.#view.pending();
    // 出す本文が替わったら、かたまりを選び直す
    void this.#view.body();
    // 見張るかたまりの記事。記事を替えた直後は、前の記事の見張りが残っていても、その値を新しい記事に使わない
    const measured = this.#view.articleId();
    if (
      element === undefined ||
      element === null ||
      pending ||
      !this.#hasArticle ||
      measured === null
    )
      return;
    const pdfShown = this.#view.pdfShown();
    const { blocks, lengths } = untrack(() => depthTargets(element, pdfShown));
    if (blocks.length === 0) return;
    // いま画面に入っているかたまり。閲覧を始めたときは、ここから測り直す（照合のあと、前に戻ったとき、
    // 操作のない 10 分のあと。始める前に入ったかたまりは、新しい知らせを出さないため）
    const intersecting = new Set<number>();
    const deepestNow = () => Math.max(-1, ...intersecting);
    this.#currentDepth = (id) => (id === measured ? depthOf(lengths, deepestNow()) : 0);
    // 最初の知らせは、見張るかたまりすべてについて一度に届くので、番号は表で引く
    const indexes = new Map<Element, number>(blocks.map((block, index) => [block, index]));
    const observer = this.#env.observe((entries) => {
      for (const entry of entries) {
        const index = indexes.get(entry.target);
        if (index === undefined) continue;
        if (entry.isIntersecting) intersecting.add(index);
        else intersecting.delete(index);
      }
      // 大きいほうは tracker が閲覧ごとに残す
      this.#tracker.depth(measured, depthOf(lengths, deepestNow()));
    });
    for (const block of blocks) observer.observe(block);
    return () => {
      observer.disconnect();
      this.#currentDepth = () => 0;
    };
  }

  /**
   * 見出しのリンク（元の記事）と本文の中のリンク（X の投稿、YouTube の動画、Speaker Deck のスライドを
   * 開くリンクを含む）を開いたことを積む（決定の 6）。主ボタンと修飾キー付きのクリック、キーボードで開く
   * 操作は click、中ボタンは auxclick で拾う。右クリックのメニューから開いたときは分からないので積まない
   */
  #watchLinks(element: Element): () => void {
    const onLink = (event: Event) => {
      const mouse = event as MouseEvent;
      if (event.type === "auxclick" && mouse.button !== 1) return;
      if (event.type === "click" && mouse.button !== 0) return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const articleId = this.#view.shownId();
      if (!(anchor instanceof HTMLAnchorElement) || articleId === null) return;
      const kind = linkKind(anchor);
      if (kind !== null) this.#tracker.linkOpened(articleId, kind, anchor.href);
    };
    // 本文の部品が伝わりを止めても拾えるように、捕まえる段で聞く
    const options = { capture: true, passive: true } as const;
    element.addEventListener("click", onLink, options);
    element.addEventListener("auxclick", onLink, options);
    return () => {
      element.removeEventListener("click", onLink, options);
      element.removeEventListener("auxclick", onLink, options);
    };
  }
}

/** 開いたリンクの種類。見出しと PDF を出せなかったときの元の記事、本文と PDF の中のリンク */
function linkKind(anchor: Element): "original" | "body" | null {
  if (anchor.classList.contains("original-title") || anchor.classList.contains("original-link")) {
    return "original";
  }
  // PDF の中のリンクも、本文のリンクとして記録する（docs/decisions/pdf.md の 5）
  return anchor.closest(".body, .pdf-pages") !== null ? "body" : null;
}

/**
 * どこまで読んだかを測るかたまりと、その重み。本文は、根と入れ物の div の中のかたまり（決定の 3）。
 * 要約は段落ごと。PDF は、1 ページを 1 つのかたまりとして、同じ重みで数える（docs/decisions/pdf.md の 9）
 */
export function depthTargets(
  element: Element,
  pdfShown: boolean,
): { blocks: Element[]; lengths: number[] } {
  const pdfPages = pdfShown ? element.querySelector(":scope > .pdf-pages") : null;
  if (pdfPages !== null) {
    const blocks = [...pdfPages.children];
    return { blocks, lengths: blocks.map(() => 1) };
  }
  const body = element.querySelector(":scope > .body");
  const blocks = body ? depthBlocks(body) : [...element.querySelectorAll(":scope > p.summary")];
  return { blocks, lengths: blocks.map(depthLength) };
}
