import type { Tag, TagCandidate } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describeError } from "../errors";

/** Manage semantic tags の一覧を読む先（reader.client） */
export type ManageTagListsSource = Pick<ReaderClient, "listTagCandidates" | "listTags">;

/** 読み終えたときに知らせる先（routes/ManageTags.svelte の並びと、候補に戻したタグの覚え） */
export interface ManageTagListsHooks {
  /** 候補の一覧を読めた（送れずに戻した候補の理由を捨て、401 で止めていたら解く） */
  candidatesRead(): void;
  /** 手元のタグを読めた（手元から消えたタグを、隠す覚えから外す） */
  tagsRead(tags: readonly Tag[]): void;
}

/**
 * Manage semantic tags（routes/ManageTags.svelte。docs/decisions/tags.md の 4・8）の、sendo の候補の一覧と
 * 手元のタグの一覧の読み込み。候補は sendo にしかないので、開くたびに sendo に聞き、待っている間と失敗した
 * とき（オフラインを含む）の表示を持つ。今あるタグは手元から読む。どちらも、重なった読み直しの古い答えで
 * 上書きしない。
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ManageTagLists {
  /** sendo の候補。読めるまでは null */
  candidates = $state<TagCandidate[] | null>(null);
  /** 候補を読めなかった理由（画面に出す文） */
  loadError = $state<string | null>(null);
  /** 候補を読んでいる */
  loading = $state(false);
  /** 手元のタグ。読めなければ前の一覧のまま */
  tags = $state<Tag[]>([]);

  readonly #client: ManageTagListsSource;
  readonly #hooks: ManageTagListsHooks;
  /** 候補の読み直しの番号 */
  #candidateRead = 0;
  /** 手元のタグの読み直しの番号 */
  #tagRead = 0;

  constructor(reader: { readonly client: ManageTagListsSource }, hooks: ManageTagListsHooks) {
    this.#client = reader.client;
    this.#hooks = hooks;
  }

  /** 候補の一覧を sendo に聞く（開いたとき、アカウントが替わったとき、Reload、タグを作れたとき） */
  async loadCandidates(): Promise<void> {
    const read = ++this.#candidateRead;
    this.loading = true;
    this.loadError = null;
    try {
      const items = await this.#client.listTagCandidates();
      if (read === this.#candidateRead) {
        this.candidates = items;
        this.#hooks.candidatesRead();
      }
    } catch (error) {
      if (read === this.#candidateRead) this.loadError = describeError(error);
    } finally {
      if (read === this.#candidateRead) this.loading = false;
    }
  }

  /** 手元のタグを読む（開いたときと、同期で手元のタグが変わったとき） */
  async loadTags(): Promise<void> {
    const read = ++this.#tagRead;
    try {
      const items = await this.#client.listTags();
      if (read !== this.#tagRead) return;
      this.tags = items;
      this.#hooks.tagsRead(this.tags);
    } catch {
      // 読めなければ、前の一覧のまま
    }
  }
}
