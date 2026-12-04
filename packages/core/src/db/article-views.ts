import type { Executor } from "./database";

/**
 * 記事ごとの閲覧の覚え（docs/decisions/activity.md の 4）。閲覧を始めたときに作り、積むときと
 * 60 秒ごとに更新する。更新した時刻から 10 分以内に同じ記事を開いたら、同じイベント ID の続きにする
 *
 * 使うのは ReaderCore の beginArticleView（最後に開いた記事として覚え、10 分以内なら続きの覚えを返す）、
 * touchArticleView（覚えだけ。値は大きいほう、更新した時刻は届いた値）、recordArticleView（覚えと操作
 * キューの recordActivity）。積む頼みは始めたときのユーザーと比べ、違えば何もしない。操作キューでは、
 * 同じイベント ID の閲覧を値の大きいほうでまとめる。
 */
export interface ArticleViewMemo {
  articleId: string;
  eventId: string;
  startedAt: number;
  /** 読んでいた時間（ミリ秒） */
  activeMs: number;
  /** どこまで読んだか（0〜100） */
  depth: number;
  updatedAt: number;
}

/** 更新した時刻からこの長さを過ぎた覚えは、続きにしない */
export const ARTICLE_VIEW_CONTINUE_MS = 10 * 60 * 1000;

type Row = {
  article_id: string;
  event_id: string;
  started_at: number;
  active_ms: number;
  depth: number;
  updated_at: number;
};

function toMemo(row: Row): ArticleViewMemo {
  return {
    articleId: row.article_id,
    eventId: row.event_id,
    startedAt: row.started_at,
    activeMs: row.active_ms,
    depth: row.depth,
    updatedAt: row.updated_at,
  };
}

/**
 * 10 分を過ぎた覚えを消す。更新した時刻が今より先の覚え（時計が戻った）も、過ぎたものとして消す
 */
export async function pruneArticleViews(tx: Executor, now: number): Promise<void> {
  await tx.run("delete from article_views where updated_at <= ? or updated_at > ?", [
    now - ARTICLE_VIEW_CONTINUE_MS,
    now,
  ]);
}

/**
 * 記事の閲覧を始める。10 分以内の覚えがあれば、それを返して続きにする。なければ新しく作る
 */
export async function beginArticleView(
  tx: Executor,
  input: { articleId: string; eventId: string; now: number },
): Promise<ArticleViewMemo> {
  await pruneArticleViews(tx, input.now);
  const [row] = await tx.all<Row>("select * from article_views where article_id = ?", [
    input.articleId,
  ]);
  if (row !== undefined) return toMemo(row);
  const memo: ArticleViewMemo = {
    articleId: input.articleId,
    eventId: input.eventId,
    startedAt: input.now,
    activeMs: 0,
    depth: 0,
    updatedAt: input.now,
  };
  await tx.run(
    `insert into article_views
      (article_id, event_id, started_at, active_ms, depth, updated_at)
      values (?, ?, ?, ?, ?, ?)`,
    [memo.articleId, memo.eventId, memo.startedAt, memo.activeMs, memo.depth, memo.updatedAt],
  );
  return memo;
}

/**
 * 閲覧の値で覚えを更新する。読んでいた時間とどこまで読んだかは、それぞれ大きいほうを残す（足さない）。
 * 更新した時刻は届いた値にする。同じ記事で別のイベント ID の覚えがあれば（ほかのタブが、10 分を
 * 過ぎてから新しく始めた）、変えない。覚えがなければ（片付けやログインのし直しで消えた）、届いた値で
 * 作り直す
 */
export async function updateArticleView(tx: Executor, memo: ArticleViewMemo): Promise<void> {
  await tx.run(
    `insert into article_views
      (article_id, event_id, started_at, active_ms, depth, updated_at)
      values (?, ?, ?, ?, ?, ?)
      on conflict (article_id) do update set
        active_ms = max(article_views.active_ms, excluded.active_ms),
        depth = max(article_views.depth, excluded.depth),
        updated_at = excluded.updated_at
      where article_views.event_id = excluded.event_id`,
    [memo.articleId, memo.eventId, memo.startedAt, memo.activeMs, memo.depth, memo.updatedAt],
  );
}

/** ログアウトとユーザーの切り替えで消す */
export async function clearArticleViews(tx: Executor): Promise<void> {
  await tx.run("delete from article_views");
}
