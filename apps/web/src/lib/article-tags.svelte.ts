import type { ArticleTagState, ArticleTagView } from "@sendo-reader/core";
import { untrack } from "svelte";

/** 記事のタグを読む先と、手で付け外しする先（reader.client） */
export interface ArticleTagsSource {
  listArticleTags(articleId: string): Promise<ArticleTagView[]>;
  setArticleTag(articleId: string, tagId: string, state: ArticleTagState): Promise<void>;
}

/** 記事の画面から受け取る、いまの状態 */
export interface ArticleTagsView {
  /** 開いている記事 */
  articleId(): string | null;
  /** 出している記事（開いている記事と違うこともある。読み直しを待っている間など） */
  shownId(): string | null;
  /** 手元のタグか記事のタグが変わるたびに替わる値（reader.tagsVersion） */
  version(): unknown;
}

/**
 * 記事の画面（ArticleView.svelte）の、記事のタグ（docs/decisions/tags.md の 3・5）。開いた記事のタグを
 * 読み、手で付ける・外す・自動に戻す。
 *
 * - 読み直すのは、記事を替えたときと、手元のタグか記事のタグが変わったとき（connect で作る effect）。
 *   古い読み直しの答えと、今の記事でない答えは捨てる
 * - 付け外しは、押したらすぐ画面に出し（楽観的な更新）、手元の DB への書き込みはそのあとに待つ。
 *   その記事に書き込んでいる間に届いた読み直しの答えは、押す前の答えなので、押した見込みを上書きしない。
 *   書き終えたら（書けなくても）読み直す
 */
export class ArticleTags {
  /** 読んだタグと、それを読んだ記事 */
  loaded = $state<{ articleId: string; items: ArticleTagView[] } | null>(null);
  /** タグの窓を開いている（記事を替えたら閉じる） */
  dialogOpen = $state(false);

  /** 今あるタグ（付いていないものも）。出している記事のものだけ */
  readonly all = $derived.by(() => {
    const shown = this.#view.shownId();
    return shown !== null && this.loaded?.articleId === shown ? this.loaded.items : [];
  });
  /** 記事に付いているタグ（記事の画面には、これだけを並べる） */
  readonly attached = $derived(this.all.filter((tag) => tag.attached));

  readonly #source: ArticleTagsSource;
  readonly #view: ArticleTagsView;
  /** 読み直しの番号（古い答えを捨てる） */
  #read = 0;
  /** 記事ごとの、書き込んでいる最中の手の操作の数 */
  readonly #writes = new Map<string, number>();

  /** 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs） */
  constructor(reader: { readonly client: ArticleTagsSource }, view: ArticleTagsView) {
    this.#source = reader.client;
    this.#view = view;
  }

  /** 読み直す effect を作る。部品の初期化の中で（$effect を書ける所で）呼ぶ */
  connect(): void {
    $effect(() => {
      void this.#view.version();
      const id = this.#view.articleId();
      untrack(() => {
        if (id !== null) void this.load(id);
      });
    });
  }

  /** 記事を替えた。タグの窓を閉じる */
  open(): void {
    this.dialogOpen = false;
  }

  /** その記事のタグを読み終えた（読めなくても。読書位置を戻すのは、これを待つ） */
  ready(articleId: string | null): boolean {
    return this.loaded?.articleId === articleId;
  }

  /** 記事のタグを読み直す */
  async load(id: string): Promise<void> {
    // 今の記事でなければ読まない（今の記事の読み直しを、古い番号にしない）
    if (id !== this.#view.articleId()) return;
    const read = ++this.#read;
    // 読めなくても、読み終えたことにする（位置を戻すのは、タグを読み終えるのを待つ）
    const items = await this.#source.listArticleTags(id).catch(() => []);
    if (id !== this.#view.articleId() || read !== this.#read) return;
    // その記事に書き込んでいる間は、押した見込みを、押す前の答えで上書きしない（書き終えたら読み直す）
    if ((this.#writes.get(id) ?? 0) > 0 && this.loaded?.articleId === id) return;
    this.loaded = { articleId: id, items };
  }

  /** 記事のタグを手で付ける・外す・自動に戻す。書けなかったら、手元から読み直す */
  async change(tagId: string, state: ArticleTagState): Promise<void> {
    const current = this.loaded;
    if (current === null) return;
    const id = current.articleId;
    this.loaded = {
      articleId: id,
      items: current.items.map((tag) =>
        tag.tagId === tagId ? { ...tag, attached: state === "on", manual: state !== "auto" } : tag,
      ),
    };
    this.#writes.set(id, (this.#writes.get(id) ?? 0) + 1);
    try {
      await this.#source.setArticleTag(id, tagId, state);
    } catch {
      // 書けなかった。手元の見え方に戻す（下で読み直す）
    } finally {
      const left = (this.#writes.get(id) ?? 1) - 1;
      if (left > 0) this.#writes.set(id, left);
      else {
        this.#writes.delete(id);
        void this.load(id);
      }
    }
  }
}
