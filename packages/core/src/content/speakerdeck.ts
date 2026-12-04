/**
 * 記事の中の Speaker Deck のスライド（docs/decisions/embeds.md の 13）。
 *
 * sendo は、Speaker Deck のスライドの埋め込みを替えたリンクに、埋め込みの印（`a` の
 * `data-embed="speakerdeck:<ID>"`）を付けて渡す（sendo の docs/decisions/content.md の 2、32）。reader は、
 * この値だけを見てスライドを見分け、リンクの href や文字から照合しない。
 */

/** 埋め込みの印の値のうち、Speaker Deck のスライドのもの。ID は、小文字の 16 進のちょうど 24 文字か 32 文字 */
const SPEAKERDECK_EMBED = /^speakerdeck:([0-9a-f]{24}|[0-9a-f]{32})$/;

/**
 * 印の値が Speaker Deck のスライドの形なら、そのスライドの ID。そうでなければ null（知らないサービスも、
 * ID の形が違うものも、印がないものとして扱う）
 */
export function toSpeakerDeckSlideId(value: string | undefined): string | null {
  return value === undefined ? null : (SPEAKERDECK_EMBED.exec(value)?.[1] ?? null);
}
