import type { Article } from "@sendo-reader/core";
import { untrack } from "svelte";
import { ArticleTags, type ArticleTagsSource } from "../src/lib/article/article-tags.svelte";
import {
  ArticleTranslation,
  type ArticleTranslationSource,
} from "../src/lib/article/article-translation.svelte";

/**
 * 記事の画面（components/ArticleView.svelte）と同じ順と同じ effect で、翻訳とタグのコントローラーを
 * つなぐ。部品と同じく、記事を替える effect で open を呼んで、一覧にある記事をすぐ出し、そのあと翻訳の
 * connect、タグの connect の順で effect を作る。記事の読み直し（同期で届いた、など）は show で出す。
 * ArticleView.svelte のこれらの effect を足すか並べ替えたら、ここも直す
 */
export class ArticleViewLike {
  articleId = $state<string | null>(null);
  /** 出している記事（ArticleView の article） */
  article = $state<Article | null>(null);
  online = $state(true);
  /** 手元のタグか記事のタグが変わるたびに替わる値（reader.tagsVersion） */
  tagsVersion = $state(0);
  /** 次に開く記事は、戻る・進むで来て、前に原文を出していた（router.takeArticle の original） */
  enteredOriginal = false;
  readonly translation: ArticleTranslation;
  readonly tags: ArticleTags;
  /** 原文の本文を取り始めた記事（順に） */
  readonly originalNeeded: string[] = [];
  /** 訳文と原文を切り替えた回数（履歴に書いてもらう知らせ） */
  viewChanges = 0;
  readonly destroy: () => void;

  constructor(
    source: ArticleTranslationSource & ArticleTagsSource,
    /** 一覧にある記事（記事を替えたら、手元の DB を待たずにすぐ出す） */
    listed: (id: string) => Article | null,
  ) {
    this.translation = new ArticleTranslation(
      { client: source },
      {
        articleId: () => this.articleId,
        article: () => this.article,
        online: () => this.online,
        originalNeeded: (id) => this.originalNeeded.push(id),
        viewChanged: () => {
          this.viewChanges += 1;
        },
      },
    );
    this.tags = new ArticleTags(
      { client: source },
      {
        articleId: () => this.articleId,
        shownId: () => this.article?.id ?? null,
        version: () => this.tagsVersion,
      },
    );
    this.destroy = $effect.root(() => {
      // 記事を替えた
      $effect(() => {
        const id = this.articleId;
        untrack(() => {
          this.translation.open();
          this.tags.open();
          if (id === null) {
            this.article = null;
            return;
          }
          // 一覧にある記事は、手元の DB を待たずにすぐ出す。一覧になければ、読み終えるまで前の記事を残す
          const found = listed(id);
          if (found !== null) this.article = found;
          // 戻る・進むで来たときは、前に出していた方（訳文か原文）に戻す
          this.translation.showOriginal = this.enteredOriginal;
        });
      });
      this.translation.connect();
      this.tags.connect();
    });
  }

  /** 記事を読み直した（手元の DB の答えが届いた） */
  show(article: Article): void {
    if (article.id === this.articleId) this.article = article;
  }
}
