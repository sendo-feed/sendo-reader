/**
 * 記事の中の YouTube の動画（docs/decisions/embeds.md の 8）。
 *
 * sendo は、YouTube の動画の埋め込みを替えたリンクに、埋め込みの印（`a` の `data-embed="youtube:<ID>"`）を
 * 付けて渡す（sendo の docs/decisions/content.md の 2、23）。reader は、この値だけを見て動画を見分け、
 * リンクの href や文字から照合しない。
 */

/** 埋め込みの印の値のうち、YouTube の動画のもの。ID は、ちょうど 11 文字の英数字・`_`・`-` */
const YOUTUBE_EMBED = /^youtube:([A-Za-z0-9_-]{11})$/;

/**
 * 印の値が YouTube の動画の形なら、その動画の ID。そうでなければ null（知らないサービスも、ID の形が
 * 違うものも、印がないものとして扱う）
 */
export function toYouTubeVideoId(value: string | undefined): string | null {
  return value === undefined ? null : (YOUTUBE_EMBED.exec(value)?.[1] ?? null);
}
