import { test } from "@playwright/test";

/** 一時的な診断：記事の画面の中の要素の大きさの変化と、スクロールを、時刻つきでログに出す */
export function useDiag() {
  test.beforeEach(async ({ page }, info) => {
    await page.addInitScript(() => {
      const t0 = performance.now();
      const now = () => Math.round(performance.now() - t0);
      const name = (n: Element) => {
        const cls = typeof n.className === "string" ? n.className.split(" ")[0] : "";
        const text = n.childElementCount === 0 ? (n.textContent ?? "").slice(0, 12) : "";
        return `${n.nodeName.toLowerCase()}.${cls}[${text}]`;
      };
      const seen = new WeakSet<Element>();
      const ro = new ResizeObserver((entries) => {
        for (const e of entries) {
          if (!seen.has(e.target)) {
            seen.add(e.target);
            continue;
          }
          const r = e.target.getBoundingClientRect();
          console.log(`[diag ${now()}] resize ${name(e.target)} h=${r.height} y=${r.y}`);
        }
      });
      const watch = (root: Element) => {
        for (const el of [root, ...root.querySelectorAll("*")]) {
          if (el.closest(".article-view .content")) ro.observe(el);
        }
      };
      new MutationObserver((records) => {
        for (const rec of records)
          for (const n of rec.addedNodes) {
            if (n instanceof Element) {
              watch(n);
              if (n.closest(".article-view .content"))
                console.log(`[diag ${now()}] added ${name(n)}`);
            }
          }
      }).observe(document, { childList: true, subtree: true });
      document.addEventListener(
        "scroll",
        (ev) => {
          const t = ev.target as Element | Document;
          const top = t instanceof Document ? window.scrollY : (t as Element).scrollTop;
          console.log(`[diag ${now()}] scroll ${t instanceof Document ? "window" : name(t)} ${top}`);
        },
        true,
      );
      document.fonts.addEventListener("loadingdone", () => console.log(`[diag ${now()}] fonts done`));
    });
    page.on("console", (m) => {
      if (m.text().startsWith("[diag")) console.log(`${info.title.slice(0, 20)} ${m.text()}`);
    });
  });
}

export async function mark(page: import("@playwright/test").Page, label: string): Promise<void> {
  const value = await page.evaluate(() => Math.round(performance.now()));
  console.log(`[mark] ${label} page-t=${value}`);
}
