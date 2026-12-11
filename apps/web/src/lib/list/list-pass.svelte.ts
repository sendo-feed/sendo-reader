import { untrack } from "svelte";
import { awaitingTranslation } from "../article/translation";
import { layout, scrollToTop } from "../layout.svelte";
import type { ArticleListState } from "./list.svelte";

/** 一覧の部品（ArticleList.svelte）から受け取る、いまの状態 */
export interface ListPassView {
  /** 一覧（Reader が持つ ArticleListState） */
  list(): ArticleListState;
  /** 一覧の欄（見出しと、広い画面で動かす相手） */
  scroller(): HTMLElement | undefined;
  /** 通り過ぎた行を既読にする（設定で切れる。検索と最近読んだ一覧では、見返しているだけなので、しない） */
  marks(): boolean;
  /** 未読だけに絞れる一覧（読み切ったと数えるのは、これだけ） */
  filterable(): boolean;
  /** この一覧の範囲にある未読の数（数を出さない一覧は null） */
  unread(): number | null;
  /** 記事を開いている */
  articleOpen(): boolean;
}

/**
 * 一覧を動かして、見出しの下へ入りはじめた未読の記事を、既読にする（ArticleList.svelte。設定で切れる）。
 * 行がすっかり消えるのを待たず、行の上の端が見出しの下に隠れたら既読にする（Feedly と同じ。
 * 動かすのをやめたときに、上に半分残っている行も、もう読み終えた行だから）。
 * 見るのは記事の行（.row）の上の端に置いた印（.pass-mark）で、その上に付く日付の見出しは数えない。
 * 行ごとに位置を測らず、IntersectionObserver の知らせで拾う。少しためてから、まとめて書く。
 * スクロールで残りの未読を読み切ったら、祝う（completed）
 */
export class ListPass {
  /** スクロールで残りの未読を読み切り、手元への書き込みも終えた一覧 */
  finishedScroll = $state<number | null>(null);
  /** 読み切ったのを祝う（同じ一覧では繰り返さない） */
  completed = $state(false);
  /**
   * 表示中の記事の未読が、翻訳を待っている記事だけか。読み切ったときの表示は、通り過ぎても既読に
   * しない記事を数えずに決める（docs/decisions/ui.md の 9）。一覧の未読の数（unread）にも翻訳を
   * 待っている記事が入るので、表示中のその記事の数を引いて、ほかに未読が残っていないかを見る
   */
  readonly readThrough = $derived.by(() => {
    let awaiting = 0;
    for (const article of this.#list.articles) {
      if (article.readAt !== null) continue;
      if (!awaitingTranslation(article.translation)) return false;
      awaiting += 1;
    }
    const unread = this.#view.unread();
    return (unread !== null && unread <= awaiting) || this.#list.fresh > 0;
  });

  readonly #view: ListPassView;
  #observer: IntersectionObserver | undefined;
  /** 見ている行の印（狭い画面と広い画面を行き来したら、見る相手を替えて、見直す） */
  readonly #watched = new Set<HTMLElement>();
  /**
   * 上の端まで見えていたことのある行（の印）。そうでない行（別の一覧に替えた直後に上にある行、開いたときから
   * 上が切れている行）は、通り過ぎたのではないので数えない。通り過ぎたら外し、上の端まで見えるところに
   * 戻ってから、もう一度通り過ぎたときだけ数える（上にはみ出したまま、行の高さや位置が変わっただけでは
   * 数えない。docs/decisions/ui.md の 9）
   */
  #seen = new WeakSet<Element>();
  /**
   * 通り過ぎた行と、既読にするか。通り過ぎたときに翻訳を待っていた記事は、既読にしない（keep）。
   * まとめて書くまでに状態が変わっても、通り過ぎたときの状態で決める（docs/decisions/ui.md の 9）
   */
  readonly #passed = new Map<string, "read" | "keep">();
  #flushTimer: ReturnType<typeof setTimeout> | undefined;

  get #list(): ArticleListState {
    return this.#view.list();
  }

  constructor(view: ListPassView) {
    this.#view = view;
  }

  /** 読み切ったのを祝う effect、見る相手を替える effect、別の一覧に替えたときの effect を作る */
  connect(): void {
    // 新着を取り込む前も、表示中の最後の未読をスクロールで読み切ったら祝う。
    // 既読にした行は残るので、戻ってもう一度通っても、同じ一覧では繰り返さない
    $effect(() => {
      const list = this.#list;
      if (
        this.finishedScroll === list.generation &&
        !this.completed &&
        !list.loading &&
        !list.hasMore &&
        !this.#view.articleOpen() &&
        list.articles.length > 0 &&
        this.readThrough
      )
        this.completed = true;
    });
    // 狭い画面と広い画面を行き来したら（窓の幅を変えた、端末を回した）、見る相手を替える
    $effect(() => {
      void layout.pageScroll;
      untrack(() => this.rewatch());
    });
    // 別の一覧に替えたら、先頭に戻す（前の一覧の位置のまま、新しい一覧の途中を出さない）。
    // scrollToTop の中で一覧の欄と layout.pageScroll も読むので、それが替わったときも走る（分ける前から
    // の動き。狭い画面と広い画面をまたいだときに先頭に戻すと決めたものではない）
    $effect(() => {
      void this.#list.opened;
      this.#passed.clear();
      this.finishedScroll = null;
      this.completed = false;
      scrollToTop(this.#view.scroller());
      return () => clearTimeout(this.#flushTimer);
    });
  }

  /** 一覧を読み直した。読み切ったことを忘れ、通り過ぎた行も捨てて、いまの位置から数え直す */
  reset(): void {
    this.finishedScroll = null;
    this.completed = false;
    this.#passed.clear();
    this.rewatch(true);
  }

  /** 通り過ぎた行を捨てる（戻すときに飛び越えた行は、通り過ぎたのではないので、既読にしない） */
  forget(): void {
    this.#passed.clear();
    this.rewatch(true);
  }

  /** 読み直す直前までに通り過ぎた行も、まとめて既読にする */
  flushNow(): void {
    clearTimeout(this.#flushTimer);
    if (this.#passed.size > 0) void this.#flush();
  }

  async #flush(): Promise<void> {
    const list = this.#list;
    const passed = this.#passed;
    const ids = [...passed].filter(([, action]) => action === "read").map(([id]) => id);
    const targets = new Set(ids);
    const crossed = new Set(passed.keys());
    passed.clear();
    const generation = list.generation;
    // 通り過ぎた行に未読があり（翻訳を待っていて既読にしない行も含む）、ほかの未読が翻訳を待っている
    // 記事だけなら、読み切った
    const finishes =
      this.#view.filterable() &&
      !list.hasMore &&
      list.articles.some((article) => article.readAt === null && crossed.has(article.id)) &&
      list.articles.every(
        (article) =>
          article.readAt !== null ||
          targets.has(article.id) ||
          awaitingTranslation(article.translation),
      );
    try {
      if (ids.length > 0) await list.markRead(ids);
      if (finishes && generation === list.generation) this.finishedScroll = generation;
    } catch {
      // 書けなかったら、一覧が手元の DB の状態に戻る。完了にはしない
    }
  }

  readonly #onPass = (entries: IntersectionObserverEntry[]) => {
    if (this.#list.loading) return;
    for (const entry of entries) {
      const bounds = entry.rootBounds;
      const rect = entry.boundingClientRect;
      // 一覧を出していないとき（狭い画面で記事を開いている）は、位置が分からないので何もしない
      if (bounds === null || bounds.height === 0 || rect.height === 0) continue;
      // 行の上の端の印が半分より多く見えている。上の端まで見えた行として覚えておく
      if (entry.intersectionRatio >= 0.5) {
        this.#seen.add(entry.target);
        continue;
      }
      // 印が見出しの下にすっかり隠れたら、通り過ぎた（下にあって見えていない行は、まだ）
      if (entry.intersectionRatio > 0 || rect.top >= bounds.top) continue;
      // 監視を始めたときの知らせなど、上の端まで見えたことのない行は、通り過ぎたのではない
      if (!this.#seen.has(entry.target)) continue;
      this.#seen.delete(entry.target);
      const id = (entry.target.parentElement as HTMLElement | null)?.dataset.article;
      if (id !== undefined && this.#view.marks()) {
        // 翻訳を待っている記事は、通り過ぎても既読にしない。通り過ぎたときの状態で決める
        const article = this.#list.articles.find((candidate) => candidate.id === id);
        this.#passed.set(id, article && awaitingTranslation(article.translation) ? "keep" : "read");
      }
    }
    if (this.#passed.size === 0) return;
    clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => this.#flush(), 250);
  };

  /**
   * 行を見る IntersectionObserver。狭い画面ではページ全体が動くので画面（root: null）を、
   * 広い画面では一覧の欄を相手にする。どちらも、貼り付いた見出しの分だけ上を狭める
   */
  #passObserver(): IntersectionObserver {
    if (this.#observer !== undefined) return this.#observer;
    const scroller = this.#view.scroller();
    const header = scroller?.querySelector("header");
    this.#observer = new IntersectionObserver(this.#onPass, {
      root: layout.pageScroll ? null : (scroller ?? null),
      rootMargin: `-${header?.offsetHeight ?? 0}px 0px 0px 0px`,
      // 行の上の端の印（.pass-mark）が、すっかり隠れたときと、半分見えたときに知らせてもらう。
      // 行そのものの見えている割合では、端数で 1 にならない行が、上の端まで見えるところに少しだけ
      // 戻したのを拾えない
      threshold: [0, 0.5],
    });
    return this.#observer;
  }

  /** 行の上の端の印を見る（`use:` で .pass-mark に付ける） */
  readonly watch = (node: HTMLElement) => {
    this.#watched.add(node);
    this.#passObserver().observe(node);
    return {
      destroy: () => {
        this.#watched.delete(node);
        this.#observer?.unobserve(node);
      },
    };
  };

  /** 行を見直す。forget なら、上の端まで見えていた行も忘れる（いまの位置から数え直す） */
  rewatch(forget = false): void {
    // まだ届けていない知らせも捨てる（見直す前の位置の知らせで、既読にしない）
    this.#observer?.takeRecords();
    this.#observer?.disconnect();
    this.#observer = undefined;
    if (forget) this.#seen = new WeakSet();
    for (const node of this.#watched) this.#passObserver().observe(node);
  }
}
