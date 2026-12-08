/**
 * 記事の閲覧と、元の記事やリンクを開いたことの記録（docs/decisions/activity.md）。手元に覚え、操作キューに積む
 * （送るのは同期）。ReaderCore の窓口から呼ぶ。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。閲覧を始めたときと
 * 違うユーザーなら、何も書かない。
 */
import { type LinkKind, linkEventId, normalizeLinkUrl } from "../activity-links";
import {
  type ArticleViewMemo,
  beginArticleView,
  pruneArticleViews,
  updateArticleView,
} from "../db/article-views";
import { setSetting } from "../db/settings";
import { LAST_OPENED_KEY } from "./content";
import { type CoreContext, throwIfSessionEnded } from "./context";

/** 閲覧を始めたときに返す、閲覧の覚え（docs/decisions/activity.md の 4）と、そのときのユーザー */
export interface ArticleViewStart extends ArticleViewMemo {
  userId: string;
}

/**
 * 画面が積む閲覧の値。読んでいた時間は「覚えの値＋画面で数えた分」、どこまで読んだかは「覚えの値と
 * 測った値の大きいほう」。touchedAt は覚えの更新した時刻（ふつうは今。操作のない 10 分で終えたときは
 * 最後の操作の時刻）
 */
export interface ArticleViewValues {
  userId: string;
  articleId: string;
  eventId: string;
  startedAt: number;
  activeMs: number;
  depth: number;
  touchedAt: number;
}

/** 元の記事を開いたこと、本文のリンクを押したこと（docs/decisions/activity.md の 6） */
export interface LinkOpenInput {
  articleId: string;
  kind: LinkKind;
  /** 開いた先の URL（整える前） */
  url: string;
  /** 閲覧の中で開いたなら、その閲覧のイベント ID。閲覧がなければ null */
  viewEventId: string | null;
  /** 閲覧を始めたときのユーザー。null なら今のユーザー */
  userId: string | null;
}

export class ReadingActivity {
  readonly #ctx: CoreContext;

  constructor(ctx: CoreContext) {
    this.#ctx = ctx;
  }

  /**
   * 記事の閲覧を始める（docs/decisions/activity.md の 1、4）。最後に開いた記事（いま開いている記事）
   * として手元に覚え、その本文を上限のために消さない（docs/decisions/local-first.md の「記事の本文」）。
   * 10 分以内に同じ記事の覚えがあれば、その続きを返す。なければ新しい閲覧を作る。操作は積まない
   */
  async beginArticleView(
    articleId: string,
    eventId: string = crypto.randomUUID(),
  ): Promise<ArticleViewStart> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const user = this.#ctx.user;
    if (user === null) throw new Error("ログインしていない");
    return this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await setSetting(tx, LAST_OPENED_KEY, articleId);
      const memo = await beginArticleView(tx, { articleId, eventId, now: this.#ctx.now() });
      return { userId: user.id, ...memo };
    });
  }

  /**
   * 閲覧の覚えの値と更新した時刻だけを書き、操作は積まない（積む値が増えていないときの 60 秒ごと。
   * docs/decisions/activity.md の 4）。閲覧を始めたときと違うユーザーなら、何もしない
   */
  async touchArticleView(view: ArticleViewValues): Promise<void> {
    await this.#writeArticleView(view, false);
  }

  /**
   * 閲覧の値を、覚えと操作キューの両方に書く（docs/decisions/activity.md の 5）。閲覧を始めたときと
   * 違うユーザーなら、何もしない
   */
  async recordArticleView(view: ArticleViewValues): Promise<void> {
    await this.#writeArticleView(view, true);
  }

  /**
   * 元の記事を開いたこと、本文のリンクを押したことを積む（docs/decisions/activity.md の 6）。
   * URL は整えた文字列にし、http ／ https でないものと 2,048 文字を超えるものは積まない。閲覧の中で
   * 開いたなら（viewEventId がある）、イベント ID は閲覧のイベント ID と URL から決め、同じ組なら
   * 同じ ID にする。閲覧がなければ、押すたびに新しい ID（eventId。代表が入れ替わって送り直すときも
   * 同じ ID になるよう、画面の窓口が作って渡す）にする。userId を渡したら、そのユーザーのときだけ
   * 積む（閲覧を始めたときのユーザー）
   */
  async recordLinkOpen(input: LinkOpenInput, eventId: string = crypto.randomUUID()): Promise<void> {
    const url = normalizeLinkUrl(input.url);
    if (url === null || this.#ctx.user === null) return;
    const userId = input.userId ?? this.#ctx.user.id;
    if (this.#ctx.user.id !== userId) return;
    const id = input.viewEventId === null ? eventId : await linkEventId(input.viewEventId, url);
    const openedAt = new Date(this.#ctx.now()).toISOString();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      if (session.aborted || this.#ctx.user?.id !== userId) return;
      await this.#ctx.enqueue(tx, {
        kind: "recordActivity",
        events: [
          { id, type: "link_opened", articleId: input.articleId, openedAt, kind: input.kind, url },
        ],
      });
    });
  }

  async #writeArticleView(input: ArticleViewValues, enqueue: boolean): Promise<void> {
    if (this.#ctx.user === null || this.#ctx.user.id !== input.userId) return;
    // 画面は単調な時計で数えるので、ミリ秒に端数がある。手元の表は整数だけを受ける
    const whole = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);
    const view: ArticleViewValues = {
      ...input,
      startedAt: whole(input.startedAt),
      activeMs: whole(input.activeMs),
      depth: Math.min(100, whole(input.depth)),
      touchedAt: whole(input.touchedAt),
    };
    const session = this.#ctx.session;
    const userId = view.userId;
    await this.#ctx.db.transaction(async (tx) => {
      // 書き込みが列で待っている間にユーザーが替わったら、前の人の閲覧を書かない
      if (session.aborted || this.#ctx.user?.id !== userId) return;
      await updateArticleView(tx, {
        articleId: view.articleId,
        eventId: view.eventId,
        startedAt: view.startedAt,
        activeMs: view.activeMs,
        depth: view.depth,
        updatedAt: view.touchedAt,
      });
      await pruneArticleViews(tx, this.#ctx.now());
      if (!enqueue) return;
      await this.#ctx.enqueue(tx, {
        kind: "recordActivity",
        events: [
          {
            id: view.eventId,
            type: "article_opened",
            articleId: view.articleId,
            startedAt: new Date(view.startedAt).toISOString(),
            activeSeconds: Math.floor(view.activeMs / 1000),
            depth: view.depth,
          },
        ],
      });
    });
  }
}
