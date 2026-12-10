/** 本文の中の X の投稿を読み込む先（x-post.svelte.ts の XPostLoader） */
export interface XPostsLike {
  connect(): () => void;
  setArea(root: Element | null, margin: string): void;
  setEnabled(enabled: boolean): void;
  setReady(ready: boolean): void;
  contains(element: Element): boolean;
}

/** 本文の中の YouTube の動画と Speaker Deck のスライドのプレイヤー（embed-players.svelte.ts の EmbedPlayers） */
export interface EmbedPlayersLike {
  connect(): () => void;
  contains(element: Element): boolean;
}

/** 記事の画面（ArticleView.svelte）から受け取る、いまの状態と DOM */
export interface ArticleEmbedsView {
  /** 狭い画面（ページ全体を動かし、ツールバーは下にある） */
  pageScroll(): boolean;
  /** 記事の画面の要素（広い画面でスクロールする欄） */
  scroller(): Element | undefined;
  /** ツールバーの高さ（px）。表示範囲から除く */
  toolbarHeight(): number;
  /** 本文（見出しと本文）。ウィジェットの中を押したあと、フォーカスをここに戻す */
  content(): HTMLElement | undefined;
  /** 読者の設定で、X の投稿を出す（reader.xPosts） */
  xPostsEnabled(): boolean;
  /** 読書位置が決まった（ReadingPosition の positioned）。決まるまでは、X の投稿を読み込まない */
  positioned(): boolean;
}

/** フォーカスが外れたことを聞く窓と、いまフォーカスのある要素。本番は window と document */
export interface FocusTarget {
  addEventListener(type: "blur", listener: () => void): void;
  removeEventListener(type: "blur", listener: () => void): void;
  activeElement(): Element | null;
}

const browserFocus = (): FocusTarget => ({
  addEventListener: (type, listener) => window.addEventListener(type, listener),
  removeEventListener: (type, listener) => window.removeEventListener(type, listener),
  activeElement: () => document.activeElement,
});

/**
 * 記事の画面（ArticleView.svelte）の、本文の中の埋め込み（docs/decisions/embeds.md）を画面の状態につなぐ。
 * 読み込む順番と時間は XPostLoader と EmbedPlayers が持ち、ここは表示範囲、読者の設定、読書位置を渡し、
 * フォーカスを戻す。
 *
 * - 表示範囲は、スクロールする欄（狭い画面ではページ全体）から、ツールバーに隠れる分を除いたところ
 * - X の投稿は、読書位置が決まってから読み込む（替わる前の本文で読み込んだ枠は、作り直しになるため）
 * - ウィジェットの中を押すと、フォーカスが iframe に移り、キーボードの操作（j ／ k ／ Esc など）が reader に
 *   届かなくなる。reader の窓からフォーカスが外れたとき、移った先がウィジェットかプレイヤーの iframe なら、
 *   本文にフォーカスを戻す（決定の 6、11、16）。押した操作そのものは、取り消さない。ほかの窓やタブへ
 *   移ったときは、何もしない。戻すのは、blur を受けた処理が終わってから（ブラウザーが iframe にフォーカスを
 *   移し終える前に戻すと、文書の上では本文にフォーカスがあるのに、キーの入力は iframe に届いたままになる）
 * - つなぐのは、connect で作る effect。部品の初期化の中で、ほかの effect より先に呼ぶ
 */
export class ArticleEmbeds {
  readonly #xPosts: XPostsLike | null;
  readonly #players: EmbedPlayersLike;
  readonly #view: ArticleEmbedsView;
  readonly #focus: FocusTarget;

  constructor(
    xPosts: XPostsLike | null,
    players: EmbedPlayersLike,
    view: ArticleEmbedsView,
    focus: FocusTarget = browserFocus(),
  ) {
    this.#xPosts = xPosts;
    this.#players = players;
    this.#view = view;
    this.#focus = focus;
  }

  /** つなぐ effect を作る。部品の初期化の中で（$effect を書ける所で）呼ぶ */
  connect(): void {
    const xPosts = this.#xPosts;
    $effect(() => xPosts?.connect());
    $effect(() => this.#players.connect());
    $effect(() => {
      const onBlur = () => {
        const active = this.#focus.activeElement();
        if (active === null || active.tagName !== "IFRAME") return;
        if (!(xPosts?.contains(active) ?? false) && !this.#players.contains(active)) return;
        setTimeout(() => this.#view.content()?.focus({ preventScroll: true }), 0);
      };
      this.#focus.addEventListener("blur", onBlur);
      return () => this.#focus.removeEventListener("blur", onBlur);
    });
    $effect(() => {
      if (xPosts === null) return;
      const height = Math.ceil(this.#view.toolbarHeight());
      // 狭い画面では、ツールバーは下にある
      if (this.#view.pageScroll()) xPosts.setArea(null, `0px 0px -${height}px 0px`);
      else {
        const scroller = this.#view.scroller();
        if (scroller !== undefined) xPosts.setArea(scroller, `-${height}px 0px 0px 0px`);
      }
    });
    $effect(() => {
      xPosts?.setEnabled(this.#view.xPostsEnabled());
    });
    $effect(() => {
      xPosts?.setReady(this.#view.positioned());
    });
  }
}
