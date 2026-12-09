import type { ArticleContent, TranslatedContent } from "@sendo-reader/core";

/**
 * 訳した本文の様子（docs/decisions/translation.md の 3、8、9）。開いた訳文の訳した時刻のもの。
 * - checking：手元を確かめている（すぐ終わる）
 * - loading：手元になく、sendo から取っている（訳した要約を出す）
 * - ready：訳した本文を出す
 * - none：sendo が本文を訳さなかった（原文の本文を出す）。開いていないときもこれ
 * - waiting：sendo の訳文が替わっていた（同期で新しい訳した時刻が届くまで、訳した要約を出す）
 * - unavailable：取れなかった（オフラインなど。訳した要約を出し、つながったら取り直す）
 */
export type TranslatedState = "checking" | "loading" | "ready" | "none" | "waiting" | "unavailable";

/** 訳した本文を読む先（reader.client） */
export interface TranslatedContentSource {
  getTranslatedContent(articleId: string, translatedAt: number): Promise<TranslatedContent>;
  fetchTranslatedContent(articleId: string, translatedAt: number): Promise<TranslatedContent>;
}

/**
 * 記事の画面（ArticleView.svelte）の、訳した本文の読み込み。手元を先に読み、なければ sendo から取る。
 *
 * - 読み直す（load）・外す（clear）と、前の読み込みの答えは使わない。答えがどの記事のものかは見ないので、
 *   記事を替えたら、呼ぶ側が必ず clear か load を呼ぶ
 * - 取れなかったら unavailable にし、つながったら（reconnected）取り直す。取り直すのは、つながった知らせ
 *   1 回につき 1 回だけで、時間をおいて繰り返さない
 * - 取っている間（checking・loading）につながったら、その読み込みが取れなかったときに、まだつながって
 *   いればすぐ取り直す（つながった知らせは、取れなかったと分かる前に来るので、捨てると次につながるまで
 *   取り直さない）。つながっていなければ取りに行かず、次につながったときに取り直す
 */
export class TranslatedContentLoader {
  content = $state<ArticleContent | null>(null);
  state = $state<TranslatedState>("none");

  readonly #source: TranslatedContentSource;
  readonly #online: () => boolean;
  /** 始めた読み込みの数（前の読み込みの答えを使わないため） */
  #request = 0;
  /** 読んでいる・読んだ訳した本文（記事と訳した時刻） */
  #target: { articleId: string; translatedAt: number } | null = null;
  /** 取っている間につながった読み込みの番号 */
  #reconnectedDuring = 0;

  constructor(source: TranslatedContentSource, online: () => boolean = () => navigator.onLine) {
    this.#source = source;
    this.#online = online;
  }

  /** 訳した本文を読む（読み直す） */
  async load(articleId: string, translatedAt: number): Promise<void> {
    const request = ++this.#request;
    const current = () => request === this.#request;
    this.#target = { articleId, translatedAt };
    this.content = null;
    this.state = "checking";
    try {
      // まず手元だけを読む（ネットワークを待たない）
      const local = await this.#source.getTranslatedContent(articleId, translatedAt);
      if (!current()) return;
      if (local.status === "missing") {
        this.state = "loading";
        const fetched = await this.#source.fetchTranslatedContent(articleId, translatedAt);
        if (!current()) return;
        this.#show(fetched);
      } else {
        this.#show(local);
      }
    } catch {
      if (!current()) return;
      if (this.#reconnectedDuring === request && this.#online()) {
        void this.load(articleId, translatedAt);
        return;
      }
      this.state = "unavailable";
    }
  }

  /** 訳文を開いていない（記事を替えた、訳文のない記事）。読んでいる途中の答えは使わない */
  clear(): void {
    this.#request += 1;
    this.#target = null;
    this.content = null;
    this.state = "none";
  }

  /** 取れなかったなら、取り直す（つながっていなければ取りに行かない） */
  retry(): void {
    if (this.state === "unavailable" && this.#target !== null && this.#online()) {
      void this.load(this.#target.articleId, this.#target.translatedAt);
    }
  }

  /** つながった。取れなかったなら取り直し、取っている間なら、取れなかったときに取り直す */
  reconnected(): void {
    if (this.state === "checking" || this.state === "loading") {
      this.#reconnectedDuring = this.#request;
      return;
    }
    this.retry();
  }

  #show(result: TranslatedContent): void {
    this.content = result.status === "ready" ? result.content : null;
    this.state =
      result.status === "ready" ? "ready" : result.status === "none" ? "none" : "waiting";
  }
}
