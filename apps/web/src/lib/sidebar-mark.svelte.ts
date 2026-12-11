import type { SyncStatus } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { untrack } from "svelte";
import { type DashboardScope, resolveScope, scopeKey } from "./dashboard-scope";
import type { IssuesMark } from "./issues-mark.svelte";

/** サイドバーの入口の印が読む窓口（reader.client）と手元の状態（ReaderState のうち、使うもの） */
export interface SidebarMarkReader {
  readonly client: Pick<ReaderClient, "hasPendingScopeChanges" | "onCleared">;
  readonly issuesMark: Pick<IssuesMark, "setRequest" | "setPending" | "visible" | "discard">;
  readonly user: { id: string } | null;
  /** タブで選んでいるワークスペース（All なら undefined） */
  readonly workspaceIds: readonly string[] | undefined;
  readonly workspaceSelectionInherited: boolean;
  readonly workspaceDataReady: boolean;
  readonly workspaces: readonly { id: string }[];
  readonly articlesVersion: number;
  readonly status: Pick<SyncStatus, "pending" | "syncing"> | null;
}

/**
 * サイドバー（components/Sidebar.svelte）の Dashboard の入口の印を読むきっかけ（docs/decisions/dashboard-issues.md
 * の 7）。印の読み込みそのものは IssuesMark（issues-mark.svelte.ts）が持ち、ここは何をいつ渡すかを持つ。印は答えを
 * 待たずに足す（サイドバーは待たない）。
 *
 * - 範囲は Dashboard と同じ決め方（dashboard-scope.ts）。同期で手元の一覧を読み直している間は前の範囲のまま。
 *   ただし手元のユーザーが替わったら、前のユーザーの範囲を残さない
 * - 範囲かユーザーが替わったら、印を消して読み直す。読まない範囲（0 件選択など）とログアウトの間は、印を出さない
 * - 購読をワークスペースへ移す操作かやめる操作が残っている間は読まず、送り終えたら読む（Dashboard と同じ
 *   確かめ方）。積んだとき（記事の表が変わる）と、同期の様子の未送信の数が変わったときに確かめ直す。確かめられない
 *   （版の違うタブなど）ときは、読む（読めなければ印を出さない）
 * - 画面が前に戻ったとき（前に読み始めてから 15 分以上たっていれば読む）。online と一定の間隔では読まない
 * - ログアウトとユーザーの切り替えで手元を消したら、印も消す
 *
 * サイドバーと一緒に最初の画面で読むので、小さく保つ（docs/decisions/performance.md の 1）。窓口（reader.client）は、
 * 部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class SidebarMark {
  /** 印を読む範囲。まだ決まっていなければ null（読まない） */
  scope = $state.raw<DashboardScope | null>(null);

  readonly #reader: SidebarMarkReader;
  /** 手元のユーザーの ID。替わったときだけ読み直す（同期の様子が届くたびに、ユーザーの値は置き直される） */
  readonly #userId = $derived.by(() => this.#reader.user?.id ?? null);
  /** scope を決めたときのユーザー。替わったら、前のユーザーの範囲を keep で残さない */
  #scopeUser: string | null = null;
  #pendingCheck = 0;

  constructor(reader: SidebarMarkReader) {
    this.#reader = reader;
  }

  /** 読むきっかけの effect を作る。部品の初期化の中で呼ぶ */
  connect(): void {
    const reader = this.#reader;
    const mark = reader.issuesMark;

    $effect(() => {
      const user = this.#userId;
      const next = resolveScope({
        selected: reader.workspaceIds,
        inherited: reader.workspaceSelectionInherited,
        ready: reader.workspaceDataReady,
        workspaces: reader.workspaces,
      });
      untrack(() => {
        const resolved = next === "keep" ? (this.#scopeUser === user ? this.scope : null) : next;
        this.#scopeUser = user;
        if (scopeKey(resolved) !== scopeKey(this.scope)) this.scope = resolved;
      });
    });

    $effect(() => {
      const current = this.scope;
      const user = this.#userId;
      untrack(() =>
        mark.setRequest(
          user !== null && current !== null && (current.kind === "all" || current.kind === "ids")
            ? { key: JSON.stringify([user, scopeKey(current)]), userId: user, scope: current }
            : null,
        ),
      );
    });

    $effect(() => {
      void reader.articlesVersion;
      void reader.status?.pending;
      void reader.status?.syncing;
      if (this.#userId === null) return;
      const check = ++this.#pendingCheck;
      reader.client.hasPendingScopeChanges().then(
        (pending) => {
          if (check === this.#pendingCheck) mark.setPending(pending);
        },
        () => {
          if (check === this.#pendingCheck) mark.setPending(false);
        },
      );
    });

    $effect(() => {
      const onVisible = () => {
        if (document.visibilityState === "visible") mark.visible();
      };
      document.addEventListener("visibilitychange", onVisible);
      return () => document.removeEventListener("visibilitychange", onVisible);
    });

    $effect(() => reader.client.onCleared(() => mark.discard()));
  }
}
