import type { ArticleContent, LocalArticleContent } from "@sendo-reader/core";
import { untrack } from "svelte";
import type { ArticlePdf } from "./article-pdf.svelte";

/**
 * 原文の本文の様子（sendo の docs/decisions/content.md）。
 * - checking：手元を確かめている（すぐ終わる。本文のある記事では、要約を一瞬出さないよう待つ）
 * - ready：本文を出す
 * - loading：手元になく、sendo から取っている（取れるまで、要約を出しておく）
 * - unavailable：取れなかった（オフラインなど）。要約を出し、つながったら読めると伝える
 * - none：本文のない記事。要約を出す
 */
export type ContentState = "checking" | "ready" | "loading" | "unavailable" | "none";

/** 本文を読む先（reader.client） */
export interface ArticleContentSource {
  getArticleContent(articleId: string, source?: "feed" | "page"): Promise<LocalArticleContent>;
  fetchArticleContent(articleId: string, source?: "feed" | "page"): Promise<ArticleContent | null>;
  /** 手元を消した（ログアウトなど）知らせ。外す関数を返す */
  onCleared(listener: () => void): () => void;
}

/** 記事の画面から受け取る、いまの状態 */
export interface ArticleContentView {
  /** 開いている記事 */
  articleId(): string | null;
  /** 元の記事へのリンクにできる URL がある（全文は元のページから抜くので、なければ取らない） */
  hasLink(): boolean;
  /** 訳した本文の側を出している（その間は、全文も PDF も取らない。docs/decisions/translation.md の 9） */
  translatedBody(): boolean;
  /** つながっている（navigator.onLine） */
  online(): boolean;
}

/**
 * 記事の画面（ArticleView.svelte）の、原文の本文。手元の本文・要約を先に出し、そのあと元ページの全文を
 * 一度だけ自動で取る。PDF の記事（docs/decisions/pdf.md）では、全文の代わりに PDF を出す（ArticlePdf）。
 *
 * - 記事を替えたら（open）、前の記事の答えは使わない（番号と、開いている記事で見分ける）
 * - 取っている間や失敗したときも、今読んでいる本文・要約を残す
 * - 自動で取りにいった全文が届かなかったら（オフラインなど）、知らせは出さず、つながったら
 *   （reconnected）取り直す。取れなかった本文も、つながったら取り直す
 * - PDF は、全文が PDF の記事の印を持ち、原文の側を出している間だけ取る。出せないときは抜いた文字の
 *   全文に落とし、抜いた文字も空なら、フィード本文か要約に落とす（決定の 1）
 * - 自動の取得と PDF の取得・落とし方は、connect で作る effect が決める。部品の初期化の中で呼ぶ
 */
export class ArticleContentController<View> {
  content = $state<ArticleContent | null>(null);
  state = $state<ContentState>("none");
  /** 全文が手元にある（書き出せる） */
  hasPageContent = $state(false);
  pageLoading = $state(false);
  pageNote = $state<string | null>(null);

  readonly pdf: ArticlePdf<View>;

  /** PDF を出す（取っている間と、描く準備をしている間も含む） */
  readonly pdfShown = $derived.by(
    () =>
      !this.#view.translatedBody() &&
      this.state === "ready" &&
      this.content?.pdf === true &&
      !this.pdf.text &&
      this.pdf.failed === null,
  );

  /** 本文を確かめている・取っている間（高さが決まらない。PDF は、ページの枠ができるまで） */
  readonly pending = $derived.by(
    () =>
      this.state === "checking" ||
      this.state === "loading" ||
      this.pageLoading ||
      (this.pdfShown && !this.pdf.ready),
  );

  readonly #source: ArticleContentSource;
  readonly #view: ArticleContentView;
  #preferFullText = $state(true);
  #pageAttempted = $state(false);
  /** 始めた読み込みの数（前の読み込みの答えを使わないため） */
  #request = 0;
  /** 自動で取りにいった全文が届かなかった（つながったら取り直す） */
  #autoPageFailed = false;

  /** 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs） */
  constructor(
    reader: { readonly client: ArticleContentSource },
    pdf: ArticlePdf<View>,
    view: ArticleContentView,
  ) {
    this.#source = reader.client;
    this.pdf = pdf;
    this.#view = view;
  }

  /** 自動の取得と PDF を決める effect を作る。部品の初期化の中で（$effect を書ける所で）呼ぶ */
  connect(): void {
    // PDF を出すなら取る
    $effect(() => {
      const id = this.#view.articleId();
      if (!this.pdfShown || id === null || this.pdf.bytes !== null) return;
      untrack(() => this.pdf.ensure(id));
    });

    $effect(() => this.#source.onCleared(() => this.pdf.clear()));

    // PDF を外したら（抜いた文字や訳文に切り替えた）、出し直すときはページの枠ができるのを待ち直す
    $effect(() => {
      if (!this.pdfShown) this.pdf.ready = false;
    });

    // 抜いた文字が空の PDF の記事で PDF を出せないときは、全文のない記事と同じに出す（決定の 1）
    $effect(() => {
      const id = this.#view.articleId();
      if (
        id === null ||
        this.#view.translatedBody() ||
        this.pdfShown ||
        this.content?.pdf !== true ||
        this.content.nodes.length > 0
      )
        return;
      untrack(() => {
        this.pdf.linkNote = true;
        void this.load(id, true);
      });
    });

    // 手元の本文・要約を先に出し、そのあと開いた記事の全文を一度だけ自動で取る
    $effect(() => {
      const id = this.#view.articleId();
      if (
        id === null ||
        !this.#view.hasLink() ||
        // 訳した本文を出している間は、全文を取らない（原文に切り替えたら取る。決定の 9）
        this.#view.translatedBody() ||
        !this.#preferFullText ||
        this.hasPageContent ||
        this.#pageAttempted ||
        this.state === "checking" ||
        this.state === "loading" ||
        // フィード本文が届かなくても、オンラインなら別の取得先から全文を取れることがある
        (this.state === "unavailable" && !this.#view.online())
      )
        return;
      untrack(() => void this.loadFullText(id, true));
    });
  }

  /** 記事を替えた。前の記事の本文と PDF を捨て、読み込みの答えを使わない */
  open(articleId: string | null): void {
    this.#request += 1;
    this.content = null;
    this.state = articleId === null ? "none" : "checking";
    this.pageLoading = false;
    this.pageNote = null;
    this.hasPageContent = false;
    this.#preferFullText = true;
    this.#pageAttempted = false;
    this.#autoPageFailed = false;
    this.pdf.discard();
  }

  /** 部品を外した。持っている PDF を捨てる */
  destroy(): void {
    this.pdf.discard();
  }

  /**
   * 本文を読む。手元の全文があればそれ、なければ手元の本文、それもなければ sendo から取る。feedOnly は、
   * 全文を使わずフィード本文を出す（Show feed content）
   */
  async load(articleId: string, feedOnly = false): Promise<void> {
    if (feedOnly) this.#preferFullText = false;
    const request = ++this.#request;
    const current = () => articleId === this.#view.articleId() && request === this.#request;
    this.pageLoading = false;
    this.pageNote = null;
    try {
      // 一度取得した全文は、hasContent によらず、オフラインでも出す
      if (!feedOnly) {
        const page = await this.#source.getArticleContent(articleId, "page");
        if (!current()) return;
        if (page.status === "ready") {
          this.hasPageContent = true;
          this.content = page.content;
          this.state = "ready";
          return;
        }
      }
      // まず手元だけを読む（ネットワークを待たない）
      const local = await this.#source.getArticleContent(articleId);
      if (!current()) return;
      if (local.status === "ready") {
        this.content = local.content;
        this.state = "ready";
        return;
      }
      if (local.status === "none") {
        this.content = null;
        this.state = "none";
        return;
      }
      this.content = null;
      this.state = "loading";
      const fetched = await this.#source.fetchArticleContent(articleId);
      if (!current()) return;
      this.content = fetched;
      this.state = fetched === null ? "none" : "ready";
    } catch {
      if (current()) {
        this.content = null;
        this.state = "unavailable";
      }
    }
  }

  /**
   * 元ページの全文を取る。取っている間や失敗したときも、今読んでいる本文・要約を残す。
   * automatic は、開いたときの自動の取得（届かなくても知らせない）
   */
  async loadFullText(articleId: string, automatic = false): Promise<void> {
    this.#autoPageFailed = false;
    this.#preferFullText = true;
    this.#pageAttempted = true;
    const request = ++this.#request;
    const current = () => articleId === this.#view.articleId() && request === this.#request;
    this.pageLoading = true;
    this.pageNote = null;
    try {
      const fetched = await this.#source.fetchArticleContent(articleId, "page");
      if (!current()) return;
      if (fetched === null) {
        this.pageNote = "全文を取得できませんでした。元の記事で続きを読めます。";
      } else {
        this.hasPageContent = true;
        this.content = fetched;
        this.state = "ready";
      }
    } catch {
      if (!current()) return;
      if (automatic) this.#autoPageFailed = true;
      else this.pageNote = "全文を取得できませんでした。接続を確かめて、もう一度お試しください。";
    } finally {
      if (current()) this.pageLoading = false;
    }
  }

  /** フィード本文か全文に切り替える（More actions の Show feed content と Show full text） */
  show(source: "feed" | "page"): void {
    const id = this.#view.articleId();
    if (id === null) return;
    if (source === "feed") void this.load(id, true);
    else {
      // 全文に戻したら、PDF をもう一度出してみる
      this.pdf.retry();
      void this.loadFullText(id);
    }
  }

  /** つながった。取れなかった本文・自動で取れなかった全文・届かなかった PDF を取り直す */
  reconnected(): void {
    const id = this.#view.articleId();
    if (id === null) return;
    // 届かなくて出せなかった PDF を取り直す（フィード本文か要約に落としていたら、全文から出し直す）
    if (this.pdf.reconnected() && this.pdf.linkNote && !this.pageLoading) {
      this.pdf.linkNote = false;
      void this.loadFullText(id);
    }
    if (this.pageLoading) return;
    if (this.state === "unavailable") {
      // 要約を残してフィード本文を取り直し、そのあとで全文の自動取得を再開する
      this.state = "loading";
      void this.load(id);
    }
    if (this.#autoPageFailed) {
      // もう一度、自動で取らせる
      this.#autoPageFailed = false;
      this.#pageAttempted = false;
    }
  }
}
