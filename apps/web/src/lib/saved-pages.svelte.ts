import type { SavedPage } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";

/** ページを保存する窓口（reader.client） */
export interface SavePageReader {
  readonly client: Pick<ReaderClient, "savePage">;
}

/** 保存したページの一覧が呼ぶ窓口（reader.client） */
export interface SavedPagesReader {
  readonly client: Pick<ReaderClient, "listSavedPages" | "onChange" | "savePage" | "unsavePage">;
}

/**
 * URL を保存する（Saved の Save a URL と、ブックマークレットの追加の Save for later）。手元に積んで同期で
 * 送る。失敗は投げ、部品が理由を出す。窓口（reader.client）は、部品が直に持たないように reader ごと受け取る
 * （scripts/check-client-calls.mjs）
 */
export async function savePage(reader: SavePageReader, url: string): Promise<void> {
  await reader.client.savePage(url);
}

/**
 * 保存したページの一覧（components/SavedPages.svelte）。手元の DB から読み、保存したページか記事の表が
 * 変わったら読み直す（重なった読み直しの、古い答えで上書きしない）。保存と外すのは手元に積んで同期で送り、
 * 失敗は投げる。
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class SavedPageList {
  pages = $state<SavedPage[]>([]);
  readonly #reader: SavedPagesReader;

  constructor(reader: SavedPagesReader) {
    this.#reader = reader;
  }

  /**
   * 出している間、知らせを受けて読み直す。$effect の中で呼び、返した関数で止める。読めなかったら
   * onFailed を呼ぶ（一覧は前のまま）
   */
  watch(onFailed: () => void): () => void {
    const client = this.#reader.client;
    let current = 0;
    const load = async () => {
      const request = ++current;
      try {
        const found = await client.listSavedPages(true);
        if (request === current) this.pages = found;
      } catch {
        if (request === current) onFailed();
      }
    };
    const unsubscribe = client.onChange((tables) => {
      if (tables.has("savedPages") || tables.has("articles")) void load();
    });
    void load();
    return () => {
      ++current;
      unsubscribe();
    };
  }

  /** URL を保存する */
  save(url: string): Promise<void> {
    return savePage(this.#reader, url);
  }

  /** 保存したページを外す */
  async remove(page: SavedPage): Promise<void> {
    await this.#reader.client.unsavePage(page.id);
  }
}
