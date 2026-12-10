import { ApiError } from "@sendo-reader/core";

/** PDF を出せなかった。network は、つながったら取り直す */
export type PdfFailure = "network" | "other";

/** PDF を取る先と、描く部品を読み込む先 */
export interface ArticlePdfSource<View> {
  /** 記事の PDF を sendo から取る（createArticlePdfApi の fetch）。取れなければ null */
  fetch(articleId: string, signal: AbortSignal): Promise<Uint8Array | null>;
  /** PDF を描く部品（PdfView.svelte。PDF.js と一緒に、出すときだけ読み込む） */
  loadView(): Promise<View>;
}

/**
 * 記事の画面（ArticleView.svelte）の、PDF の記事の PDF（docs/decisions/pdf.md）。取る・捨てる・抜いた文字との
 * 切り替えの状態を持つ。いつ取るか（出すか）は、本文と合わせて ArticleContentController が決める。
 *
 * - 取った PDF は、記事を出している間だけメモリーに持つ。記事を替えたとき（discard）、ログアウトなどで
 *   手元を消したとき（clear）に捨てる。取っている途中の PDF は、届いても使わない（決定の 3）
 * - 取れなかったら failed にする。届かなかった（オフライン）ときは network にし、つながったら
 *   （reconnected）取り直せるようにする
 * - 手元やキャッシュには置かない（決定の 3）
 */
export class ArticlePdf<View> {
  /** 抜いた文字の表示に切り替えた（More actions） */
  text = $state(false);
  failed = $state<PdfFailure | null>(null);
  bytes = $state.raw<Uint8Array | null>(null);
  view = $state.raw<View | null>(null);
  /** ページの枠ができた（読書位置を戻せる、どこまで読んだかを測れる） */
  ready = $state(false);
  /** 抜いた文字が空の PDF の記事で PDF を出せず、フィード本文か要約に落とした */
  linkNote = $state(false);

  readonly #source: ArticlePdfSource<View>;
  readonly #online: () => boolean;
  /** 始めた取得の数（捨てたあとに届いた PDF を使わないため） */
  #request = 0;
  #abort: AbortController | null = null;

  constructor(source: ArticlePdfSource<View>, online: () => boolean = () => navigator.onLine) {
    this.#source = source;
    this.#online = online;
  }

  /** まだ持っておらず、取ってもいなければ、記事の PDF を取る */
  ensure(articleId: string): void {
    if (this.bytes !== null || this.#abort !== null) return;
    void this.#load(articleId);
  }

  async #load(articleId: string): Promise<void> {
    const request = ++this.#request;
    const controller = new AbortController();
    this.#abort = controller;
    try {
      const [view, bytes] = await Promise.all([
        this.#source.loadView(),
        this.#source.fetch(articleId, controller.signal),
      ]);
      if (request !== this.#request) return;
      if (bytes === null) {
        this.failed = "other";
        return;
      }
      this.view = view;
      this.bytes = bytes;
    } catch (error) {
      if (request !== this.#request) return;
      // オフラインでは、PdfView を読み込めなかったときも、つながったら取り直す
      const network = (error instanceof ApiError && error.kind === "network") || !this.#online();
      this.failed = network ? "network" : "other";
    } finally {
      if (this.#abort === controller) this.#abort = null;
    }
  }

  /** 持っている PDF と描いたページを捨てる。取っている途中の PDF は、届いても使わない */
  discard(): void {
    this.#request += 1;
    this.#abort?.abort();
    this.#abort = null;
    this.bytes = null;
    this.ready = false;
    this.failed = null;
    this.text = false;
    this.linkNote = false;
  }

  /** 手元を消した（ログアウトなど）。捨てて、出している記事の PDF を取り直さない */
  clear(): void {
    this.discard();
    this.failed = "other";
  }

  /** PdfView が描けなかった */
  viewFailed(): void {
    this.ready = false;
    this.failed = "other";
  }

  /** 全文に戻した（Show full text）。PDF をもう一度出してみる */
  retry(): void {
    this.failed = null;
    this.text = false;
    this.linkNote = false;
  }

  /** つながった。届かなくて出せなかったなら、取り直せるようにして true を返す */
  reconnected(): boolean {
    if (this.failed !== "network") return false;
    this.failed = null;
    return true;
  }
}
