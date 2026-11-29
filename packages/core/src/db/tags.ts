import type { ArticleTag, ArticleTagView, Tag } from "../models";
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
 * 送り終えた取り消しのあとに、手元の行を sendo の状態にする。手で付け外しした行だけを消す（自動の
 * 行は、送る前に届いた sendo の今の状態なので残す。docs/decisions/tags.md の 3）
 */
export async function removeManualArticleTag(
  tx: Executor,
  articleId: string,
  tagId: string,
): Promise<void> {
  await tx.run("delete from article_tags where article_id = ? and tag_id = ? and kind = 'manual'", [
    articleId,
    tagId,
  ]);
}

/**
 * 記事の画面に出すタグを、今あるタグごとに、タグを作った順に読む（docs/decisions/tags.md の 3・5）。
 * 届いた行に、記事とタグの組ごとに最後に積んだ手の操作（setArticleTag）を重ねる。
 * - 付いているのは、操作があれば on、なければ届いた行が on（付け方によらない）
 * - 手直しがあるのは、操作があれば on か off、なければ届いた行が manual
 * 取り消し（auto）を積んだ組は、付いていない・手直しがないものとして見せる。タグの行が手元にない
 * 記事のタグ（タグの行より先に届いた、タグが消えた）は出さない
 */
export async function listArticleTagViews(
  db: Executor,
  articleId: string,
): Promise<ArticleTagView[]> {
  const rows = await db.all<{ tagId: string; name: string; attached: number; manual: number }>(
    `with ops as (
       select json_extract(payload, '$.tagId') as tag_id, json_extract(payload, '$.state') as state
         from pending_ops
         where id in (
           select max(id) from pending_ops
             where kind = 'setArticleTag' and json_extract(payload, '$.articleId') = ?1
             group by key
         )
     )
     select tags.id as tagId, tags.name as name,
         case when ops.state is not null then ops.state = 'on'
           else coalesce(article_tags.attached, 0) = 1 end as attached,
         case when ops.state is not null then ops.state <> 'auto'
           else coalesce(article_tags.kind = 'manual', 0) end as manual
       from tags
         left join article_tags
           on article_tags.tag_id = tags.id and article_tags.article_id = ?1
         left join ops on ops.tag_id = tags.id
       order by tags.created_at, tags.id`,
    [articleId],
  );
  return rows.map((row) => ({ ...row, attached: row.attached === 1, manual: row.manual === 1 }));
}

/** 手元のタグを、作った順に読む */
export async function listTags(db: Executor): Promise<Tag[]> {
  return db.all<{ id: string; name: string; description: string; createdAt: number }>(
    `select id, name, description, created_at as createdAt from tags order by created_at, id`,
  );
}

/**
 * 記事に付いて見える記事のタグ（article_id、tag_id）を選ぶ SQL（docs/decisions/tags.md の 3）。届いた
 * 行のうち付いているもので、組に手の操作が積まれていないものと、組ごとに最後に積んだ手の操作が
 * 付けるものを合わせる（2 つは組が重ならない）。tag なら、どちらも tag_id = ? で絞る（params に、タグの ID を 2 回足す）
 */
export function visibleArticleTagsSql(tag: boolean): string {
  const byTag = (column: string) => (tag ? ` and ${column} = ?` : "");
  return `
    select at.article_id, at.tag_id from article_tags at
      where at.attached = 1${byTag("at.tag_id")}
        and not exists (
          select 1 from pending_ops p
            where p.kind = 'setArticleTag' and p.key = at.article_id || ' ' || at.tag_id
        )
    union all
    select json_extract(op.payload, '$.articleId'), json_extract(op.payload, '$.tagId')
      from pending_ops op
      where op.id in (select max(id) from pending_ops where kind = 'setArticleTag' group by key)
        and json_extract(op.payload, '$.state') = 'on'${byTag("json_extract(op.payload, '$.tagId')")}`;
}
