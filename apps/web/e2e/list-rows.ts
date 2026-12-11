import type { Locator, Page } from "@playwright/test";

/**
 * 記事の一覧の、画面の位置にある行を取る道具。
 *
 * 一覧は、日付が変わる所に見出し（ArticleList.svelte の <h3>）を入れる。記事を「今から何分前」の時刻で
 * 作ると、0 時（ブラウザーの地域の時刻）を回って間もないときだけ、見出しが行の間に入る。
 * document.elementFromPoint で行を取ると、その位置に見出しが来たときに行が取れず、時刻によって落ちる
 * （Issue #592）。ここでは、見出しを飛ばして、その位置にかかる行（下の端がその位置より下にある最初の行）を
 * 取る。画面が「見出しのすぐ下に出ている行」と見るもの（lib/list/list-position.ts の anchor）と同じ取り方にする
 */

/**
 * 一覧で、ある高さにかかる記事の行の題。高さは、画面の上からの y か、一覧の見出し（header）の下の
 * 端からの距離 belowHeader で渡す（渡さなければ、見出しのすぐ下）。行がなければ null
 */
export function rowTitleAt(
  page: Page,
  at: { y: number } | { belowHeader: number } = { belowHeader: 0 },
): Promise<string | null> {
  return page.evaluate((at) => {
    const list = document.querySelector(".article-list");
    const y =
      "y" in at
        ? at.y
        : (list?.querySelector("header")?.getBoundingClientRect().bottom ?? 0) + at.belowHeader;
    for (const row of list?.querySelectorAll<HTMLElement>(".row[data-article]") ?? []) {
      const rect = row.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > y)
        return row.querySelector(".title")?.textContent ?? null;
    }
    return null;
  }, at);
}

/**
 * 一覧の欄 list を、見出しのすぐ下に出ている行の上の端が、見出しに distance だけ隠れるところまで、
 * およそ by だけ動かす。日付の見出しが入っても、見出しのすぐ下の行は上の端が隠れる（動かして
 * 通り過ぎた行として既読になる）
 */
export async function scrollListPastRow(list: Locator, by: number, distance = 20): Promise<void> {
  await list.evaluate(
    (el, { by, distance }) => {
      const top = el.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
      const rows = [...el.querySelectorAll<HTMLElement>(".row[data-article]")];
      // by だけ動かしたときに、見出しのすぐ下に来る行（rowTitleAt と同じく、高さのない行は飛ばす）
      const row = rows.find((row) => {
        const rect = row.getBoundingClientRect();
        return rect.height > 0 && rect.bottom - by > top;
      });
      if (row === undefined) return;
      el.scrollBy({ top: row.getBoundingClientRect().top - top + distance });
    },
    { by, distance },
  );
}
