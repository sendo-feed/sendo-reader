/**
 * 同期：手元の操作を sendo に送り（操作キュー）、そのあと差分を取り込む（sync/queue.ts の push、sync/pull.ts の
 * pull）。ReaderCore の窓口から呼ぶ。操作を送る手順（pushOperations）は、通信が要る操作（./online.ts）も使う。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。sendo とのやり取り
 * は入れ物の列（exclusive）に並べ、送ってよい操作は入れ物の区切り（pushLimit、isOnlineOp）で決める。走っている
 * 同期と、セッションに 1 回だけ取り直した印は、ログアウトとユーザーの切り替えで忘れる（onSessionEnd）。
 */
import { ACCOUNT_CHANGED, ApiError, apiVersionRefusal } from "../api/errors";
import type { Executor } from "../db/database";
import { getSettingsSeed, hasSyncedSetting, setSettingsSeed } from "../db/synced-settings";
import type { SettingItem, Table } from "../models";
import { confirmAutoTagging, confirmFetchState, type PullResult, pull } from "../sync/pull";
import { countPending, type PushResult, push } from "../sync/queue";
import type { ArticleContents } from "./content";
import type { CoreContext } from "./context";
import type { FolderIdRemaps } from "./folder-ids";
import type { ArticleTranslations } from "./translation";

/** 1 回の同期の結果 */
export interface SyncResult {
  push: PushResult;
  pull: PullResult;
}

/** 同期のあとに裏で動かすもの（同期の前後に、ほかの関心に知らせる） */
export interface SyncParts {
  content: ArticleContents;
  translations: ArticleTranslations;
  folderIds: FolderIdRemaps;
}

export class ReaderSync {
  readonly #ctx: CoreContext;
  readonly #parts: SyncParts;
  #syncing: Promise<SyncResult> | null = null;
  /**
   * 自動のタグを付けるかの値のない購読を、sendo から取り直し終えたか。セッションに 1 回だけ取り直す（届かなければ、
   * 次の同期でやり直す）。ログアウトとユーザーの切り替えで外す
   */
  #autoTaggingConfirmed = false;
  /**
   * 取得の状態を受け取っていない購読を、sendo から取り直し終えたか。セッションに 1 回だけ取り直す（届かなければ、
   * 次の同期でやり直す。docs/decisions/dashboard-issues.md の 5）。ログアウトとユーザーの切り替えで外す
   */
  #fetchStateConfirmed = false;

  constructor(ctx: CoreContext, parts: SyncParts) {
    this.#ctx = ctx;
    this.#parts = parts;
    ctx.onSessionEnd(() => {
      this.#syncing = null;
      this.#autoTaggingConfirmed = false;
      this.#fetchStateConfirmed = false;
    });
  }

  /**
   * 手元の操作を sendo に送り（操作キュー）、そのあと差分を取り込む。すでに同期中なら、
   * その結果を待つ（同時に 2 つは走らせない）。ログインしていなければ ApiError（unauthorized）。
   * 送る前に、sendo のセッションのユーザーを確かめる。セッションが切れていれば ApiError
   * （unauthorized）を投げ、手元のデータと操作は残す。別のユーザーなら、手元を消してそのユーザーで
   * 最初から同期する。操作を送れなかったら（届かない、など）、取り込まずに ApiError を投げる。
   * 操作は残る。
   */
  sync(): Promise<SyncResult> {
    if (this.#syncing !== null) return this.#syncing;
    const signal = this.#ctx.session;
    const running: Promise<SyncResult> = this.#ctx
      .exclusive(() => this.#runSync(signal))
      .finally(() => {
        if (this.#syncing === running) this.#syncing = null;
      });
    this.#syncing = running;
    // 同期を終えたら、裏で、未読の記事の全文を取っておく（同期の結果は待たせない）
    this.#parts.content.prefetchAfterSync(running);
    return running;
  }

  /** まだ sendo に送り終えていない操作の数 */
  countPending(): Promise<number> {
    return countPending(this.#ctx.db);
  }

  /**
   * 1 回の同期。途中で、名乗った手元のユーザーと違うと断られ、確かめ直したら別のユーザーだった（手元はもう消して
   * 新しいユーザーに替えてある。docs/decisions/local-first.md の 6）なら、新しいユーザーで最初から同期し直す。
   * 確かめ直しても同じユーザーなら、user_mismatch の失敗のまま投げる（操作は残る。スケジューラーが止めて待つ）
   */
  async #runSync(started: AbortSignal): Promise<SyncResult> {
    try {
      return await this.#runSyncOnce(started);
    } catch (error) {
      const switched =
        error instanceof ApiError && error.code === ACCOUNT_CHANGED && this.#ctx.user !== null;
      if (!switched) throw error;
      return this.#runSyncOnce(this.#ctx.session);
    }
  }

  async #runSyncOnce(started: AbortSignal): Promise<SyncResult> {
    this.#ctx.requireSignedIn();
    const syncNumber = this.#parts.translations.syncStarted();
    // 別のユーザーでログインしていたら、手元を消して、そのユーザーで最初から同期する
    const signal = await this.#ctx.confirmUser(started);
    const allow = (id: number) => {
      const limit = this.#ctx.pushLimit();
      return limit === null || id <= limit || this.#ctx.isOnlineOp(id);
    };
    const pushed = await pushOperations(this.#ctx, this.#parts.folderIds, signal, allow);
    let promoted = false;
    const pulled = await pull(this.#ctx.db, this.#ctx.api, {
      signal,
      onPage: (changed) => this.#ctx.emit(changed),
      onComplete: async (tx) => {
        if (!(await this.#promoteSettingsSeed(tx))) return [];
        promoted = true;
        return ["settings"];
      },
    });
    // 移行待ちの設定を積んだら、続けて送る（次の同期を待たない）
    if (promoted) {
      const again = await pushOperations(this.#ctx, this.#parts.folderIds, signal, allow);
      pushed.sent += again.sent;
      pushed.rejected.push(...again.rejected);
      pushed.remapped.push(...again.remapped);
    }
    // 自動のタグを付けるかの値のない購読（手元に残った行）があれば、sendo から取り直す（セッションに 1 回。
    // 届かなくても同期は失敗にせず、次の同期でやり直す。版が合わないと断られたときだけ、同期の失敗にする）
    if (!this.#autoTaggingConfirmed) {
      try {
        if (await confirmAutoTagging(this.#ctx.db, this.#ctx.api, signal)) {
          this.#ctx.emit(new Set<Table>(["feeds"]));
        }
        // 取り直している間にログインし直していたら、次のログインのために印を残さない
        if (!signal.aborted) this.#autoTaggingConfirmed = true;
      } catch (error) {
        // 版が合わないか、名乗ったユーザーと違うと断られたら、同期と同じく止める（同期の失敗にする。
        // docs/decisions/local-first.md の 6・7）
        if (signal.aborted || stopsSync(error)) throw error;
      }
    }
    // 取得の状態を受け取っていない購読（前の版で置いた購読）があれば、sendo から取り直す（セッションに 1 回。
    // 届かなくても同期は失敗にせず、次の同期でやり直す。docs/decisions/dashboard-issues.md の 5）
    if (!this.#fetchStateConfirmed) {
      try {
        if (await confirmFetchState(this.#ctx.db, this.#ctx.api, signal)) {
          this.#ctx.emit(new Set<Table>(["feeds"]));
        }
        if (!signal.aborted) this.#fetchStateConfirmed = true;
      } catch (error) {
        if (signal.aborted || stopsSync(error)) throw error;
      }
    }
    // 頼んだあとに始めた同期が終わったら、頼んだ印を外し、訳せなかったかを決める
    await this.#parts.translations.afterSync(syncNumber, signal);
    return { push: pushed, pull: pulled };
  }

  /**
   * 移行待ちの設定（前の版が localStorage に置いていたもの）のうち、手元にない名前だけを、操作
   * キューに積む（docs/decisions/settings.md の 9）。同期を最後まで終えたときに、同じ
   * トランザクションの中で呼ぶので、手元にない名前は、sendo にもない。ある名前は、届いたほうを
   * 採る。済んだら、移行待ちを消す。移行待ちがあったら true
   */
  async #promoteSettingsSeed(tx: Executor): Promise<boolean> {
    const seed = await getSettingsSeed(tx);
    if (seed === null) return false;
    const missing: SettingItem[] = [];
    for (const item of seed.items) {
      if (!(await hasSyncedSetting(tx, seed.deviceType, item.name))) missing.push(item);
    }
    if (missing.length > 0) {
      await this.#ctx.enqueue(tx, {
        kind: "setSettings",
        deviceType: seed.deviceType,
        put: missing,
        remove: [],
      });
    }
    await setSettingsSeed(tx, null);
    return true;
  }
}

/**
 * 同期の中の裏の取り直しの失敗のうち、同期の失敗にするもの：版が合わない断り、名乗ったユーザーと違う断り
 * （user_mismatch）、確かめ直したらユーザーが替わっていた（account_changed）
 */
function stopsSync(error: unknown): boolean {
  return (
    apiVersionRefusal(error) !== null ||
    (error instanceof ApiError &&
      (error.kind === "user_mismatch" || error.code === ACCOUNT_CHANGED))
  );
}

/**
 * 操作キューの操作のうち allow が通すものを sendo に送る。変わった表と断られた操作を知らせ、まとめたフォルダの
 * ID を覚える。sendo とのやり取りの列（ctx.exclusive）の中で呼ぶ
 */
export function pushOperations(
  ctx: CoreContext,
  folderIds: FolderIdRemaps,
  signal: AbortSignal,
  allow: (id: number) => boolean,
): Promise<PushResult> {
  return push(ctx.db, ctx.api, signal, {
    onChange: (tables) => ctx.emit(tables),
    onReject: (rejection) => ctx.emitRejection(rejection),
    onRemap: ({ from, to }) => folderIds.remember(from, to),
    allow,
  });
}
