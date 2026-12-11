import type { Article, TranslatedContent } from "@sendo-reader/core";
import { untrack } from "svelte";
import { describeTranslationError } from "../errors";
import { TranslatedContentLoader } from "./translated-content.svelte";

/** 訳文を読む先と、翻訳を頼む先（reader.client） */
export interface ArticleTranslationSource {
  getTranslatedContent(articleId: string, translatedAt: number): Promise<TranslatedContent>;
  fetchTranslatedContent(articleId: string, translatedAt: number): Promise<TranslatedContent>;
  requestTranslation(articleId: string, options?: { retranslation?: boolean }): Promise<void>;
}

/** 記事の画面から受け取る、いまの状態と知らせる先 */
export interface ArticleTranslationView {
  /** 開いている記事 */
  articleId(): string | null;
  /** 出している記事（開いている記事と違うこともある。読み直しを待っている間など） */
  article(): Article | null;
  /** つながっている（navigator.onLine）。オフラインのときは頼めない（sendo に届かないとできない操作） */
  online(): boolean;
  /** 原文の本文が要るようになった（記事ごとに 1 度）。訳文のある記事を開いただけでは呼ばない（決定の 9） */
  originalNeeded(articleId: string): void;
  /** 訳文と原文を切り替えた（履歴の項目に書いてもらう） */
  viewChanged(): void;
}

/** 開いたときの訳文（訳した時刻が届いている記事だけ） */
export interface OpenedTranslation {
  title: string | null;
  summary: string | null;
  translatedAt: number;
}

/**
 * 記事の画面（ArticleView.svelte）の翻訳（docs/decisions/translation.md）。開いたときの訳文を決め、訳した
 * 本文を読み、その場の翻訳と訳し直しを頼み、訳文と原文を切り替える。
 *
 * - 出す訳文は、開いたときに決める（決定の 3）。開いている間に訳文が届いたり替わったりしても、出している
 *   見出しを替えない。替えるのは、訳した本文を待っている間と、この端末で頼んだものが届いたときだけ
 * - 頼んでいる間に記事を替えたら（open）、前の記事の答え（受け付けられた、頼めなかった理由）は出さない。
 *   頼んでいる記事は記事ごとに覚え、ほかの記事の Translate は止めない
 * - 記事を替えたら、呼ぶ側が必ず open を呼ぶ。開いた訳文、頼んだ印、理由、確かめの窓を捨てる
 * - 決め方は、connect で作る effect が持つ。部品の初期化の中で呼ぶ（effect の順は、部品の
 *   ほかの effect との間で意味を持つので、部品の、もとの effect があった位置で呼ぶ）
 */
export class ArticleTranslation {
  /** 開いたときの訳文。訳文のない記事は null */
  opened = $state<OpenedTranslation | null>(null);
  /** 訳文ではなく原文を出している */
  showOriginal = $state(false);
  /** 頼めなかった理由（日本語の文） */
  error = $state<string | null>(null);
  /** 訳し直しの確かめの窓（記事を替えたら閉じる。確かめたのと別の記事を訳し直さない） */
  confirmOpen = $state(false);
  /** 訳した本文（opened の訳した時刻のもの。決定の 3、8、9） */
  readonly content: TranslatedContentLoader;

  /** 訳文を出していて、訳した本文の側で本文を出す（本文を訳さなかった記事では、原文の本文を出す） */
  readonly body = $derived.by(
    () => this.opened !== null && !this.showOriginal && this.content.state !== "none",
  );

  /** 開いている記事を、頼んで sendo の返事を待っている */
  readonly translating = $derived.by(() => {
    const id = this.#view.articleId();
    return id !== null && this.#translatingIds.includes(id);
  });

  /**
   * その場の翻訳を頼める（訳文がない。決定の 4）。頼んだ印のある間は、core が状態を translating にして
   * 返すので出ない。印が外れたら（1 分）、届いた状態でまた出す
   */
  readonly canTranslate = $derived.by(() => {
    const translation = this.#view.article()?.translation;
    return (
      translation != null &&
      (translation.status === "queued" || translation.status === "untranslated")
    );
  });

  /**
   * 品質優先の段階で訳し直してもらえる（訳文があり、まだ訳し直していない。決定の 5）。頼んだ印のある
   * 間は、core が状態を translating にして返すので出ない
   */
  readonly canRetranslate = $derived.by(() => {
    const translation = this.#view.article()?.translation;
    return translation != null && translation.status === "translated" && !translation.retranslated;
  });

  /** 見出しに出すタイトル。訳文を出していて訳したタイトルがあれば、それ */
  readonly heading = $derived.by(() => {
    const article = this.#view.article();
    if (article === null) return null;
    return !this.showOriginal && this.opened?.title ? this.opened.title : article.title;
  });

  readonly #source: ArticleTranslationSource;
  readonly #view: ArticleTranslationView;
  /** opened を決めた記事 */
  #openedFor = $state<string | null>(null);
  /** この記事で、原文の本文を取り始めた */
  #originalStarted = false;
  /**
   * この記事をこの端末で訳してもらうよう頼んだ（頼んだ記事として core が覚えている）のを見た。何を
   * 頼んだか（その場の翻訳か訳し直しか）。頼んだものが届いたら、開いていても訳文に替える（決定の 3）。
   * 替えたら、訳せなかったら、core が忘れたら下ろし、あとで届くほかの人の訳文では替えない
   */
  #requested: "translate" | "retranslate" | null = null;
  /** 頼んで、sendo の返事を待っている記事 */
  #translatingIds = $state<string[]>([]);

  /** 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs） */
  constructor(reader: { readonly client: ArticleTranslationSource }, view: ArticleTranslationView) {
    const source = reader.client;
    this.#source = source;
    this.#view = view;
    // つながったかは navigator.onLine で見る（つながった知らせは、部品の online の状態より先に届く）
    this.content = new TranslatedContentLoader(source);
  }

  /** 開いた記事の訳文を決めた（読書位置を戻すのは、これを待つ） */
  decided(articleId: string | null): boolean {
    return articleId !== null && this.#openedFor === articleId;
  }

  /** 原文を出しているか。位置と一緒に、履歴の項目に覚える */
  showingOriginal(): boolean {
    return this.opened !== null && this.showOriginal;
  }

  /** 訳文を決める effect を作る。部品の初期化の中で（$effect を書ける所で）呼ぶ */
  connect(): void {
    // 開いた記事が出たら、出す訳文を決める
    $effect(() => {
      const current = this.#view.article();
      const id = this.#view.articleId();
      if (current === null || current.id !== id || this.#openedFor === id) return;
      untrack(() => {
        this.#openedFor = id;
        this.#open(id, current.translation);
      });
    });

    // 原文の本文が要るようになったら（訳文のない記事、原文に切り替えた、本文を訳さなかった）、取り始める
    $effect(() => {
      const id = this.#view.articleId();
      if (id === null || this.#openedFor !== id || this.body) return;
      untrack(() => {
        if (this.#originalStarted) return;
        this.#originalStarted = true;
        this.#view.originalNeeded(id);
      });
    });

    // 訳した要約を出して訳した本文を待っている間に、訳文が届いたり替わったりしたら、その訳文に替える
    // （決定の 3。本文を出している間は替えない）
    $effect(() => {
      const current = this.#view.article();
      const opened = this.opened;
      if (current === null || current.id !== this.#view.articleId() || opened === null) return;
      if (!this.body || this.content.state === "ready") return;
      const translatedAt = current.translation?.translatedAt ?? null;
      if (translatedAt === null || translatedAt === opened.translatedAt) return;
      untrack(() => this.#open(current.id, current.translation));
    });

    // 頼んだものが届いたら、開いていても訳文に替える
    $effect(() => {
      const current = this.#view.article();
      if (current === null || current.id !== this.#view.articleId()) return;
      untrack(() => this.#arrived(current));
    });
  }

  /** 記事を替えた。開いた訳文、頼んだ印、理由、確かめの窓を捨て、前の読み込みの答えを使わない */
  open(): void {
    this.opened = null;
    this.#openedFor = null;
    this.content.clear();
    this.#originalStarted = false;
    this.showOriginal = false;
    this.#requested = null;
    this.confirmOpen = false;
    this.error = null;
  }

  /** つながった。取れなかった訳した本文を取り直す（原文を出している間も。訳文に戻したときのため） */
  reconnected(): void {
    this.content.reconnected();
  }

  /** その場で訳してもらう（Translate と t） */
  async translate(): Promise<void> {
    const id = this.#view.articleId();
    if (id === null || !this.canTranslate || this.translating || !this.#view.online()) return;
    await this.#request(id, "translate");
  }

  /**
   * 品質優先の段階で訳し直してもらう（確かめの窓で選んだとき）。訳し直した訳文は、同じ元記事のほかの
   * 記事も含めて全員分を置き換える（決定の 5、6）
   */
  async retranslate(): Promise<void> {
    this.confirmOpen = false;
    const id = this.#view.articleId();
    if (id === null || !this.canRetranslate || this.translating || !this.#view.online()) return;
    await this.#request(id, "retranslate");
  }

  /**
   * 訳文と原文を切り替える（More actions と t）。訳文がなく Translate を出している記事では、Translate と
   * 同じ（決定の 7）。切り替えたら true
   */
  toggle(): boolean {
    if (this.opened === null) {
      void this.translate();
      return false;
    }
    this.showOriginal = !this.showOriginal;
    // 訳文に戻したとき、訳した本文が取れていなければ取り直す（オフラインのときは、つながったら
    // 取り直すので、ここでは取らない）
    if (!this.showOriginal) this.content.retry();
    this.#view.viewChanged();
    return true;
  }

  async #request(id: string, kind: "translate" | "retranslate"): Promise<void> {
    this.#translatingIds = [...this.#translatingIds, id];
    this.error = null;
    try {
      await this.#source.requestTranslation(
        id,
        kind === "retranslate" ? { retranslation: true } : undefined,
      );
      // 受け付けられた。訳文がすぐ届いて、core が頼んだ記事を忘れたあとに読み直しても、このタブで
      // 頼んだ記事として訳文に替える（頼んだ印を読めるかどうかに頼らない）
      if (this.#view.articleId() === id) this.#requested = kind;
    } catch (error) {
      if (this.#view.articleId() === id) this.error = describeTranslationError(error);
    } finally {
      this.#translatingIds = this.#translatingIds.filter((other) => other !== id);
    }
  }

  /** 出す訳文を決め、その訳した本文を読む。訳した時刻のない記事は、訳文なし（原文の本文を出す） */
  #open(id: string, translation: Article["translation"]): void {
    if (translation == null || translation.translatedAt === null) {
      this.opened = null;
      this.content.clear();
      return;
    }
    this.opened = {
      title: translation.title,
      summary: translation.summary,
      translatedAt: translation.translatedAt,
    };
    void this.content.load(id, translation.translatedAt);
  }

  /** 読み直した記事の、頼んだ印と訳文を見る。頼んだものが届いて、まだ出していなければ替える */
  #arrived(current: Article): void {
    const translation = current.translation;
    if (current.translationRequest === "requested") {
      // ほかのタブで頼んだときも、この端末で頼んだものとして扱う。訳文の時刻があるのは訳し直し
      this.#requested ??= translation?.translatedAt == null ? "translate" : "retranslate";
    } else if (current.translationRequest === "failed" || translation == null) {
      this.#requested = null;
    } else if (this.#requested === "translate" && translation.translatedAt === null) {
      // core が忘れた（1 時間）
      this.#requested = null;
    } else if (this.#requested === "retranslate" && !translation.retranslated) {
      // core が忘れた（訳せなかった、1 時間、代表のタブが替わった）。そこからは届いた状態で出す
      this.#requested = null;
    }
    if (this.#requested === null || translation == null || translation.translatedAt === null)
      return;
    if (this.#requested === "retranslate" && !translation.retranslated) return;
    // 頼んだものが届いた。まだ出していなければ替える
    this.#requested = null;
    if (this.opened?.translatedAt === translation.translatedAt) return;
    this.showOriginal = false;
    this.#open(current.id, translation);
    this.#view.viewChanged();
  }
}
