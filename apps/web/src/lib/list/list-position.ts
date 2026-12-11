import { tick } from "svelte";
import { layout, scrollTopOf, scrollToTop } from "../layout.svelte";
import type { ListAnchor } from "../router.svelte";
import { router } from "../router.svelte";
import type { ArticleListState } from "./list.svelte";
import { PendingRestore } from "./list-end-space";

/** 一覧の部品（ArticleList.svelte）から受け取る、一覧の欄と、通り過ぎた行の見張り（ListPass） */
export interface ListPositionView {
  /** 一覧（Reader が持つ ArticleListState） */
  list(): ArticleListState;
  /** 一覧の欄（見出しと、広い画面で動かす相手） */
  scroller(): HTMLElement | undefined;
  /** 通り過ぎた行を捨てて、いまの位置から数え直す（ListPass の forget） */
  forgetPassed(): void;
}

/**
 * 一覧のどこを見ているかを覚え、その行を見出しの下へ動かして戻す（ArticleList.svelte の anchor と
 * restore。読み込み直したり戻ったりしたとき）。
 *
 * 覚えるのは、見出しのすぐ下に出ている行の記事と、見出しからの距離。その記事が一覧から消えていたら
 * （未読だけの一覧で既読にした）、並び順で次の記事を、見出しのすぐ下に出す。戻す前に動かし始めていたら、
 * 何もしない。戻すときに飛び越えた行は、通り過ぎたのではないので、既読にしない。一覧の終わりの余白が
 * まだ付いていなくて届かなかったら、付いてから戻し直す（PendingRestore）
 */
export class ListPosition {
  /** restore で、一覧の終わりの余白がまだなくて届かなかった位置（余白が付いたら戻し直す） */
  readonly pending: PendingRestore;
  readonly #view: ListPositionView;

  get #list(): ArticleListState {
    return this.#view.list();
  }

  constructor(view: ListPositionView) {
    this.#view = view;
    this.pending = new PendingRestore(() => scrollTopOf(view.scroller()));
  }

  /** 一覧の見えている範囲の上の端（貼り付いた見出しのすぐ下） */
  #visibleTop(): number {
    return this.#view.scroller()?.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
  }

  /** 一覧の中の、その記事の行 */
  row(id: string): HTMLElement | null {
    const scroller = this.#view.scroller();
    if (scroller === undefined) return null;
    for (const row of scroller.querySelectorAll<HTMLElement>(".row[data-article]")) {
      if (row.dataset.article === id) return row;
    }
    return null;
  }

  /** いま見ている位置（見出しのすぐ下に出ている行の記事）。先頭にいるなら null */
  anchor(): ListAnchor | null {
    const scroller = this.#view.scroller();
    if (scroller === undefined || scrollTopOf(scroller) <= 0) return null;
    const top = this.#visibleTop();
    let target: HTMLElement | undefined;
    let offset = 0;
    for (const row of scroller.querySelectorAll<HTMLElement>(".row[data-article]")) {
      const rect = row.getBoundingClientRect();
      if (rect.height === 0) continue;
      target = row;
      offset = rect.top - top;
      if (rect.bottom > top) break;
    }
    // 末尾の余白では、すべての行が見出しより上にある。最後の記事からの距離で位置を覚える
    const article = this.#list.find(target?.dataset.article ?? null);
    if (article === null) return null;
    return { id: article.id, publishedAt: article.publishedAt, readAt: article.readAt, offset };
  }

  /** 行を、見出しの下の offset の位置まで動かす。届いたら（一覧の端で止まらなかったら）true */
  #scrollRowTo(row: HTMLElement, offset: number): boolean {
    const scroller = this.#view.scroller();
    const wanted =
      scrollTopOf(scroller) + row.getBoundingClientRect().top - this.#visibleTop() - offset;
    scrollToTop(scroller, wanted);
    // 戻すときに飛び越えた行は、通り過ぎたのではないので、既読にしない
    this.#view.forgetPassed();
    return scrollTopOf(scroller) >= wanted - 1;
  }

  /** anchor で覚えた位置に戻す */
  async restore(anchor: ListAnchor): Promise<void> {
    const list = this.#list;
    this.pending.clear();
    const generation = list.generation;
    const url = router.url;
    const target = await list.seek(anchor);
    if (target === null || list.generation !== generation) return;
    // 見ていた記事より前が、すべて一覧から消えていた。先頭のまま出す
    if (target.id !== anchor.id && target.id === list.articles[0]?.id) return;
    await tick();
    // 狭い画面ではページ全体を動かす。待っている間に画面が替わったら、戻ってきていても動かさない
    if (layout.pageScroll && (router.url !== url || router.articleId !== null)) return;
    const row = this.row(target.id);
    if (row === null || scrollTopOf(this.#view.scroller()) > 0) return;
    const offset = target.id === anchor.id ? anchor.offset : 0;
    const at = router.url;
    const again = () => {
      const current = this.row(target.id);
      return current === null || this.#scrollRowTo(current, offset);
    };
    if (!again())
      this.pending.hold(again, () => list.generation === generation && router.url === at);
  }
}
