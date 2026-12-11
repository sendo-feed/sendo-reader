import { PullToRefresh } from "../gestures";

/** 引いて更新したときに同期を頼む先（reader.client） */
export interface ListRefreshSource {
  syncNow(): Promise<unknown>;
}

/** 一覧の部品（ArticleList.svelte）から受け取る、いまの状態と、読み直す先 */
export interface ListRefreshView {
  /** 手元の一覧を読み直す（ArticleList の reload。読み直せなかったら、その失敗を投げる） */
  reload(): Promise<void>;
  /** 一覧を読み直すたびに替わる番号（list.generation） */
  generation(): number;
  /** 一覧が先頭にある（読み進めていない。狭い画面ならページの、広い画面なら一覧の欄の位置で見る） */
  atTop(): boolean;
}

/** 同期を待つ上限。届かなくても、手元の一覧は読み直す */
export const REFRESH_SYNC_TIMEOUT_MS = 8000;

/**
 * 一覧の先頭で下に引いて更新する（ArticleList.svelte）。引いた長さと、更新している間を持つ。
 *
 * まず手元を読み直すので、ネットワークを待たずに、既読にした記事が消えて未読の先頭に戻る。そのあと同期し、
 * 届いた記事も入れる。同期は REFRESH_SYNC_TIMEOUT_MS までしか待たない（届かない、時間がかかる、のどちらでも
 * 更新を終える）。待っている間に、読み進めたり、別の一覧に移ったりしていたら、読み直さない（位置を先頭に
 * 戻さない、移った先の一覧を巻き込まない）。届いた記事は「新しい記事 N 件」で知らせる。
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ListRefresh {
  /** 一覧の先頭で、下に引いている長さ（px）。引いていなければ 0 */
  pull = $state(0);
  /** 指で引いている最中（一覧を、指の動きにそのまま付いていかせる。離したら、なめらかに戻す） */
  dragging = $state(false);
  refreshing = $state(false);

  readonly #client: ListRefreshSource;
  readonly #view: ListRefreshView;

  constructor(reader: { readonly client: ListRefreshSource }, view: ListRefreshView) {
    this.#client = reader.client;
    this.#view = view;
  }

  /** 一覧を読み直して、同期する。更新している間に、もう一度頼まれても何もしない */
  async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      await this.#view.reload();
      const loaded = this.#view.generation();
      await Promise.race([
        this.#client.syncNow().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, REFRESH_SYNC_TIMEOUT_MS)),
      ]);
      if (this.#view.generation() === loaded && this.#view.atTop()) await this.#view.reload();
    } catch {
      // 読み直せなくても、一覧は前のまま使える
    } finally {
      this.refreshing = false;
    }
  }

  /**
   * 一覧の先頭で、指で下に引いたら更新する（`use:` で一覧の欄に付ける。マウスでは、何もしない）。
   * 先頭にあるかは atTop で見る（一覧の欄の位置）
   */
  readonly attach = (node: HTMLElement) => {
    const motion = new PullToRefresh();

    const onStart = (event: TouchEvent) => {
      motion.start(event, () => this.#view.atTop() && !this.refreshing);
    };

    const onMove = (event: TouchEvent) => {
      const moved = motion.move(event, () => this.#view.atTop());
      if (moved === null) return;
      this.dragging = true;
      this.pull = moved;
    };

    /** ブラウザや OS がタッチを取り消した。引いた分を戻すだけで、更新はしない */
    const onCancel = () => {
      motion.cancel();
      this.dragging = false;
      this.pull = 0;
    };

    const onEnd = () => {
      const reached = motion.end();
      onCancel();
      if (reached) void this.refresh();
    };

    node.addEventListener("touchstart", onStart, { passive: true });
    node.addEventListener("touchmove", onMove, { passive: true });
    node.addEventListener("touchend", onEnd);
    node.addEventListener("touchcancel", onCancel);
    return {
      destroy() {
        node.removeEventListener("touchstart", onStart);
        node.removeEventListener("touchmove", onMove);
        node.removeEventListener("touchend", onEnd);
        node.removeEventListener("touchcancel", onCancel);
      },
    };
  };
}
