import type { Page } from "@playwright/test";

/**
 * 記事の中身が浮かび上がる動き（ArticleView.svelte の .content.fade-in。0.16 秒、縦に 0.375rem）が
 * 終わるのを待つ。動いている間は、中身の位置が端数で数 px ずれるので、位置を測る前に待つ。CI のように
 * 遅い機械では、記事の見出しが出てからも動きが続いている
 */
export async function articleContentSettled(page: Page): Promise<void> {
  await page
    .locator(".article-view .content")
    .evaluate((node) =>
      Promise.all(node.getAnimations({ subtree: true }).map((motion) => motion.finished)),
    );
}
