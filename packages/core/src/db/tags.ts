import type { ArticleTag, ArticleTagLabel, Tag } from "../models";
import type { Executor } from "./database";
import { deleteSetting, getSetting, setSetting } from "./settings";

/**
 * 古い記事の記事のタグを補うかの印（docs/decisions/tags.md の 2）。sendo がタグを返したページを
 * 初めて受け取ったときに置き、置いたら消さない（ログアウトとユーザーの切り替えで、ほかの設定と
 * 一緒に消える）。
 * - pending：補う（タグを返したページを、カーソル付きで求めていた）
 * - done：補い終えたか、補わない（カーソルなしで求めていた）
 */
export const TAGS_BACKFILL_KEY = "tags.backfill";

/**
 * 補う進み具合。補う印を置いた同期を取り終えたときに、補う対象のタグを決めて置く。
 * tagIds は残りのタグ（先頭を読んでいる）、cursor は先頭のタグの次のページのカーソル
 */
export const TAGS_BACKFILL_PROGRESS_KEY = "tags.backfillProgress";

export interface TagBackfillProgress {
  tagIds: string[];
  cursor: string | null;
}

export async function putTag(tx: Executor, tag: Tag): Promise<void> {
  await tx.run(
    `insert into tags (id, name, description, created_at) values (?, ?, ?, ?)
     on conflict (id) do update set
       name = excluded.name, description = excluded.description, created_at = excluded.created_at`,
    [tag.id, tag.name, tag.description, tag.createdAt],
  );
}

export async function removeTag(tx: Executor, id: string): Promise<void> {
  await tx.run("delete from tags where id = ?", [id]);
}

/**
 * 記事のタグを書く。タグと記事の組は sendo で一意なので、同じ組の別の ID の行が手元に残っていたら
 * （消した印を受け取りそこねた、など）、置き換える
 */
export async function putArticleTag(tx: Executor, row: ArticleTag): Promise<void> {
  await tx.run("delete from article_tags where article_id = ? and tag_id = ? and id <> ?", [
    row.articleId,
    row.tagId,
    row.id,
  ]);
  await tx.run(
    `insert into article_tags (id, tag_id, article_id, kind, attached) values (?, ?, ?, ?, ?)
     on conflict (id) do update set
       tag_id = excluded.tag_id, article_id = excluded.article_id, kind = excluded.kind,
       attached = excluded.attached`,
    [row.id, row.tagId, row.articleId, row.kind, row.on ? 1 : 0],
  );
}

export async function removeArticleTag(tx: Executor, id: string): Promise<void> {
  await tx.run("delete from article_tags where id = ?", [id]);
}

/** タグと記事のタグを消す（最初から取り直した行で置き換えるとき） */
export async function clearTags(tx: Executor): Promise<void> {
  await tx.run("delete from article_tags");
  await tx.run("delete from tags");
}

/**
 * sendo がタグを返したページを受け取ったら、そのページを書くトランザクションの中で呼ぶ。印がまだ
 * なければ、そのページをカーソル付きで求めていたかで、補うかを決めて置く（docs/decisions/tags.md
 * の 2）
 */
export async function noteTagsPage(tx: Executor, requestedWithCursor: boolean): Promise<void> {
  if ((await getSetting(tx, TAGS_BACKFILL_KEY)) !== null) return;
  await setSetting(tx, TAGS_BACKFILL_KEY, requestedWithCursor ? "pending" : "done");
}

/**
 * 同期を最後まで取り終えたときに、そのトランザクションの中で呼ぶ。補う印があり、まだ対象を決めて
 * いなければ、そのとき手元にあるタグ（作った順）を対象にする
 */
export async function fixTagBackfillTargets(tx: Executor): Promise<void> {
  if ((await getSetting(tx, TAGS_BACKFILL_KEY)) !== "pending") return;
  if ((await getSetting(tx, TAGS_BACKFILL_PROGRESS_KEY)) !== null) return;
  const rows = await tx.all<{ id: string }>("select id from tags order by created_at, id");
  const progress: TagBackfillProgress = { tagIds: rows.map((row) => row.id), cursor: null };
  await setSetting(tx, TAGS_BACKFILL_PROGRESS_KEY, JSON.stringify(progress));
}

/** 補う進み具合。補う印がないか、まだ対象を決めていなければ null */
export async function getTagBackfillProgress(db: Executor): Promise<TagBackfillProgress | null> {
  if ((await getSetting(db, TAGS_BACKFILL_KEY)) !== "pending") return null;
  const raw = await getSetting(db, TAGS_BACKFILL_PROGRESS_KEY);
  return raw === null ? null : (JSON.parse(raw) as TagBackfillProgress);
}

/** 進み具合を置く。残りのタグがなければ、補い終えた印に替える */
export async function setTagBackfillProgress(
  tx: Executor,
  progress: TagBackfillProgress,
): Promise<void> {
  if (progress.tagIds.length === 0) {
    await setSetting(tx, TAGS_BACKFILL_KEY, "done");
    await deleteSetting(tx, TAGS_BACKFILL_PROGRESS_KEY);
    return;
  }
  await setSetting(tx, TAGS_BACKFILL_PROGRESS_KEY, JSON.stringify(progress));
}

/**
 * 記事に付いているタグを、タグを作った順に読む。付いているのは、付け方によらず on の行。タグの行が
 * 手元にない記事のタグ（タグの行より先に届いた、タグが消えた）は出さない
 */
export function listArticleTagLabels(db: Executor, articleId: string): Promise<ArticleTagLabel[]> {
  return db.all<ArticleTagLabel>(
    `select tags.id as tagId, tags.name as name
       from article_tags join tags on tags.id = article_tags.tag_id
       where article_tags.article_id = ? and article_tags.attached = 1
       order by tags.created_at, tags.id`,
    [articleId],
  );
}
