// @ts-check
/**
 * YouTube の動画の隔離フレーム（docs/decisions/embeds.md の 10）。reader とは別のホスト名で配る。
 *
 * - URL のハッシュ（#id=<ID>）で受けた動画を、youtube-nocookie.com の埋め込みの iframe で出す。ID が
 *   11 文字の英数字・_・- でなければ、何も足さず、知らせも送らない（reader は 10 秒で失敗にする）
 * - 親（reader）からの挨拶（sendo:embed:hello）で親のオリジンを知り、中の iframe を足してから、
 *   そこにだけ sendo:embed:ready を 1 回送る。中の iframe の読み込みは待たない
 * - YouTube のスクリプトは、このページでは動かさない（動くのは、中の iframe の中だけ）
 * - 見た目は CSSOM で付ける（このページの CSP は、style 属性も <style> も許さない）
 */
(() => {
  const id = new URLSearchParams(location.hash.slice(1)).get("id") ?? "";
  // フレームの中で開かれていない、または ID の形が合わなければ、何もしない
  if (window.parent === window) return;
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return;

  const container = document.getElementById("player");
  if (container === null) return;
  // 枠いっぱいに出す。スクロールさせない
  for (const element of [document.documentElement, document.body]) {
    element.style.margin = "0";
    element.style.height = "100%";
    element.style.overflow = "hidden";
  }
  container.style.display = "block";
  container.style.height = "100%";

  let added = false;
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin === "null") return;
    if (event.data === null || typeof event.data !== "object") return;
    if (event.data.type !== "sendo:embed:hello" || added) return;
    added = true;
    const player = document.createElement("iframe");
    player.src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1`;
    player.allow = "autoplay; fullscreen; encrypted-media; picture-in-picture";
    player.title = "YouTube の動画";
    player.style.display = "block";
    player.style.width = "100%";
    player.style.height = "100%";
    player.style.border = "0";
    container.append(player);
    window.parent.postMessage({ type: "sendo:embed:ready" }, event.origin);
  });
})();
