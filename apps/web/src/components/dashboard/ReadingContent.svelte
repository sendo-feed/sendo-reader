<script lang="ts">
  import { type ActivityArticle, type ReadingSummary, toSafeHttpUrl } from "@sendo-reader/core";
  import {
    barPercent,
    formatCount,
    formatDepth,
    formatReadingTime,
    WEEKDAYS,
    whenGrid,
  } from "../../lib/dashboard/dashboard";
  import type { WhenCursor } from "../../lib/dashboard/dashboard-page.svelte";
  import { isPlainClick, router } from "../../lib/router.svelte";
  import Icon from "../Icon.svelte";

  /**
   * Dashboard の Reading のタブの集計（docs/decisions/dashboard.md の 4・6・7）。Totals、Articles、Feeds、When を
   * 出す。読み込みと失敗の出し分けは routes/Dashboard.svelte（と lib/dashboard/dashboard-page.svelte.ts）。
   *
   * 記事のタイトルと URL、フィードの名前は、sendo から来た信頼できないデータなので、プレーンテキストのまま出す。
   * URL は toSafeHttpUrl を通したものだけをリンクにする。手元にあって今の範囲に入る記事（openable）は、一覧を
   * 持たない記事の画面（/dashboard?article=<id>）で開く。それ以外は元の記事を新しいタブで開く。When で選んだマス
   * （when）は Dashboard が持ち、読み直して出し直しても残す
   */
  let {
    summary,
    openable,
    when,
  }: { summary: ReadingSummary; openable: ReadonlySet<string>; when: WhenCursor } = $props();

  const grid = $derived(whenGrid(summary.slots));
  const feedTop = $derived(summary.feeds[0]?.activeSeconds ?? 0);

  function articleHref(id: string): string {
    const url = new URL(router.url);
    url.searchParams.set("article", id);
    return `${url.pathname}${url.search}`;
  }

  /** 一覧を持たない記事の画面で開き、履歴の項目を 1 つ足す（閉じると、同じ期間の Dashboard に戻る） */
  function openArticle(event: MouseEvent, id: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    router.openArticle(id);
  }

  function articleTitle(article: ActivityArticle): string {
    return article.title ?? "（タイトルなし）";
  }

  const activeLabel = $derived(
    when.active === null
      ? null
      : (grid[when.active.weekday - 1]?.[when.active.hour]?.label ?? null),
  );
  let gridElement = $state<HTMLElement>();

  function onGridKeydown(event: KeyboardEvent) {
    const next = when.move(event.key);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    gridElement
      ?.querySelector<HTMLButtonElement>(
        `button[data-weekday="${next.weekday}"][data-hour="${next.hour}"]`,
      )
      ?.focus();
  }
</script>

<dl class="totals" aria-label="Totals">
  <div>
    <dt>Articles read</dt>
    <dd>{formatCount(summary.totals.articles)}</dd>
  </div>
  <div>
    <dt>Reading time</dt>
    <dd>{formatReadingTime(summary.totals.activeSeconds)}</dd>
  </div>
  <div>
    <dt>Views</dt>
    <dd>{formatCount(summary.totals.views)}</dd>
  </div>
  <div>
    <dt>Links opened</dt>
    <dd>{formatCount(summary.totals.linkOpens)}</dd>
  </div>
</dl>

<section aria-labelledby="dashboard-articles">
  <h3 id="dashboard-articles">Articles</h3>
  <ol class="articles">
    {#each summary.articles as article (article.articleId)}
      {@const link = toSafeHttpUrl(article.url)}
      <li>
        <span class="title">
          {#if openable.has(article.articleId)}
            <a
              href={articleHref(article.articleId)}
              onclick={(event) => openArticle(event, article.articleId)}
            >
              {articleTitle(article)}
            </a>
          {:else if link !== null}
            <!-- 手元にないか範囲の外の記事は、元の記事を新しいタブで開く（閲覧の記録には積まない） -->
            <a href={link} target="_blank" rel="noopener noreferrer">
              {articleTitle(article)}
              <Icon name="external" />
            </a>
          {:else}
            {articleTitle(article)}
          {/if}
        </span>
        <span class="meta">
          <span class="feed">{article.feedTitle ?? "—"}</span>
          <span title="Reading time">{formatReadingTime(article.activeSeconds)}</span>
          <span title="Read depth">{formatDepth(article.maxDepth)}</span>
          <span title="Links opened">
            {formatCount(article.linkOpens)}
            {article.linkOpens === 1 ? "link" : "links"}
          </span>
          {#if article.starred === true}
            <span class="star" title="Saved"
              ><Icon name="bookmark" filled /><span class="visually-hidden">Saved</span></span
            >
          {/if}
        </span>
      </li>
    {/each}
  </ol>
  {#if summary.articlesTruncated}
    <p class="note">上位 20 件を出しています</p>
  {/if}
</section>

<section aria-labelledby="dashboard-feeds">
  <h3 id="dashboard-feeds">Feeds</h3>
  <ol class="feeds">
    {#each summary.feeds as feed (feed.feedId)}
      <li>
        <span class="feed-name">{feed.title ?? "—"}</span>
        <span class="meta">
          <span title="Reading time">{formatReadingTime(feed.activeSeconds)}</span>
          <span title="Articles read">
            {formatCount(feed.articles)}
            {feed.articles === 1 ? "article" : "articles"}
          </span>
        </span>
        <span class="bar" aria-hidden="true">
          <span style:width={`${barPercent(feed.activeSeconds, feedTop)}%`}></span>
        </span>
      </li>
    {/each}
  </ol>
  {#if summary.feedsTruncated}
    <p class="note">上位 20 件を出しています</p>
  {/if}
</section>

<section aria-labelledby="dashboard-when">
  <h3 id="dashboard-when">When</h3>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <fieldset
    class="when"
    aria-labelledby="dashboard-when"
    bind:this={gridElement}
    onkeydown={onGridKeydown}
    onpointerleave={() => when.leave()}
  >
    <span></span>
    {#each { length: 24 } as _, hour (hour)}
      <span class="hour" aria-hidden="true">{hour % 6 === 0 ? hour : ""}</span>
    {/each}
    {#each grid as row, index (index)}
      <span class="weekday" aria-hidden="true">{WEEKDAYS[index]}</span>
      {#each row as cell (cell.hour)}
        <button
          type="button"
          class="cell level-{cell.level}"
          data-weekday={cell.weekday}
          data-hour={cell.hour}
          data-level={cell.level}
          aria-label={cell.label}
          title={cell.label}
          tabindex={when.focus.weekday === cell.weekday && when.focus.hour === cell.hour ? 0 : -1}
          onpointerenter={() => when.show(cell)}
          onfocus={() => when.focusOn(cell)}
          onclick={() => when.show(cell)}
        ></button>
      {/each}
    {/each}
  </fieldset>
  <p class="cell-detail" aria-live="polite">
    {activeLabel ?? "マスに乗せるか押すと、曜日・時・読んでいた時間・閲覧の数を出します。"}
  </p>
</section>

<style>
  h3 {
    margin: 0;
    font-size: 1rem;
  }

  section {
    display: grid;
    gap: 0.75rem;
    min-width: 0;
  }

  .note,
  .cell-detail {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }

  .totals {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
    gap: 0.75rem;
    margin: 0;
  }

  .totals div {
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
  }

  .totals dt {
    color: var(--muted);
    font-size: 0.75rem;
  }

  .totals dd {
    margin: 0.25rem 0 0;
    font-size: 1.25rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .articles,
  .feeds {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .articles li,
  .feeds li {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
    padding: 0.5rem 0;
    border-bottom: 1px solid var(--border);
  }

  .title,
  .feed-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title a {
    color: inherit;
  }

  .title :global(.icon) {
    width: 0.875em;
    height: 0.875em;
    margin-left: 0.25rem;
    color: var(--muted);
    vertical-align: -0.0625em;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: center;
    min-width: 0;
    color: var(--muted);
    font-size: 0.8125rem;
    font-variant-numeric: tabular-nums;
  }

  .meta .feed {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .star {
    display: inline-flex;
    color: var(--accent);
  }

  .bar {
    display: block;
    height: 0.375rem;
    border-radius: 999px;
    background: var(--border);
    overflow: hidden;
  }

  .bar span {
    display: block;
    height: 100%;
    background: var(--accent);
  }

  /* 曜日（月曜から）× 時（0〜23）のマス目。マスの濃さは 5 段で、乗せたときの文でも読み取れる */
  .when {
    display: grid;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
    grid-template-columns: 2.25rem repeat(24, minmax(0, 1fr));
    gap: 2px;
    max-width: 48rem;
  }

  .hour,
  .weekday {
    color: var(--muted);
    font-size: 0.6875rem;
    line-height: 1.4;
  }

  .weekday {
    align-self: center;
  }

  .cell {
    aspect-ratio: 1;
    min-width: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 2px;
    background: var(--surface);
    cursor: pointer;
  }

  .cell:hover,
  .cell:focus-visible {
    outline: 2px solid var(--text);
    outline-offset: 0;
  }

  .level-1 {
    background: color-mix(in srgb, var(--accent) 25%, var(--surface));
  }

  .level-2 {
    background: color-mix(in srgb, var(--accent) 50%, var(--surface));
  }

  .level-3 {
    background: color-mix(in srgb, var(--accent) 75%, var(--surface));
  }

  .level-4 {
    background: var(--accent);
  }

  .cell-detail {
    min-height: 1.5em;
  }
</style>
