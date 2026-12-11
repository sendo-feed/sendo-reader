import { bellRemoval } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { BellList, type BellListSource } from "./bells.svelte";

/**
 * Settings の Bells（components/settings/Bells.svelte）のベル。押したベルを外す（手元に積んで同期で送る）。
 * Settings を開いたときだけ読むので、最初の画面で読む ./bells.svelte.ts とは分ける。
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class RemovableBellList extends BellList {
  readonly #remove: (bellId: string) => Promise<void>;

  constructor(reader: { readonly client: BellListSource & Pick<ReaderClient, "removeBell"> }) {
    super(reader);
    const client = reader.client;
    this.#remove = (bellId) => client.removeBell(bellId);
  }

  /** 外す。見込みをすぐ出し、書けなかったら、その失敗を投げる */
  remove(bellId: string): Promise<void> {
    return this.change(
      (bells) => bellRemoval(bells, bellId),
      () => this.#remove(bellId),
    );
  }
}
