import type { Article } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import type { ArticleListState } from "./list.svelte";

/**
 * 開いた記事（ArticleView）の、手元の DB からの読み直しと、既読・スターの切り替え（#583）。
 *
 * 切り替えは、押したらすぐ記事の表示と一覧を書き換え（楽観的な更新）、手元の DB への書き込みはそのあとに
 * 待つ（docs/decisions/performance.md の操作の反応 100ms）。読み直しの結果は、一覧と同じ見張り
 * （list.guard、./write-guard.ts）で確かめる。一覧の側の書き込み（一覧の行のボタン、スクロールの既読）も
 * 同じ見張りを通るので、どちらで書いても同じに扱う。
 * - 書き込みの前に頼んだ読み直しや、書き込みの途中に届いた結果には、書き換えた既読・スターを重ねて出す
 *   （楽観的な表示を戻さない。ほかの項目は読んだものを出すので、書き込みを待たずに記事を出せる）
 * - あとに頼んだ読み直しの結果をもう出していたら、先に頼んだ結果は出さない
 *
 * 開いたときに既読にする記事を探すのもここを通す。窓口
 * （reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */

/** 記事の表示（ArticleView の article）を読み書きする口 */
export interface ShownArticle {
  get(): Article | null;
  set(article: Article | null): void;
}

/** 開いた記事が呼ぶ窓口（reader.client） */
export type OpenArticleSource = Pick<ReaderClient, "getArticle" | "setRead" | "setStarred">;

export class OpenArticle {
  readonly #client: OpenArticleSource;
  /** 開いている一覧（画面の props なので、使うたびに読む） */
  readonly #getList: () => ArticleListState;
  readonly #shown: ShownArticle;
  /** 結果を出した、最後の読み直しの番号 */
  #lastShown = 0;

  constructor(
    reader: { readonly client: OpenArticleSource },
    list: () => ArticleListState,
    shown: ShownArticle,
  ) {
    this.#client = reader.client;
    this.#getList = list;
    this.#shown = shown;
  }

  get #list(): ArticleListState {
    return this.#getList();
  }

  /**
   * 記事を手元の DB から読む（書き込みの途中なら、書き換えた項目を重ねる）。あとに頼んだ読み直しの結果を
   * もう出していたら undefined を返し、表示に出さない。手元になければ null
   */
  async read(id: string, workspaceIds?: readonly string[]): Promise<Article | null | undefined> {
    const { value, ticket } = await this.#list.guard.read(
      () => this.#client.getArticle(id, workspaceIds),
      (found, written) => {
        const fields = found === null ? null : written(id);
        return found === null || fields === null ? found : { ...found, ...fields };
      },
    );
    if (ticket < this.#lastShown) return undefined;
    this.#lastShown = ticket;
    return value;
  }

  /**
   * 開いたときに既読にするために、記事の今の状態を探す。一覧にあれば一覧のものを、なければ手元の DB の
   * ものを返す。手元になければ null
   */
  async find(id: string, workspaceIds?: readonly string[]): Promise<Article | null> {
    return this.#list.find(id) ?? (await this.#client.getArticle(id, workspaceIds));
  }

  /**
   * 開いた記事の既読・スターを切り替える。付けるか外すかは、今の表示から決める。書けなかったら、押す前の
   * 表示に戻して投げる（押したあとに別の操作で替わっていたら、そちらを残す）
   */
  async toggle(field: "readAt" | "starredAt"): Promise<void> {
    const current = this.#shown.get();
    if (current === null) return;
    const on = current[field] === null;
    const value = on ? Date.now() : null;
    this.#shown.set({ ...current, [field]: value });
    this.#list.patch(current.id, { [field]: value });
    try {
      await this.#list.guard.write([current.id], { [field]: value }, () =>
        field === "readAt"
          ? this.#client.setRead(current.id, on)
          : this.#client.setStarred(current.id, on),
      );
    } catch (error) {
      this.#list.revert(current.id, field, value, current[field]);
      const shown = this.#shown.get();
      if (shown?.id === current.id && shown[field] === value) {
        this.#shown.set({ ...shown, [field]: current[field] });
      }
      throw error;
    }
  }

  /**
   * 開いたときに既読にする（found は開いた記事の、今わかっている状態）。もう既読なら何もしない。
   * 書けなかったら、開く前の表示に戻して投げる
   */
  async markOnOpen(found: Article): Promise<void> {
    if (found.readAt !== null) return;
    const id = found.id;
    const readAt = Date.now();
    this.#list.patch(id, { readAt });
    const shown = this.#shown.get();
    if (shown?.id === id) this.#shown.set({ ...shown, readAt });
    try {
      await this.#list.guard.write([id], { readAt }, () => this.#client.setRead(id, true));
    } catch (error) {
      this.#list.revert(id, "readAt", readAt, null);
      const after = this.#shown.get();
      if (after?.id === id && after.readAt === readAt) this.#shown.set({ ...after, readAt: null });
      throw error;
    }
  }
}
