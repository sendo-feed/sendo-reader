import type { Feed } from "@sendo-reader/core";

/**
 * 購読をやめる前の確かめの文。購読の管理と Dashboard の Issues の行（docs/decisions/dashboard-issues.md の 6）で
 * 同じ確かめ方にする。Discord のチャンネルの購読は、取り込んだ投稿がスター付きも含めて消えることを伝える
 */
export function unsubscribeConfirmText(feed: Feed): string {
  return feed.url === feed.siteUrl && /^https:\/\/discord\.com\/channels\/\d+\/\d+$/.test(feed.url)
    ? "このチャンネルの購読を解除すると、取り込んだ投稿がスター付きも含めて削除されます。"
    : "このフィードの購読をやめますか？ スターを付けた記事だけが残ります。";
}
