/**
 * 記事の中の Speaker Deck のスライドの枠の縦横比（docs/decisions/embeds.md の 13）。
 *
 * 枠は、表紙の画像の縦横比（幅 ÷ 高さ）にする。表紙がない、読めない、まだ読めていないときと、値が
 * 有限の正の値でないとき、0.5 より小さいか 3 より大きいときは 16:9 にする（0.5 と 3 ちょうどは通す）
 */

/** 表紙の縦横比が使えないときの縦横比 */
export const DEFAULT_SLIDE_ASPECT_RATIO = 16 / 9;
/** 表紙の縦横比として受ける範囲（両端を含む） */
export const MIN_SLIDE_ASPECT_RATIO = 0.5;
export const MAX_SLIDE_ASPECT_RATIO = 3;

/** 表紙の画像の大きさ（naturalWidth と naturalHeight）から、枠の縦横比を決める */
export function slideAspectRatio(width: number, height: number): number {
  const ratio = width / height;
  if (!Number.isFinite(ratio) || ratio <= 0) return DEFAULT_SLIDE_ASPECT_RATIO;
  if (ratio < MIN_SLIDE_ASPECT_RATIO || ratio > MAX_SLIDE_ASPECT_RATIO) {
    return DEFAULT_SLIDE_ASPECT_RATIO;
  }
  return ratio;
}
