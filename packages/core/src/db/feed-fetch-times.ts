import type { FeedFetchTimes, SitemapBaseline } from "../models";
import type { Executor } from "./database";

export async function getStoredFeedFetchTimes(
  db: Executor,
  feedId: string,
): Promise<FeedFetchTimes | null> {
  const [row] = await db.all<{
    lastFetchedAt: number | null;
    lastSuccessfulFetchAt: number | null;
    sitemapPrefixes: string | null;
    sitemapBaselineAt: number | null;
    sitemapUrlCount: number | null;
  }>(
    `select last_fetched_at as lastFetchedAt, last_successful_fetch_at as lastSuccessfulFetchAt,
       sitemap_prefixes as sitemapPrefixes, sitemap_baseline_at as sitemapBaselineAt,
       sitemap_url_count as sitemapUrlCount
     from feed_fetch_times where feed_id = ?`,
    [feedId],
  );
  if (row === undefined) return null;
  return {
    lastFetchedAt: row.lastFetchedAt,
    lastSuccessfulFetchAt: row.lastSuccessfulFetchAt,
    sitemap: storedSitemap(row.sitemapPrefixes, row.sitemapBaselineAt, row.sitemapUrlCount),
  };
}

function storedSitemap(
  prefixes: string | null,
  baselineAt: number | null,
  urlCount: number | null,
): SitemapBaseline | null {
  if (prefixes === null) return null;
  return { baselineAt, urlCount, prefixes: JSON.parse(prefixes) as string[] };
}

/** 応答を待つ間に手元の購読が消えていたら、時刻を置かない */
export async function putStoredFeedFetchTimes(
  tx: Executor,
  feedId: string,
  times: FeedFetchTimes,
): Promise<boolean> {
  const { sitemap } = times;
  const rows = await tx.all<{ feed_id: string }>(
    `insert into feed_fetch_times (feed_id, last_fetched_at, last_successful_fetch_at,
       sitemap_prefixes, sitemap_baseline_at, sitemap_url_count)
     select id, ?, ?, ?, ?, ? from feeds where id = ?
     on conflict (feed_id) do update set
       last_fetched_at = excluded.last_fetched_at,
       last_successful_fetch_at = excluded.last_successful_fetch_at,
       sitemap_prefixes = excluded.sitemap_prefixes,
       sitemap_baseline_at = excluded.sitemap_baseline_at,
       sitemap_url_count = excluded.sitemap_url_count
     returning feed_id`,
    [
      times.lastFetchedAt,
      times.lastSuccessfulFetchAt,
      sitemap === null ? null : JSON.stringify(sitemap.prefixes),
      sitemap?.baselineAt ?? null,
      sitemap?.urlCount ?? null,
      feedId,
    ],
  );
  return rows.length > 0;
}
