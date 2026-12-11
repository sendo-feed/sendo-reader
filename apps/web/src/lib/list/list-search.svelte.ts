import {
  BELL_WORDS_PROBLEMS,
  type BellWords,
  type BellWordsProblem,
  parseBellWords,
  wordBellChange,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describeError } from "../errors";
import { BellList } from "../notifications/bells.svelte";
import { notificationSuggestion } from "../notifications/notification-suggestion.svelte";

/** 探す言葉のベルを読む先と、付け外しする先（reader.client） */
export type ListSearchSource = Pick<ReaderClient, "onChange" | "listBells" | "setWordBell">;

/** 一覧の部品（ArticleList.svelte）から受け取る、いまの状態と、探す先 */
export interface ListSearchView {
  /** 検索の画面で探している言葉（検索でなければ null） */
  search(): string | null;
  /** 探す（URL を替える） */
  onsearch(query: string): void;
  /** ログインしているユーザー（替わったら、ベルを読み直す） */
  userId(): string | undefined;
}

/** 探す言葉を打ってから探すまで待つ時間（ミリ秒） */
export const SEARCH_DELAY_MS = 200;

/** 入力にある言葉のベル。言葉が空なら null */
export type SearchBell =
  | { label: string; words: BellWords; problem: null; on: boolean }
  | { label: string; problem: BellWordsProblem; on: false };

/**
 * 一覧の検索の入力と、探す言葉のベル（ArticleList.svelte の検索の画面）。
 *
 * - 探す言葉を打つたびに探す。打っている途中で何度も探さないように、少し待つ（SEARCH_DELAY_MS）
 * - 検索の画面を離れたら（別の一覧に替えた、購読の管理へ移った）、待っている検索を捨てる。残しておくと、
 *   移った先から検索の画面に引き戻してしまう
 * - 探す言葉のベル（言葉だけのベル。sendo の docs/decisions/notifications.md の 1）。言葉が空なら出さない。
 *   押したらすぐ出し、手元の DB と操作キューに積む（sendo へは同期で送る）。sendo の上限を超える言葉は、
 *   積む前に知らせる
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ListSearch {
  readonly #client: ListSearchSource;
  readonly #view: ListSearchView;
  /**
   * 入力にある言葉（探すのを待っている間も、打った値）。ベルを出すか、その見込み、押したときの言葉は、
   * これで決める（空の検索から打ってすぐ押せるように）。探す言葉が替わったら（探し終えた、戻る・
   * 進む、別の画面から来た）、それにそろう
   */
  typed = $derived.by(() => this.#view.search());
  /** 入力にある言葉のベル */
  readonly bell = $derived(this.typed === null ? null : this.bellFor(this.typed));
  /** 押して付けられなかった理由（その言葉が入力にある間だけ出す） */
  bellError = $state<{ search: string; message: string } | null>(null);
  /** 出している、押して付けられなかった理由 */
  readonly shownError = $derived(
    this.bellError !== null && this.bellError.search === this.typed ? this.bellError.message : null,
  );

  readonly bells: BellList;
  /** 検索の画面か（言葉が替わっても、ベルを読み直さない） */
  readonly #searching = $derived.by(() => this.#view.search() !== null);
  readonly #userId = $derived.by(() => this.#view.userId());
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(reader: { readonly client: ListSearchSource }, view: ListSearchView) {
    this.#client = reader.client;
    this.#view = view;
    this.bells = new BellList(reader);
  }

  /** 待っている検索を捨てる effect と、検索の画面の間ベルを読む effect を作る。部品の初期化の中で呼ぶ */
  connect(): void {
    $effect(() => {
      if (this.#view.search() === null) clearTimeout(this.#timer);
      return () => clearTimeout(this.#timer);
    });
    $effect(() => {
      if (!this.#searching || this.#userId === undefined) return;
      return this.bells.watch();
    });
  }

  /** 入力の言葉が替わった。少し待ってから探す */
  input(value: string): void {
    this.typed = value;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#view.onsearch(value), SEARCH_DELAY_MS);
  }

  /** その言葉のベル。言葉が空なら null */
  bellFor(query: string): SearchBell | null {
    const parsed = parseBellWords(query);
    if (parsed === "empty") return null;
    if (typeof parsed === "string") return { label: query.trim(), problem: parsed, on: false };
    const on = this.bells.bells.some(
      (bell) => bell.feedId === null && bell.matchKey === parsed.matchKey,
    );
    return { label: parsed.words, words: parsed, problem: null, on };
  }

  /** 入力にある言葉のベルを付け外しする */
  async toggleBell(): Promise<void> {
    // 打ってすぐ押したら、待っている検索を先に流し、入力にある言葉に付ける
    const input = this.typed;
    if (input === null) return;
    if (input !== this.#view.search()) {
      clearTimeout(this.#timer);
      this.#view.onsearch(input);
    }
    const bell = this.bellFor(input);
    if (bell === null) return;
    if (bell.problem !== null) {
      this.bellError = { search: input, message: BELL_WORDS_PROBLEMS[bell.problem] };
      return;
    }
    const words = bell.words;
    const on = !bell.on;
    this.bellError = null;
    try {
      await this.bells.change(
        (bells) => wordBellChange(bells, words, on),
        () => this.#client.setWordBell(input, on),
      );
      // 付けたら、この端末で通知を受けていなければ勧める（docs/decisions/notifications.md の 1）。
      // 確かめている間にもう一度押して外したら、勧めない
      if (on) {
        void notificationSuggestion.offer(() =>
          this.bells.bells.some((bell) => bell.feedId === null && bell.matchKey === words.matchKey),
        );
      }
    } catch (error) {
      this.bellError = { search: input, message: describeError(error) };
    }
  }
}
