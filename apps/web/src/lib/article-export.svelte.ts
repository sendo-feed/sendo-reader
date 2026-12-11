import type { Article, ArticleContent, LocalArticleContent } from "@sendo-reader/core";
import type { ExportFormat } from "@sendo-reader/core/export";

export type { ExportFormat };

/** 書き出す全文を読む先（reader.client） */
export interface ArticleExportSource {
  getArticleContent(articleId: string, source: "page"): Promise<LocalArticleContent>;
}

/** 書き出しの部品（使うときだけ読む。最初の JS に入れない） */
export interface ExportTools {
  exportArticle: typeof import("@sendo-reader/core/export").exportArticle;
  fetchImageAsDataUrl: typeof import("@sendo-reader/core/export").fetchImageAsDataUrl;
  downloadText: typeof import("./download").downloadText;
}

/** 押したときに出しているもの */
export interface ExportRequest {
  article: Article;
  /** 見出しと同じタイトル（訳文を出していれば訳したタイトル） */
  title: string | null;
  /** フィードの名前 */
  feedTitle: string;
  /** 訳した本文を出していれば、その木。原文を出していれば null（全文を書き出す） */
  translatedNodes: ArticleContent["nodes"] | null;
}

async function loadTools(): Promise<ExportTools> {
  const [{ exportArticle, fetchImageAsDataUrl }, { downloadText }] = await Promise.all([
    import("@sendo-reader/core/export"),
    import("./download"),
  ]);
  return { exportArticle, fetchImageAsDataUrl, downloadText };
}

/**
 * 記事の画面（ArticleView.svelte）の補助操作の、書き出し（Download）。手元の本文を、HTML か Markdown の
 * 1 つのファイルにしてダウンロードさせる。
 *
 * - 押したときに出している方を書き出す：タイトルは見出しと同じ、本文は、訳した本文を出していればそれ、
 *   そうでなければ（原文、本文を訳さなかった記事）全文。フィードの本文を出しているときも、全文
 * - 書き出している間は、次の書き出しを受けない。書き終える前に記事を替えたら、ダウンロードさせない
 * - Download を押して形式を選んでいる段（choosing）は、記事を替えたとき（open）と、補助操作の窓を
 *   閉じたときと、書き出せなくなったときに、最初の操作に戻す（戻すのは補助操作の窓の部品）
 */
export class ArticleExport {
  /** 書き出している形式（画像を取っている間、ボタンを押せなくする） */
  exporting = $state<ExportFormat | null>(null);
  /** 書き出せなかった理由（日本語の文） */
  error = $state<string | null>(null);
  /** 補助操作の窓で、Download を押して、書き出す形式を選んでいる */
  choosing = $state(false);

  readonly #source: ArticleExportSource;
  readonly #articleId: () => string | null;
  readonly #tools: () => Promise<ExportTools>;

  /** 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs） */
  constructor(
    reader: { readonly client: ArticleExportSource },
    articleId: () => string | null,
    tools: () => Promise<ExportTools> = loadTools,
  ) {
    this.#source = reader.client;
    this.#articleId = articleId;
    this.#tools = tools;
  }

  /** 記事を替えた。形式を選ぶ段と、書き出せなかった理由を捨てる */
  open(): void {
    this.choosing = false;
    this.error = null;
  }

  /** 形式を選ぶ段から、最初の操作に戻る（Back） */
  back(): void {
    this.choosing = false;
    this.error = null;
  }

  /** 書き出す。ダウンロードさせたら true（補助操作の窓を閉じる） */
  async download(format: ExportFormat, request: ExportRequest): Promise<boolean> {
    const { article, translatedNodes } = request;
    if (this.exporting !== null) return false;
    this.exporting = format;
    this.error = null;
    try {
      let nodes: ArticleContent["nodes"];
      if (translatedNodes !== null) {
        nodes = translatedNodes;
      } else {
        const page = await this.#source.getArticleContent(article.id, "page");
        if (page.status !== "ready") {
          this.error = "全文が手元にないため、書き出せませんでした。";
          return false;
        }
        nodes = page.content.nodes;
      }
      const { exportArticle, fetchImageAsDataUrl, downloadText } = await this.#tools();
      const file = await exportArticle(
        {
          title: request.title,
          url: article.url,
          feedTitle: request.feedTitle,
          author: article.author,
          publishedAt: article.publishedAt,
        },
        nodes,
        format,
        (src) => fetchImageAsDataUrl(src),
      );
      if (this.#articleId() !== article.id) return false;
      downloadText(file.name, file.type, file.text);
      return true;
    } catch {
      this.error = "書き出せませんでした。";
      return false;
    } finally {
      this.exporting = null;
    }
  }
}
