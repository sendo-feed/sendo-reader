import { describe, expect, test } from "vitest";
import { sitemapBaselineText } from "../src/lib/sitemap-baseline";

describe("サイトマップの基準の文（sendo の page-feed-sitemaps.md の 15）", () => {
  test("基準があれば、区切りと件数を出す", () => {
    expect(sitemapBaselineText({ baselineAt: 0, urlCount: 266, prefixes: ["/inside/"] })).toBe(
      "/inside/ の 266 件を確認しました。新しい記事が出たら届きます。",
    );
  });

  test("区切りが複数なら並べ、件数は桁を区切る", () => {
    expect(
      sitemapBaselineText({ baselineAt: 0, urlCount: 1234, prefixes: ["/blog/", "/news/"] }),
    ).toBe("/blog/、/news/ の 1,234 件を確認しました。新しい記事が出たら届きます。");
  });

  test("%XX にした区切りは読める形で出し、戻せなければそのまま出す", () => {
    expect(
      sitemapBaselineText({
        baselineAt: 0,
        urlCount: 3,
        prefixes: ["/%E3%83%8B%E3%83%A5%E3%83%BC%E3%82%B9/", "/%E0%A4%A/"],
      }),
    ).toBe("/ニュース/、/%E0%A4%A/ の 3 件を確認しました。新しい記事が出たら届きます。");
  });

  test("件数が 0 でも出す", () => {
    expect(sitemapBaselineText({ baselineAt: 0, urlCount: 0, prefixes: ["/inside/"] })).toBe(
      "/inside/ の 0 件を確認しました。新しい記事が出たら届きます。",
    );
  });

  test("件数をまだ数えていなければ、件数を出さない", () => {
    expect(sitemapBaselineText({ baselineAt: 0, urlCount: null, prefixes: ["/inside/"] })).toBe(
      "/inside/ の URL を確認しました。新しい記事が出たら届きます。",
    );
  });

  test("基準がなければ、最初の取得を待っている文を出す", () => {
    expect(sitemapBaselineText({ baselineAt: null, urlCount: null, prefixes: ["/inside/"] })).toBe(
      "最初の取得を待っています。",
    );
  });
});
