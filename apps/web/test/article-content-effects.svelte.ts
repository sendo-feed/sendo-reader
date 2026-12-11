import { untrack } from "svelte";
import {
  type ArticleContentController,
  type ArticleContentSource,
  ArticleContentController as Controller,
} from "../src/lib/article/article-content.svelte";
import { ArticlePdf, type ArticlePdfSource } from "../src/lib/article/article-pdf.svelte";

/**
 * 記事の画面（components/ArticleView.svelte）と同じ順と同じ effect で、原文の本文と PDF をつなぐ。
 * 部品と同じく、コントローラーを作って connect し、記事を替える effect で open を呼び、原文の本文が
 * 要るようになったら（訳した本文を出していなければ）記事ごとに 1 度 load を呼ぶ。つながったとき
 * （online）は reconnected を呼ぶ。
 * ArticleView.svelte のこれらの effect を足すか並べ替えたら、ここも直す
 */
export class ArticleViewLike<View> {
  articleId = $state<string | null>(null);
  /** 開く記事に、リンクにできる URL がある */
  hasUrl = $state(true);
  /** 出している記事の URL がリンクにできる（ArticleView の link。記事を替える effect で記事を出したら決まる） */
  link = $state(false);
  translatedBody = $state(false);
  online = $state(true);
  readonly controller: ArticleContentController<View>;
  readonly destroy: () => void;

  constructor(source: ArticleContentSource, pdf: ArticlePdfSource<View>) {
    this.controller = new Controller({ client: source }, new ArticlePdf(pdf, () => this.online), {
      articleId: () => this.articleId,
      hasLink: () => this.link,
      translatedBody: () => this.translatedBody,
      online: () => this.online,
    });
    let originalStarted: string | null = null;
    this.destroy = $effect.root(() => {
      this.controller.connect();
      // 記事を替えた
      $effect(() => {
        const id = this.articleId;
        untrack(() => {
          this.controller.open(id);
          // 一覧にある記事は、手元の DB を待たずにすぐ出す
          this.link = id !== null && this.hasUrl;
        });
      });
      // 原文の本文が要るようになったら、取り始める
      $effect(() => {
        const id = this.articleId;
        if (id === null || this.translatedBody) return;
        untrack(() => {
          if (originalStarted === id) return;
          originalStarted = id;
          void this.controller.load(id);
        });
      });
    });
  }

  /** つながった（ArticleView の online の知らせ） */
  reconnect(): void {
    // ArticleView では、取り直しの知らせが online の状態の更新より先に届く
    if (this.articleId !== null) this.controller.reconnected();
    this.online = true;
  }
}
