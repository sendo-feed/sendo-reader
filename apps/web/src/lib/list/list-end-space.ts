/**
 * 一覧の終わりの余白（ArticleListEnd.svelte の `use:endSpace`）。最後の行も見出しを通過できるだけの
 * 余白を付ける。表示しただけでは既読にせず、いつもと同じ判定を使う。
 *
 * 余白は、設定やワークスペースのデータがそろってから付く（enabled が後から true になる）。余白を
 * 測り直すたびに、余白がないために届かなかった位置に戻し直す（pending。lib/list/list-position.ts の restore）。
 * 余白が消えたら（一覧の画面を離れた、続きがある一覧になった）、戻し直すのをやめる。
 */
export interface EndSpaceOptions {
  enabled: boolean;
  /** 狭い画面（ページ全体を動かす） */
  pageScroll: boolean;
  /** 最後の行が見出しを通り過ぎたあとも、そのまま進める距離（px） */
  extra: number;
  /** 一覧の欄（見出しと、広い画面で動かす相手） */
  scroller: () => HTMLElement | undefined;
  /** restore で届かなかった位置 */
  pending: PendingRestore;
}

export function endSpace(node: HTMLElement, options: EndSpaceOptions) {
  function measure() {
    const scroller = options.scroller();
    const viewport = options.pageScroll ? window.innerHeight : (scroller?.clientHeight ?? 0);
    const header = scroller?.querySelector("header")?.offsetHeight ?? 0;
    // 狭い画面ではページ末尾に下のバーの余白もある。その分を引き、完了表示が見出しの裏へ
    // 行きすぎないようにする（安全領域は --tabs-height に含まれる）
    node.style.minHeight = options.enabled
      ? `calc(${Math.max(0, viewport - header + 2 + options.extra)}px - ${options.pageScroll ? "var(--tabs-height, 0px)" : "0px"})`
      : "";
    options.pending.settle();
  }
  const resize = new ResizeObserver(measure);
  const scroller = options.scroller();
  const header = scroller?.querySelector("header");
  if (header !== null && header !== undefined) resize.observe(header);
  if (!options.pageScroll && scroller !== undefined) resize.observe(scroller);
  window.addEventListener("resize", measure);
  measure();
  return {
    update(value: EndSpaceOptions) {
      options = value;
      const scroller = options.scroller();
      if (scroller !== undefined) {
        resize.unobserve(scroller);
        if (!options.pageScroll) resize.observe(scroller);
      }
      measure();
    },
    destroy() {
      resize.disconnect();
      window.removeEventListener("resize", measure);
      options.pending.clear();
    },
  };
}

/**
 * restore で戻した位置が、一覧の端で止まって届かなかった（余白がまだ付いていない）ときの、戻し直す
 * 処理。余白を測り直したら（settle）、戻したときの一覧と画面のままなら（valid）、もう一度戻す。
 * まだ届かなければ、次の測り直しを待つ。
 * 待つ間に、端で止まった位置から 1px 以上動いたら（利用者が動かした）、離れたあとに端へ戻ってきても
 * 戻し直さない。動かした間に通り過ぎた行は、ふつうに既読にするため。動いたかは、スクロールの知らせの
 * たびに見る（余白を測り直すまで待つと、離れて戻ってきたのに気づかない）
 */
export class PendingRestore {
  readonly #position: () => number;
  readonly #events: EventTarget;
  #retry: (() => boolean) | null = null;
  #valid: () => boolean = () => false;
  #top = 0;
  readonly #onScroll = () => {
    if (Math.abs(this.#position() - this.#top) >= 1) this.clear();
  };

  /** position：いまの一覧の位置（px）。events：スクロールの知らせが来るところ（狭い画面も広い画面も） */
  constructor(position: () => number, events: EventTarget = document) {
    this.#position = position;
    this.#events = events;
  }

  /** retry：もう一度戻し、届いたら（戻せる行がなくなったときも）true */
  hold(retry: () => boolean, valid: () => boolean): void {
    if (this.#retry === null) {
      this.#events.addEventListener("scroll", this.#onScroll, { capture: true, passive: true });
    }
    this.#retry = retry;
    this.#valid = valid;
    this.#top = this.#position();
  }

  clear(): void {
    if (this.#retry === null) return;
    this.#retry = null;
    this.#events.removeEventListener("scroll", this.#onScroll, { capture: true });
  }

  settle(): void {
    const retry = this.#retry;
    if (retry === null) return;
    this.clear();
    if (!this.#valid() || Math.abs(this.#position() - this.#top) >= 1) return;
    if (!retry()) this.hold(retry, this.#valid);
  }
}
