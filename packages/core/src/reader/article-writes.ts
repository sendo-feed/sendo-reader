/**
 * 記事への書き込み：既読・未読、スター、まとめて既読、記事のタグの手直し、あとで読むページの保存。手元にすぐ
 * 反映し、操作キュー（sync/operations/ の操作）に積む。送るのは同期。ReaderCore の窓口から呼ぶ。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。書き込みが DB の
 * 列で待っている間にログインし直したら、前のアカウントの操作を積まない。
 */
import { ApiError } from "../api/client";
import { countSavedPages, getSavedPage } from "../db/saved-pages";
import { getSetting } from "../db/settings";
import { CURSOR_KEY } from "../db/synced";
import { listArticleTagViews } from "../db/tags";
import { workspaceSubscriptions } from "../db/workspaces";
import type { SavedPage, Table } from "../models";
import {
  normalizeSavedUrl,
  SAVED_ID_PATTERN,
  SAVED_PAGE_LIMIT,
  SAVED_TITLE_LIMIT,
  savedPageId,
} from "../saved";
import {
  type ArticleTagState,
  type MarkReadScope,
  type Operation,
  scopeCondition,
} from "../sync/ops";
import { getCompleteCursor } from "../sync/pull";
import { type CoreContext, throwIfSessionEnded } from "./context";
import { writeOperation } from "./write";

/** まとめて既読にする記事を、範囲の一部に絞る（どれも渡さなければ、範囲のすべて） */
export interface MarkAllReadOptions {
  /** 省略はすべて、空配列は表示対象なし。 */
  workspaceIds?: readonly string[] | undefined;
  /** 画面の表示中の購読を、ワーカーへ頼んだ瞬間に固定する場合に渡す。 */
  subscriptionIds?: readonly string[] | undefined;
  /** 最後に画面へ出した未読数と同じ時点のカーソル。 */
  expectedCursor?: string | null | undefined;
  /** この時刻（ミリ秒）より前に公開された記事だけ */
  publishedBefore?: number;
}

export class ArticleWrites {
  readonly #ctx: CoreContext;

  constructor(ctx: CoreContext) {
    this.#ctx = ctx;
  }

  /** 購読していないページも、URL から手元に保存してあとで同期する。 */
  async savePage(rawUrl: string, rawTitle?: string): Promise<SavedPage> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const url = normalizeSavedUrl(rawUrl);
    if (url === null)
      throw new ApiError("invalid", "保存には HTTP または HTTPS の URL を入れてください。");
    const title = rawTitle?.trim() || null;
    if (title !== null && title.length > SAVED_TITLE_LIMIT) {
      throw new ApiError("invalid", `タイトルは ${SAVED_TITLE_LIMIT} 文字までです。`);
    }
    const id = await savedPageId(url);
    const page = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const existing = await getSavedPage(tx, id);
      if (existing !== null) return existing;
      if ((await countSavedPages(tx)) >= SAVED_PAGE_LIMIT) {
        throw new ApiError("invalid", `保存できるページは ${SAVED_PAGE_LIMIT} 件までです。`);
      }
      const saved = { id, url, title, savedAt: this.#ctx.now() };
      await this.#ctx.enqueue(tx, { kind: "setSavedPage", id, page: saved });
      return saved;
    });
    this.#ctx.emit(new Set<Table>(["savedPages"]));
    return page;
  }

  /** 保存したページを消す */
  unsavePage(id: string): Promise<void> {
    if (!SAVED_ID_PATTERN.test(id)) throw new RangeError("保存ページの ID が正しくありません。");
    return writeOperation(this.#ctx, { kind: "setSavedPage", id, page: null }, ["savedPages"]);
  }

  /** 記事を既読（true）／未読（false）にする */
  setRead(articleId: string, read: boolean): Promise<void> {
    return writeOperation(
      this.#ctx,
      { kind: "setArticleState", articleId, read, at: this.#ctx.now() },
      ["articles"],
    );
  }

  /**
   * いくつかの記事を、まとめて既読（true）／未読（false）にする（一覧を動かして通り過ぎた記事
   * など）。1 つのトランザクションで積み、変わったことは 1 回だけ知らせる。sendo へは記事ごとに送る
   */
  async setReadMany(articleIds: readonly string[], read: boolean): Promise<void> {
    if (articleIds.length === 0) return;
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      // 書き込みが DB の列で待っている間にログインし直したら、前のアカウントの操作を積まない
      throwIfSessionEnded(session);
      for (const articleId of new Set(articleIds)) {
        await this.#ctx.enqueue(tx, {
          kind: "setArticleState",
          articleId,
          read,
          at: this.#ctx.now(),
        });
      }
    });
    this.#ctx.emit(new Set<Table>(["articles"]));
  }

  /** 記事にスターを付ける（true）／外す（false） */
  setStarred(articleId: string, starred: boolean): Promise<void> {
    return writeOperation(
      this.#ctx,
      { kind: "setArticleState", articleId, starred, at: this.#ctx.now() },
      ["articles"],
    );
  }

  /**
   * まとめて既読にする。押した時点で手元で未読だった記事だけを既読にし、sendo にも同期済みの
   * 範囲（最後まで同期し終えたカーソル）までだけを頼む（sync.md の 6）。カーソルの範囲に入らない
   * 記事（そのあとに届いた、そのあとに手元で既読・未読を変えた）は、ID で頼む。未読がなければ
   * 何もしない。
   *
   * 既読にした記事の ID を返す（取り消すときは、setReadMany で未読に戻す）。options で、範囲の
   * 一部に絞れる（「1 日より古いもの」）。
   */
  async markAllRead(scope: MarkReadScope, options: MarkAllReadOptions = {}): Promise<string[]> {
    this.#ctx.requireSignedIn();
    if (options.workspaceIds !== undefined || options.subscriptionIds !== undefined)
      return this.#markWorkspaceRead(scope, options);
    const session = this.#ctx.session;
    const narrowed: string[] = [];
    const bounds: (number | string)[] = [];
    if (options.publishedBefore !== undefined) {
      narrowed.push("published_at < ?");
      bounds.push(options.publishedBefore);
    }
    const op = await this.#ctx.db.transaction(async (tx) => {
      // 書き込みが DB の列で待っている間にログインし直したら、前のアカウントの操作を積まない
      throwIfSessionEnded(session);
      // 範囲の一部だけのときは、カーソルでは頼めない（カーソルは範囲のすべてを既読にする）。
      // すべて ID で頼む
      const cursor = narrowed.length === 0 ? await getCompleteCursor(tx) : null;
      const [condition, params] = scopeCondition(scope);
      const unread = await tx.all<{ id: string; read_synced: number }>(
        `select id, read_synced from articles
         where ${["read_at is null", condition, ...narrowed].join(" and ")}`,
        [...params, ...bounds],
      );
      if (unread.length === 0) return null;
      const op: Operation = {
        kind: "markRead",
        scope,
        articleIds: unread.map((row) => row.id),
        cursor,
        extraIds: unread
          .filter((row) => cursor === null || row.read_synced === 0)
          .map((row) => row.id),
        at: this.#ctx.now(),
      };
      await this.#ctx.enqueue(tx, op);
      return op;
    });
    if (op === null) return [];
    this.#ctx.emit(new Set<Table>(["articles"]));
    return op.articleIds;
  }

  async #markWorkspaceRead(
    scope: MarkReadScope,
    { workspaceIds = [], subscriptionIds, publishedBefore, expectedCursor }: MarkAllReadOptions,
  ): Promise<string[]> {
    if (workspaceIds.length === 0 || subscriptionIds?.length === 0) return [];
    const session = this.#ctx.session;
    const ids = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const subscriptions =
        subscriptionIds === undefined
          ? await workspaceSubscriptions(tx, workspaceIds, "all" in scope ? {} : scope)
          : await tx.all<{ id: string; subscription_id: string }>(
              `select id, subscription_id from feeds
             where subscription_id in (select value from json_each(?)) order by subscription_id`,
              [JSON.stringify(subscriptionIds)],
            );
      if (subscriptions.length === 0) return [];
      // 一斉操作は完了したカーソルまで。時間で絞るときは選んだ記事 ID を直接使う。
      const completeCursor = await getCompleteCursor(tx);
      if (
        expectedCursor !== undefined &&
        (expectedCursor !== completeCursor || completeCursor !== (await getSetting(tx, CURSOR_KEY)))
      ) {
        throw new ApiError(
          "invalid",
          "同期が進みました。表示の更新後にやり直してください",
          400,
          "workspace_sync_changed",
        );
      }
      const cursor = publishedBefore === undefined ? completeCursor : null;
      if (publishedBefore === undefined && cursor === null) {
        throw new ApiError(
          "invalid",
          "同期が完了してから既読にしてください",
          400,
          "sync_incomplete",
        );
      }
      const unread = await tx.all<{ id: string }>(
        `select id from articles where read_at is null
           and feed_id in (select value from json_each(?1))
           and ((?2 is null and read_synced = 1) or published_at < ?2)`,
        [JSON.stringify(subscriptions.map(({ id }) => id)), publishedBefore ?? null],
      );
      if (unread.length === 0) return [];
      const articleIds = unread.map(({ id }) => id);
      await this.#ctx.enqueue(tx, {
        kind: "markWorkspaceRead",
        subscriptionIds: subscriptions.map(({ subscription_id }) => subscription_id),
        articleIds,
        cursor,
        at: this.#ctx.now(),
      });
      return articleIds;
    });
    if (ids.length > 0) this.#ctx.emit(new Set<Table>(["articles"]));
    return ids;
  }

  /**
   * 記事のタグを手で付ける（on）／外す（off）／手直しを取り消して自動に戻す（auto）。手元にすぐ
   * 見せ、操作キューに積んで送る（docs/decisions/tags.md の 3）。今の見え方と同じになるだけなら
   * 積まない（付いているのに付ける、手直しがないのに戻す）
   *
   * @throws ApiError（not_found） 手元にないタグ
   * @throws RangeError state が on・off・auto のどれでもない
   */
  async setArticleTag(articleId: string, tagId: string, state: ArticleTagState): Promise<void> {
    if (state !== "on" && state !== "off" && state !== "auto") {
      throw new RangeError(`記事のタグの状態が正しくない：${String(state)}`);
    }
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const changed = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const current = (await listArticleTagViews(tx, articleId)).find((t) => t.tagId === tagId);
      if (current === undefined) throw new ApiError("not_found", "タグがありません。");
      const same =
        state === "auto"
          ? !current.manual
          : current.manual && current.attached === (state === "on");
      if (same) return false;
      await this.#ctx.enqueue(tx, { kind: "setArticleTag", articleId, tagId, state });
      return true;
    });
    if (changed) this.#ctx.emit(new Set<Table>(["tags"]));
  }
}
