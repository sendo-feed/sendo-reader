import { ApiError } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import type { Listing } from "./reader-listing";
import type { Toast } from "./toast.svelte";

/** 取り消せる数の上限。sendo には記事ごとに送るので、多すぎるときは取り消しを出さない */
export const UNDO_LIMIT = 300;

/** まとめて既読にする一部（publishedBefore より前に出た記事だけ、など） */
export type MarkAllRange = Omit<
  NonNullable<Parameters<ReaderClient["markAllRead"]>[1]>,
  "workspaceIds" | "subscriptionIds" | "expectedCursor"
>;

/** まとめて既読にする先と、取り消す先（reader.client）と、範囲を決めるのに読む手元の状態（ReaderState） */
export interface MarkAllReader {
  readonly client: Pick<ReaderClient, "markAllRead" | "setReadMany">;
  readonly user: { id: string } | null;
  /** 選んでいるワークスペース（All なら undefined） */
  readonly workspaceIds: readonly string[] | undefined;
  readonly workspaceReadCursor: string | null;
  readonly feeds: readonly { id: string; folderId: string | null; subscriptionId?: string }[];
}

/** 画面（Reader.svelte）から受け取る、開いている一覧と、読み直す先 */
export interface MarkAllView {
  listing(): Listing | null;
  /** 開いている一覧の条件（ReaderList の queryKey） */
  queryKey(): string | null;
  /** 一覧を読み直すたびに替わる番号（list.generation） */
  generation(): number;
  /** 一覧を読み直す（ArticleList の reload） */
  reload(): Promise<void> | undefined;
}

/**
 * 開いている一覧のまとめて既読と、その取り消し（Reader.svelte の確かめの窓と知らせ）。
 *
 * - 確かめの窓で選んだ範囲を、手元の DB と操作キューに書く（core の markAllRead）。ワークスペースを選んで
 *   いるときは、その範囲の購読だけにし、同期が追いついていなければ書かない（sync_incomplete など）
 * - 既読にした数を知らせ、UNDO_LIMIT 件以下なら取り消せる。一覧の終わりから既読にしたときは、書き終えて
 *   から一覧を読み直す。待っている間に別の一覧に移っていたら、移った先は読み直さない
 * - ワークスペースかユーザーが替わったら、確かめの窓と知らせを閉じる。待っている間に替わったら、結果を
 *   知らせない（前の範囲の数を、替わった先で出さない）
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class MarkAll {
  /** 確かめの窓を開いている */
  confirmOpen = $state(false);
  readonly #reader: MarkAllReader;
  readonly #view: MarkAllView;
  readonly #toast: Toast;
  readonly #workspaceKey = $derived.by(() =>
    JSON.stringify([this.#reader.user?.id, this.#reader.workspaceIds ?? null]),
  );

  constructor(reader: MarkAllReader, view: MarkAllView, toast: Toast) {
    this.#reader = reader;
    this.#view = view;
    this.#toast = toast;
  }

  /** ワークスペースかユーザーが替わったら、確かめの窓と知らせを閉じる effect を作る。部品の初期化の中で呼ぶ */
  connect(): void {
    $effect(() => {
      void this.#workspaceKey;
      this.confirmOpen = false;
      this.#toast.clear();
    });
  }

  /** 確かめの窓を開く（まとめて既読にできて、未読がある一覧だけ） */
  ask(): void {
    const listing = this.#view.listing();
    if (listing?.scope != null && (listing.unread ?? 0) > 0) this.confirmOpen = true;
  }

  /** 開いている一覧の範囲を、まとめて既読にする。range を渡すと、その一部だけ */
  async run(range: MarkAllRange = {}, reload = false): Promise<void> {
    this.confirmOpen = false;
    const scope = this.#view.listing()?.scope;
    if (scope == null) return;
    const reader = this.#reader;
    const key = this.#view.queryKey();
    const scopeKey = this.#workspaceKey;
    const generation = this.#view.generation();
    const selectedWorkspaces = reader.workspaceIds;
    const subscriptionIds =
      selectedWorkspaces === undefined
        ? undefined
        : reader.feeds.flatMap((feed) =>
            feed.subscriptionId !== undefined &&
            (!("feedId" in scope) || feed.id === scope.feedId) &&
            (!("folderId" in scope) || feed.folderId === scope.folderId)
              ? [feed.subscriptionId]
              : [],
          );
    try {
      const ids = await reader.client.markAllRead(scope, {
        ...range,
        workspaceIds: selectedWorkspaces,
        subscriptionIds,
        expectedCursor: selectedWorkspaces === undefined ? undefined : reader.workspaceReadCursor,
      });
      if (scopeKey !== this.#workspaceKey) return;
      if (ids.length === 0) this.#toast.show("既読にする記事はありませんでした。");
      else {
        this.#toast.show(
          `${ids.length} 件を既読にしました。`,
          ids.length <= UNDO_LIMIT ? ids : null,
          reload ? key : null,
        );
      }
      // 手元への書き込みが済んだら読み直す。待っている間に移った一覧は動かさない
      if (reload && this.#same(key, generation)) await this.#view.reload();
    } catch (error) {
      if (scopeKey !== this.#workspaceKey) return;
      this.#toast.show(
        error instanceof ApiError &&
          (error.code === "sync_incomplete" || error.code === "workspace_sync_changed")
          ? "同期が完了してから既読にしてください。"
          : "既読にできませんでした。",
      );
    }
  }

  /** 出している知らせの、まとめて既読を取り消す（未読に戻す） */
  async undo(): Promise<void> {
    const toast = this.#toast.current;
    if (toast?.undo == null) return;
    // 状態に入れた配列は、そのままではワーカーに渡せない（複製できない）。素の配列にする
    const ids = [...toast.undo];
    const reloadKey = toast.reloadKey;
    const generation = this.#view.generation();
    try {
      await this.#reader.client.setReadMany(ids, false);
      this.#toast.show(`${ids.length} 件を未読に戻しました。`);
      if (reloadKey !== null && this.#same(reloadKey, generation)) await this.#view.reload();
    } catch {
      this.#toast.show("未読に戻せませんでした。");
    }
  }

  /** 待っている間に、別の一覧に移ったり、一覧を読み直したりしていない */
  #same(key: string | null, generation: number): boolean {
    return key === this.#view.queryKey() && generation === this.#view.generation();
  }
}
