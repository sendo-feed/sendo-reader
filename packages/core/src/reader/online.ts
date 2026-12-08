/**
 * 通信が要る操作（sendo に届かないとできない。画面では待っている間の表示を出す）：購読、購読の前の下調べ、OPML の
 * 取り込み、取得時刻の更新、Discord の購読をやめる・接続を解く。ReaderCore の窓口から呼ぶ。
 *
 * 手元にも書く操作（購読、OPML の取り込み、Discord）は、呼んだ順を守る（#online）。呼んだ時点までに積んだ操作を
 * 先に送り、そのあとに積んだ操作は、この操作が終わるまで送らない。区切りは入れ物の口（openBarrier、closeBarrier）
 * で置き、sendo とのやり取りの列（exclusive）の中で送る。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。取得時刻の更新の
 * 待ち合わせは、ログアウトとユーザーの切り替えで忘れる（onSessionEnd）。
 */
import { disconnectDiscord, getDiscord, unsubscribeDiscord } from "../account";
import { ApiError } from "../api/client";
import type { Executor } from "../db/database";
import { putStoredFeedFetchTimes } from "../db/feed-fetch-times";
import type { Feed, FeedFetchTimes, Table } from "../models";
import {
  discoverFeeds,
  type FeedCandidate,
  fetchFeedTimes,
  importOpml,
  type OpmlImportResult,
  previewSubscription,
  type SubscriptionPreview,
  subscribe,
} from "../online";
import { feedListPath } from "../settings";
import { lastPendingId } from "../sync/queue";
import { type CoreContext, throwIfSessionEnded } from "./context";
import { requireLocalWorkspace } from "./feed-writes";
import type { FolderIdRemaps } from "./folder-ids";
import { enqueueListSettingsRemoval } from "./settings";
import { pushOperations } from "./sync";

export class OnlineActions {
  readonly #ctx: CoreContext;
  readonly #folderIds: FolderIdRemaps;
  readonly #feedTimesRefreshes = new Map<string, Promise<FeedFetchTimes | null>>();

  constructor(ctx: CoreContext, folderIds: FolderIdRemaps) {
    this.#ctx = ctx;
    this.#folderIds = folderIds;
    ctx.onSessionEnd(() => this.#feedTimesRefreshes.clear());
  }

  /** 購読詳細に出す取得時刻を更新する。同じフィードの更新が並んだら、応答を共有する */
  async refreshFeedFetchTimes(feedId: string): Promise<FeedFetchTimes | null> {
    this.#ctx.requireSignedIn();
    const existing = this.#feedTimesRefreshes.get(feedId);
    if (existing !== undefined) return existing;
    const session = this.#ctx.session;
    const running = (async () => {
      await this.#ctx.confirmSameUser(session);
      const times = await fetchFeedTimes(this.#ctx.api, feedId, session);
      if (times === null) return null;
      return this.#ctx.db.transaction(async (tx) => {
        throwIfSessionEnded(session);
        return (await putStoredFeedFetchTimes(tx, feedId, times)) ? times : null;
      });
    })().finally(() => {
      if (this.#feedTimesRefreshes.get(feedId) === running) this.#feedTimesRefreshes.delete(feedId);
    });
    this.#feedTimesRefreshes.set(feedId, running);
    return running;
  }

  /** サイトの URL から、購読できるフィードの候補を探す */
  discoverFeeds(url: string): Promise<FeedCandidate[]> {
    this.#ctx.requireSignedIn();
    return discoverFeeds(this.#ctx.api, url, this.#ctx.session);
  }

  /**
   * 購読する前に、URL を購読したときに入るもの（ふつうのフィードか、一覧のページで見つかる記事）を
   * 調べる。sendo の状態は変えない
   */
  previewSubscription(url: string): Promise<SubscriptionPreview> {
    this.#ctx.requireSignedIn();
    return previewSubscription(this.#ctx.api, url, this.#ctx.session);
  }

  /**
   * フィードを購読し、手元にもすぐ入れる（記事は次の同期で届く）。folderId には、手元で作った
   * ばかりのフォルダも渡せる。まだ sendo に作っていなければ、フォルダなしで購読してから、
   * 操作キューでそのフォルダに移す（フォルダを作る操作のあとに送る）。
   *
   * sitemapPrefixes は、プレビューがサイトマップの区切りの候補を返した URL で、選んだ区切り（1〜5 個）。
   * 渡すとサイトマップの方式のフィードとして購読する。null なら付けない（ふつうのフィードか、カードの方式）。
   *
   * 返すのは手元の状態（応答を待っている間にした操作を重ねたもの）。待っている間に購読を
   * やめていれば null。
   */
  async subscribe(
    url: string,
    folderId: string | null = null,
    workspace: string | null | { useDefault: true } = null,
    sitemapPrefixes: readonly string[] | null = null,
  ): Promise<Feed | null> {
    this.#ctx.requireSignedIn();
    const workspaceId = typeof workspace === "string" ? workspace : null;
    const { feed, workspacesChanged } = await this.#online(
      async (signal) => {
        const wanted = folderId === null ? null : this.#folderIds.resolve(folderId);
        // 呼ぶ前に積んだフォルダの作成は、ここまでに送ってある。sendo にあるフォルダにだけ、
        // そのまま購読する（あとから作った、断られて消えたフォルダには、購読してから移す）
        const ready = wanted !== null && (await this.#isFolderOnSendo(wanted));
        return subscribe(
          this.#ctx.db,
          this.#ctx.api,
          { url, folderId: ready ? wanted : null, workspaceId, sitemapPrefixes },
          signal,
          async (tx, feed) => {
            // sendo はすでに購読していたフィードのフォルダを変えずに返すので、ここで移す。
            // ただし、待っている間にこのフィードを操作していたら（移動、購読の停止）、そちらを採る。
            // 移す先のフォルダを待っている間に消していたら、移さない（フォルダなしのまま）。
            // 待っている間の操作は、この列が空くまで送られないので、必ずキューに残っている
            const [later] = await tx.all<{ id: number }>(
              "select id from pending_ops where key = ? and kind in ('moveFeed', 'unsubscribe') limit 1",
              [feed.id],
            );
            const [target] =
              wanted === null
                ? [{ id: null }]
                : await tx.all<{ id: string }>("select id from folders where id = ?", [wanted]);
            if (feed.folderId !== wanted && later === undefined && target !== undefined) {
              await this.#ctx.enqueue(
                tx,
                { kind: "moveFeed", feedId: feed.id, folderId: wanted },
                true,
              );
            }
          },
        );
      },
      async (tx) => {
        if (workspaceId !== null) await requireLocalWorkspace(tx, workspaceId);
      },
    );
    this.#ctx.emit(new Set<Table>(workspacesChanged ? ["feeds", "workspaces"] : ["feeds"]));
    return feed;
  }

  /** 手元にあり、作る操作をもう送り終えたフォルダか（sendo にもある） */
  async #isFolderOnSendo(folderId: string): Promise<boolean> {
    const rows = await this.#ctx.db.all(
      `select 1 from folders where id = ?1 and not exists (
         select 1 from pending_ops where kind = 'createFolder' and key = ?1
       )`,
      [folderId],
    );
    return rows.length > 0;
  }

  /** OPML を取り込む。sendo が順に登録し、フィードと記事は次からの同期で届く */
  importOpml(xml: string): Promise<OpmlImportResult> {
    this.#ctx.requireSignedIn();
    return this.#online((signal) => importOpml(this.#ctx.api, xml, signal));
  }

  /** Discord の購読をやめる。記事の削除は、スター付きも含めて次の差分同期で届く。 */
  unsubscribeDiscord(userId: string, feedId: string): Promise<void> {
    return this.#removeDiscordSubscriptions(userId, async (signal) => {
      await unsubscribeDiscord(this.#ctx.api, feedId, signal);
      return [feedId];
    });
  }

  /** Discord との接続を解除する。解除する一覧は、送る前に sendo で確かめる。 */
  disconnectDiscord(userId: string): Promise<void> {
    return this.#removeDiscordSubscriptions(userId, async (signal) => {
      const { subscriptions } = await getDiscord(this.#ctx.api, signal);
      await this.#ctx.confirmSameUser(signal);
      await disconnectDiscord(this.#ctx.api, signal);
      return subscriptions.map(({ feedId }) => feedId);
    });
  }

  async #removeDiscordSubscriptions(
    userId: string,
    remove: (signal: AbortSignal) => Promise<string[]>,
  ): Promise<void> {
    if (this.#ctx.user?.id !== userId) {
      throw new ApiError("unauthorized", "別のユーザーでログインしていたので、送らなかった");
    }
    const removed = await this.#online(async (signal) => {
      const feedIds = await remove(signal);
      return this.#ctx.db.transaction(async (tx) => {
        throwIfSessionEnded(signal);
        return enqueueListSettingsRemoval(this.#ctx, tx, feedIds.map(feedListPath), true);
      });
    });
    if (removed) this.#ctx.emit(new Set<Table>(["settings"]));
  }

  /**
   * 通信が要る操作を、呼んだ順を守って行う。呼んだ時点までに積んだ操作を先に送り、そのあとに
   * 積んだ操作は、この操作が終わるまで送らない（応答を書き込むときに、上に重ね直す）。
   * sendo とのやり取りの列の中で行う。
   */
  async #online<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    prepare?: (tx: Executor) => Promise<void>,
  ): Promise<T> {
    const signal = this.#ctx.session;
    const barrier = this.#ctx.openBarrier();
    // 呼ぶ前に始めた書き込みは、まだ積み終えていなくても、DB の列ではこれより前に並んでいる。
    // 列の中で、それらを含む最後の番号まで境界を上げる（あとから呼んだ書き込みより前に済む）
    const ready = this.#ctx.db.transaction(async (tx) => {
      barrier.id = Math.max(barrier.id, await lastPendingId(tx));
      await prepare?.(tx);
    });
    ready.catch(() => undefined);
    try {
      return await this.#ctx.exclusive(async () => {
        await ready;
        // 別のユーザーでログインしていたら、頼まれた操作（前のユーザーのためのもの）は送らない
        if ((await this.#ctx.confirmUser(signal)) !== signal) {
          throw new ApiError("unauthorized", "別のユーザーでログインしていたので、送らなかった");
        }
        // 呼んだ時点までの操作と、先に呼んだ通信が要る操作が積んだ操作を、先に送る
        await pushOperations(
          this.#ctx,
          this.#folderIds,
          signal,
          (id) => id <= barrier.id || this.#ctx.isOnlineOp(id),
        );
        return fn(signal);
      });
    } finally {
      this.#ctx.closeBarrier(barrier);
    }
  }
}
