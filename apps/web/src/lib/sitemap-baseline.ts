import type { SitemapBaseline } from "@sendo-reader/core";

/**
 * 購読の管理で出す、サイトマップの方式のフィードの基準の文（sendo の page-feed-sitemaps.md の 15）。
 * 区切りは sendo から来た文字なので、プレーンテキストで出す
 */
export function sitemapBaselineText(baseline: SitemapBaseline): string {
  if (baseline.baselineAt === null) return "最初の取得を待っています。";
  const prefixes = baseline.prefixes.map(readablePrefix).join("、");
  const checked =
    baseline.urlCount === null
      ? `${prefixes} の URL を`
      : `${prefixes} の ${baseline.urlCount.toLocaleString()} 件を`;
  return `${checked}確認しました。新しい記事が出たら届きます。`;
}

/** sendo の区切りは %XX にした形なので、読める形に戻す（戻せなければそのまま） */
function readablePrefix(prefix: string): string {
  try {
    return decodeURI(prefix);
  } catch {
    return prefix;
  }
}
