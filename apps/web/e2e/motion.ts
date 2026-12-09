import type { Page } from "@playwright/test";

/**
 * 記事の中身が浮かび上がる動き（ArticleView.svelte の .content.fade-in。広い画面で記事を開いたときと
 * 読み込み直したとき。0.16 秒、縦に 0.375rem）が終わるのを待つ。動きは見出しと同時に始まり、動いて
 * いる間は中身の位置が端数で数 px ずれるので、位置を測る前に待つ。動きがなければ（狭い画面で一覧から
 * 開いたときなど）すぐ返す。記事の画面ごと入ってくる動き（.article-view の article-in）は待たない
 */
export async function articleContentSettled(page: Page): Promise<void> {
  await page
    .locator(".article-view .content")
    .evaluate((node) =>
      Promise.allSettled(node.getAnimations({ subtree: true }).map((motion) => motion.finished)),
    );
}
