import { tick, untrack } from "svelte";

/** PDF の読書位置（何ページ目かと、その中の割合。docs/decisions/pdf.md の 8） */
export interface PdfPosition {
  page: number;
  offset: number;
}

/** 開いた記事に戻す位置（読み込み直したときや、戻る・進むで来たとき。router.takeArticle の答え） */
export interface EnteredPosition {
  top: number;
  pdf?: PdfPosition;
}

/** 記事の画面（ArticleView.svelte）から受け取る、いまの状態と、位置を読む・動かす先 */
export interface ReadingPositionView {
  /** 開いている記事 */
  articleId(): string | null;
  /**
   * 本文の高さが決まった：記事を出していて、訳文と原文のどちらを出すかとタグを読み終え、本文を確かめ・
   * 取り終えた（取れなかったら要約）。PDF はページの枠ができた（出せなければ、落とした本文）
   */
  settled(): boolean;
  /** PDF を出している（原文の側で PDF を選んだ） */
  pdfShown(): boolean;
  /** PDF のページを描き終えた */
  pdfReady(): boolean;
  /** いま見ている位置（px。狭い画面はページ、広い画面は欄） */
  scrollTop(): number;
  /** top（px）まで動かす */
  scrollTo(top: number): void;
  /** PDF のいま見ている位置。PDF の部品がまだなければ null */
  pdfPosition(): PdfPosition | null;
  /** PDF の位置 pdf までの距離（px）。PDF の部品がまだなければ null */
  pdfDistance(pdf: PdfPosition): number | null;
}

/**
 * 記事の画面（ArticleView.svelte）の読書位置（docs/decisions/ui.md の 1、docs/decisions/pdf.md の 8）。
 * 記事は先頭から出し、読み込み直したときや戻る・進むで来たときは、本文の高さが決まってから、前に見ていた
 * 位置に戻す。位置を覚えるのは lib/reader/reader-list.svelte.ts（ReaderList）で、ここは今の位置を答える（scrollTop、pdfPosition）。
 *
 * - 記事を替えたら、呼ぶ側が必ず open を呼ぶ。戻す位置を入れ替え、先頭に戻し、決まった印（positioned）を
 *   外す。前の記事で戻すのを待っていた位置は、新しい記事に書かない（戻す直前に、記事が替わっていないかを
 *   確かめる）
 * - 読み始めていたら（先頭から動いていたら）、戻さない
 * - PDF は、ページの枠ができてから、何ページ目かとその中の割合で戻す。PDF を出さなかったら、px で戻す
 * - 戻し方は、connect で作る effect が持つ。部品の初期化の中で呼ぶ（effect の順は、部品のほかの effect
 *   との間で意味を持つ。出す訳文を決める effect のあとに作る）
 */
export class ReadingPosition {
  /**
   * 読書位置が決まった（戻し終えた、戻すものがなかった）。決まるまでは、X の投稿を読み込まない
   * （ArticleEmbeds。替わる前の本文で読み込んだ枠は、作り直しになるため）
   */
  positioned = $state(false);
  readonly #view: ReadingPositionView;
  /** 本文の高さが決まったら戻す、前に見ていた位置（px） */
  #top: number | null = null;
  /** PDF を出したら戻す、前に見ていた位置 */
  #pdf: PdfPosition | null = null;

  constructor(view: ReadingPositionView) {
    this.#view = view;
  }

  /**
   * 記事を替えた。記事は先頭から出し、entered があれば（読み込み直したとき、戻る・進むで来たとき）、
   * 本文が出てからそこに戻す。記事を閉じたとき（null）は、先頭に戻さない
   */
  open(articleId: string | null, entered: EnteredPosition | null): void {
    this.positioned = false;
    this.#top = null;
    this.#pdf = null;
    if (articleId === null) return;
    // 狭い画面では、ページ全体を動かしている
    this.#view.scrollTo(0);
    this.#top = entered?.top ?? null;
    this.#pdf = entered?.pdf ?? null;
  }

  /** 本文が出たら位置を戻す effect を作る。部品の初期化の中で（$effect を書ける所で）呼ぶ */
  connect(): void {
    $effect(() => {
      if (!this.#view.settled()) return;
      untrack(() => this.#restore());
    });
  }

  /** いま見ている位置（px） */
  scrollTop(): number {
    return this.#view.scrollTop();
  }

  /** PDF を出していれば、読書位置（何ページ目かと、その中の割合。pdf.md の 8）。位置と一緒に履歴に覚える */
  pdfPosition(): PdfPosition | null {
    return this.#view.pdfShown() && this.#view.pdfReady() ? this.#view.pdfPosition() : null;
  }

  #restore(): void {
    const top = this.#top;
    const pdf = this.#view.pdfShown() ? this.#pdf : null;
    this.#top = null;
    this.#pdf = null;
    if (top === null) {
      this.positioned = true;
      return;
    }
    const id = this.#view.articleId();
    void tick().then(() => {
      // 待っている間に別の記事に替えた。前の記事の位置を、新しい記事に書かない
      if (this.#view.articleId() !== id) return;
      // 読み始めていたら、戻さない
      if (this.#view.scrollTop() === 0) {
        const distance = pdf === null ? null : this.#view.pdfDistance(pdf);
        this.#view.scrollTo(distance === null ? top : distance);
      }
      this.positioned = true;
    });
  }
}
