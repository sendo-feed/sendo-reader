import {
  ACCOUNT_CHANGED,
  ApiError,
  isTagInputProblem,
  MAX_TAG_DESCRIPTION_LENGTH,
  MAX_TAG_NAME_LENGTH,
  parseTagInput,
  type TagInputProblem,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { reloadGuard } from "../app/reload-guard.svelte";
import { describeError } from "../errors";

/** 作る欄のすぐ下に出す結果。error は失敗と手元の確かめで外れた理由、info は既存のタグを使った知らせ */
export interface TagCreateMessage {
  kind: "error" | "info";
  text: string;
}

/**
 * Manage semantic tags の、名前と説明を打ってタグを作る欄（docs/decisions/tags.md の 4・8）。
 *
 * 答えを待って 1 件ずつ送る（候補の並びとは別。操作キューにも積まない）。送る前に手元でも名前と説明を
 * 確かめ、外れていれば送らずに理由を出す。作れたら（201 でも 200 でも）入力を消して onCreated を呼ぶ
 * （画面が候補の一覧を読み直す。同期はワーカーが頼む）。失敗したら入力を残して理由を出す。
 *
 * - 結果は、次に Create tag を押すか、欄を打ち直したら消す（Manage semantic tags を離れたら、部品ごと消える）
 * - 欄に文字がある間と作っている間は、読み込み直さない（reloadGuard。docs/decisions/ui.md の 5）
 * - ログアウトとユーザーの切り替え（onCleared か、core が返す account_changed の、先に届いたほう）では、
 *   入力も結果も捨て、送っている分の結果は使わない
 */
export class TagCreateForm {
  #name = $state("");
  #description = $state("");
  /** 送って、答えを待っている */
  creating = $state(false);
  message = $state<TagCreateMessage | null>(null);

  readonly #client: ReaderClient;
  readonly #onCreated: () => void;
  /** ログアウトとユーザーの切り替えで上げる。上がったら、待っていた結果を捨てる */
  #generation = 0;
  #release: (() => void) | null = null;
  /** 部品を外した */
  #disposed = false;
  readonly #stopListening: () => void;

  /** 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs） */
  constructor(reader: { readonly client: ReaderClient }, onCreated: () => void) {
    const client = reader.client;
    this.#client = client;
    this.#onCreated = onCreated;
    this.#stopListening = client.onCleared(() => this.#clear());
  }

  get name(): string {
    return this.#name;
  }

  /** 欄を打ち直した。出していた結果を消す */
  set name(value: string) {
    this.#name = value;
    this.message = null;
    this.#guard();
  }

  get description(): string {
    return this.#description;
  }

  set description(value: string) {
    this.#description = value;
    this.message = null;
    this.#guard();
  }

  /** Create tag を押せるか（作っている間と、名前が空か前後の空白だけの間は押せない） */
  get canSubmit(): boolean {
    return !this.creating && this.#name.trim() !== "";
  }

  /** Create tag を押した（userId は押したときの手元のユーザー） */
  async submit(userId: string): Promise<void> {
    if (!this.canSubmit) return;
    this.message = null;
    const input = parseTagInput(this.#name, this.#description);
    if (isTagInputProblem(input)) {
      this.message = { kind: "error", text: describeProblem(input) };
      return;
    }
    const generation = this.#generation;
    this.creating = true;
    this.#guard();
    try {
      const { tag, created } = await this.#client.createNamedTag(
        userId,
        input.name,
        input.description,
      );
      if (generation !== this.#generation) return;
      this.#name = "";
      this.#description = "";
      if (!created) {
        // 同じ照合用の名前のタグがあった（200）。sendo は送った説明を使わない
        this.message = {
          kind: "info",
          text: `既存のタグ「${tag.name}」をそのまま使います。${input.description === "" ? "" : "説明は変えていません。"}`,
        };
      }
      this.#onCreated();
    } catch (error) {
      if (generation !== this.#generation) return;
      if (error instanceof ApiError && error.code === ACCOUNT_CHANGED) {
        // 押したときのユーザーではなくなった。前のユーザーの入力を、次のユーザーの画面に残さない
        this.#clear();
        return;
      }
      this.message = { kind: "error", text: describeCreateError(error) };
    } finally {
      if (generation === this.#generation) {
        this.creating = false;
        this.#guard();
      }
    }
  }

  /**
   * 部品を外した（Manage semantic tags を離れた）。知らせの受け取りと読み込み直しの印を外す。外したあとに
   * 送っていた分の答えが届いても、欄はもう画面にないので、印を付け直さない
   */
  dispose(): void {
    this.#disposed = true;
    this.#stopListening();
    this.#release?.();
    this.#release = null;
  }

  /** 欄に文字があるか作っている間だけ、読み込み直しの印を付ける */
  #guard(): void {
    const holding =
      !this.#disposed && (this.creating || this.#name !== "" || this.#description !== "");
    if (holding) this.#release ??= reloadGuard.hold();
    else {
      this.#release?.();
      this.#release = null;
    }
  }

  #clear(): void {
    this.#generation += 1;
    this.#name = "";
    this.#description = "";
    this.creating = false;
    this.message = null;
    this.#guard();
  }
}

/** 手元の確かめで外れた理由（どの欄の何が外れたか） */
function describeProblem(problem: TagInputProblem): string {
  const field = problem.field === "name" ? "名前" : "説明";
  switch (problem.reason) {
    case "empty":
      return "名前を入れてください。";
    case "too_long":
      return `${field}は ${problem.field === "name" ? MAX_TAG_NAME_LENGTH : MAX_TAG_DESCRIPTION_LENGTH} 文字までです。`;
    case "control":
      return `${field}に使えない文字（改行や制御文字など）が入っています。`;
  }
}

/** 作れなかった理由 */
function describeCreateError(error: unknown): string {
  // 手元で確かめているので、sendo の 400 は念のための受け皿
  if (error instanceof ApiError && error.kind === "invalid") {
    return "名前か説明が決まりに合わないため、作れませんでした。";
  }
  return `作れませんでした。${describeError(error)}`;
}
