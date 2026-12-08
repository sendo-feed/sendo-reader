/**
 * 古い記事の記事のタグを補う（docs/decisions/tags.md の 2）。ReaderCore の窓口から呼び、同期のあとに sync が呼ぶ。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。走っている回は、
 * ログアウトとユーザーの切り替えで忘れる（onSessionEnd）。
 */
import { ApiError, type SendoApi } from "../api/client";
import {
  getTagBackfillProgress,
  putArticleTag,
  setTagBackfillProgress,
  type TagBackfillProgress,
} from "../db/tags";
import type { Table } from "../models";
import type { CoreContext } from "./context";

export class TagBackfill {
  readonly #ctx: CoreContext;
  /** 古い記事の記事のタグを補っている回（docs/decisions/tags.md の 2） */
  #backfilling: Promise<void> | null = null;

  constructor(ctx: CoreContext) {
    this.#ctx = ctx;
    ctx.onSessionEnd(() => {
      this.#backfilling = null;
    });
  }

  /**
   * 古い記事の記事のタグを補う（docs/decisions/tags.md の 2）。補う印があり、補う対象を決めて
   * あれば（同期を最後まで取り終えていれば）、残りのタグごとに GET /articles?tagId を 1 ページずつ
   * 読み、手元にある記事の記事のタグを置く。1 ページの読み書きは、同期と同じ列（ctx.exclusive）で
   * 流すので、その間に差分の取り込みは入らない。ページの間には、ほかの同期や操作が入る。
   * 届かないなどで失敗したら投げて、次の同期のあとに、残した進み具合の続きから読む（タグが
   * なくなったときと、残したカーソルを断られたときの扱いは #backfillTagPage）。同期のあとに
   * sync が呼ぶ。走っている最中に頼まれたら、その結果を返す
   */
  backfillArticleTags(): Promise<void> {
    if (this.#backfilling !== null) return this.#backfilling;
    const session = this.#ctx.session;
    // この回でカーソルを断られて 1 ページめから読み直したタグ（2 度めは飛ばす）
    const restarted = new Set<string>();
    const running = (async () => {
      while (await this.#ctx.exclusive(() => this.#backfillTagPage(session, restarted))) {
        // 1 ページごとに列を明け渡す
      }
    })().finally(() => {
      if (this.#backfilling === running) this.#backfilling = null;
    });
    this.#backfilling = running;
    return running;
  }

  /**
   * 補う 1 ページを読んで書く。続きがあれば true。タグがない（404）なら、そのタグを飛ばす。残した
   * カーソルを断られたら、この回で 1 度だけ、そのタグを 1 ページめから読み直す。そのほかの失敗
   * （届かない、sendo の 5xx、読み直してもまた断られた、など）は投げて、次の同期のあとに同じ
   * ところから読む（docs/decisions/tags.md の 2）
   */
  async #backfillTagPage(session: AbortSignal, restarted: Set<string>): Promise<boolean> {
    if (session.aborted || this.#ctx.user === null) return false;
    const progress = await getTagBackfillProgress(this.#ctx.db);
    if (progress === null) return false;
    const save = (next: TagBackfillProgress) =>
      this.#ctx.db.transaction(async (tx) => {
        session.throwIfAborted();
        await setTagBackfillProgress(tx, next);
      });
    const [tagId, ...rest] = progress.tagIds;
    if (tagId === undefined) {
      await save(progress);
      return false;
    }
    let page: Awaited<ReturnType<SendoApi["taggedArticles"]>>;
    try {
      page = await this.#ctx.api.taggedArticles(tagId, progress.cursor, session);
    } catch (error) {
      // そのあいだにタグが消えたら、そのタグは飛ばす
      if (error instanceof ApiError && error.kind === "not_found") {
        await save({ tagIds: rest, cursor: null });
        return true;
      }
      // 残したカーソルを断られたら（sendo の更新で形が変わった、など）、そのタグを最初から読む。
      // この回で読み直したのにまた断られたら、この回は止める（行き来を繰り返さない）
      if (
        error instanceof ApiError &&
        error.status === 400 &&
        progress.cursor !== null &&
        !restarted.has(tagId)
      ) {
        restarted.add(tagId);
        await save({ tagIds: progress.tagIds, cursor: null });
        return true;
      }
      throw error;
    }
    const wrote = await this.#ctx.db.transaction(async (tx) => {
      session.throwIfAborted();
      let wrote = false;
      for (const item of page.items) {
        // 記事そのものは足さない。手元にある記事の分だけを置く
        const [local] = await tx.all("select 1 from articles where id = ?", [item.articleId]);
        if (local === undefined) continue;
        for (const row of item.tags) {
          if (row.articleId !== item.articleId) continue;
          await putArticleTag(tx, row);
          wrote = true;
        }
      }
      await setTagBackfillProgress(
        tx,
        page.nextCursor === null
          ? { tagIds: rest, cursor: null }
          : { tagIds: progress.tagIds, cursor: page.nextCursor },
      );
      return wrote;
    });
    if (wrote) this.#ctx.emit(new Set<Table>(["tags"]));
    return true;
  }
}
