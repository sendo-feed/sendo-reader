<script lang="ts">
  import { type ActivityArticle, ApiError, toSafeHttpUrl } from "@sendo-reader/core";
  import { untrack } from "svelte";
  import Icon from "../components/Icon.svelte";
  import Problem from "../components/settings/Problem.svelte";
  import { useReader } from "../lib/context";
  import {
    barPercent,
    type DashboardScope,
    deviceTimeZone,
    formatCount,
    formatDepth,
    formatReadingTime,
    isKnownPeriodParam,
    PERIODS,
    parsePeriod,
    periodParam,
    resolveScope,
    scopeKey,
    scopeMessage,
    WEEKDAYS,
    whenGrid,
  } from "../lib/dashboard";
  import { ReadingLoader } from "../lib/reading-summary.svelte";
  import { isPlainClick, router } from "../lib/router.svelte";

  /**
   * Dashboard の画面（docs/decisions/dashboard.md）。読んだ記事と読んでいた時間をふり返る。sendo の期間の集計なので、
   * 手元に置かず、開くたびに sendo に聞く（2）。タブで選んでいるワークスペースの範囲を渡して読む（3）。
   *
   * 記事のタイトルと URL、フィードとワークスペースの名前は、sendo から来た信頼できないデータなので、プレーンテキスト
   * のまま出す。URL は toSafeHttpUrl を通したものだけをリンクにする
   */
  const reader = useReader();
  const loader = new ReadingLoader(
    (userId, query) => reader.client.summarizeReading(userId, query),
    { now: () => Date.now(), timeZone: deviceTimeZone },
  );

  const period = $derived(parsePeriod(router.url.searchParams.get("period")));

  // 知らない期間（?period=24h など）は Today として出し、URL も Today の形に置き換える（履歴は足さない）
  $effect(() => {
    const raw = router.url.searchParams.get("period");
    if (router.view.kind !== "dashboard" || router.articleId !== null || isKnownPeriodParam(raw)) {
      return;
    }
    untrack(() => router.setDashboardPeriod(null));
  });

  /**
   * 範囲（3）。同期で手元の一覧を読み直している間（keep）は前の範囲のまま。まだ決まっていなければ null（読まない）
   */
  let scope = $state.raw<DashboardScope | null>(null);
  $effect(() => {
    const next = resolveScope({
      selected: reader.workspaceIds,
      inherited: reader.workspaceSelectionInherited,
      ready: reader.workspaceDataReady,
      workspaces: reader.workspaces,
    });
    if (next === "keep") return;
    untrack(() => {
      if (scopeKey(next) !== scopeKey(scope)) scope = next;
    });
  });

  // 期間か範囲（か、ユーザー）が変わったら、前の表示を消して読み直す（5）
  $effect(() => {
    const userId = reader.user?.id ?? null;
    const current = scope;
    const selected = period;
    untrack(() =>
      loader.setRequest(
        userId !== null && current !== null && (current.kind === "all" || current.kind === "ids")
          ? {
              key: JSON.stringify([userId, selected, scopeKey(current)]),
              userId,
              period: selected,
              scope: current,
            }
          : null,
      ),
    );
  });

  /**
   * 購読をワークスペースへ移す操作か、購読をやめる操作が送られていない間は読まない（3）。積んだとき（購読の表が
   * 変わる）と、送り終えたとき（同期の様子の未送信の数が変わる）に確かめ直す
   */
  let pendingCheck = 0;
  $effect(() => {
    void reader.articlesVersion;
    void reader.status?.pending;
    void reader.status?.syncing;
    const check = ++pendingCheck;
    reader.client.hasPendingScopeChanges().then(
      (pending) => {
        if (check === pendingCheck) loader.setPending(pending);
      },
      () => {
        // 確かめられない（版の違うタブなど）ときは、読んで、読めなかった文を出す
        if (check === pendingCheck) loader.setPending(false);
      },
    );
  });

  // 裏から前に戻ったとき、届かなかったあとにつながったときに読み直す（5）。一定の間隔では読み直さない
  $effect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") loader.refresh();
    };
    const onOnline = () => loader.refreshIfUnreachable();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  });

  // 手元のデータを消した（ログアウト、ユーザーの切り替え）ら、出している集計を捨てる（2）
  $effect(() => reader.client.onCleared(() => loader.discard()));

  /**
   * 送られていない操作を待っていて、同期が止まっている（3）。ログインが切れて止まっていればログインし直すよう出し
   * （8 の 401）、届かなければ届かないときの表示と Retry を出す
   */
  const opsStopped = $derived(
    !loader.waitingForOps || reader.status === null || reader.status.syncing
      ? null
      : reader.status.error === "unauthorized"
        ? "unauthorized"
        : reader.status.error !== null
          ? "unreachable"
          : null,
  );
  const signedOut = new ApiError("unauthorized", "ログインが切れているため、操作を送れない");

  function retry() {
    // 操作を待っているなら、同期を頼む（送り終えたら、確かめ直して読む）
    if (loader.waitingForOps) void reader.client.syncNow().catch(() => {});
    else loader.refresh();
  }

  function selectPeriod(next: typeof period) {
    if (next === period) return;
    router.setDashboardPeriod(periodParam(next));
  }

  const summary = $derived(loader.summary);

  /** 手元にあって、今の範囲に入る記事（一覧を持たない記事の画面で開ける。6） */
  let openable = $state.raw<ReadonlySet<string>>(new Set());
  $effect(() => {
    const current = summary;
    const inScope = scope;
    void reader.articlesVersion;
    if (current === null || current.articles.length === 0 || inScope === null) {
      openable = new Set();
      return;
    }
    let active = true;
    const ids = current.articles.map((article) => article.articleId);
    const workspaceIds = inScope.kind === "ids" ? [...inScope.ids] : undefined;
    reader.client.getArticles(ids, workspaceIds).then(
      (found) => {
        if (active) openable = new Set(found.map((article) => article.id));
      },
      () => {
        if (active) openable = new Set();
      },
    );
    return () => {
      active = false;
    };
  });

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

  const grid = $derived(summary === null ? [] : whenGrid(summary.slots));
  const feedTop = $derived(summary?.feeds[0]?.activeSeconds ?? 0);
  const empty = $derived(
    summary !== null &&
      summary.totals.views === 0 &&
      summary.totals.articles === 0 &&
      summary.totals.linkOpens === 0,
  );
  /** 範囲が集合なのに、sendo がワークスペースの指定を知らない（3） */
  const scopeUnsupported = $derived(
    summary !== null && scope?.kind === "ids" && !summary.workspacesKnown,
  );

  /** When のマスで、乗せた・押した・フォーカスしたマス（曜日と時） */
  let activeCell = $state<{ weekday: number; hour: number } | null>(null);
  /** キーボードで動かすマス（roving tabindex） */
  let focusCell = $state({ weekday: 1, hour: 0 });
  let gridElement = $state<HTMLElement>();
  const activeLabel = $derived(
    activeCell === null ? null : (grid[activeCell.weekday - 1]?.[activeCell.hour]?.label ?? null),
  );

  function showCell(weekday: number, hour: number) {
    activeCell = { weekday, hour };
  }

  function onGridKeydown(event: KeyboardEvent) {
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
    };
    let next: { weekday: number; hour: number } | null = null;
    const move = moves[event.key];
    if (move !== undefined) {
      next = {
        weekday: Math.min(7, Math.max(1, focusCell.weekday + move[0])),
        hour: Math.min(23, Math.max(0, focusCell.hour + move[1])),
      };
    } else if (event.key === "Home") next = { weekday: focusCell.weekday, hour: 0 };
    else if (event.key === "End") next = { weekday: focusCell.weekday, hour: 23 };
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    focusCell = next;
    gridElement
      ?.querySelector<HTMLButtonElement>(
        `button[data-weekday="${next.weekday}"][data-hour="${next.hour}"]`,
      )
      ?.focus();
  }
</script>

<main class="dashboard">
  <header>
    <h1>Dashboard</h1>
    <p class="lead">
      読んだ記事と読んでいた時間をふり返ります。開いたときと期間を選んだときに Sendo
      から読みます。インターネット接続が必要です。
    </p>
  </header>

  <section class="reading" aria-labelledby="dashboard-reading">
    <div class="section-header">
      <h2 id="dashboard-reading">Reading</h2>
      <fieldset class="periods" aria-label="Period">
        {#each PERIODS as option (option.period)}
          <button
            type="button"
            aria-pressed={period === option.period}
            onclick={() => selectPeriod(option.period)}
          >
            {option.label}
          </button>
        {/each}
      </fieldset>
    </div>
    {@render reading()}
  </section>
</main>

{#snippet unreachable()}
  <div class="problem" role="alert">
    <p>Sendo に届かないため、読書の記録を表示できません。</p>
    <button type="button" disabled={loader.loading && !loader.waitingForOps} onclick={retry}>
      Retry
    </button>
  </div>
{/snippet}

{#snippet reading()}
  {#if scopeMessage(scope) !== null}
    <p class="message">{scopeMessage(scope)}</p>
  {:else if loader.failure === "unavailable"}
    <p class="message">この Sendo は読書の記録の集計に対応していません。</p>
  {:else if loader.failure === "rejected"}
    <p class="message">読書の記録を集計できませんでした。</p>
  {:else if loader.failure === "unauthorized"}
    <Problem error={loader.error} {retry} retryLabel="Retry" />
  {:else if opsStopped === "unauthorized"}
    <Problem error={signedOut} {retry} retryLabel="Retry" />
  {:else if opsStopped === "unreachable"}
    {@render unreachable()}
  {:else if summary === null}
    {#if loader.failure === "unreachable" && !loader.loading}
      {@render unreachable()}
    {:else}
      <p class="muted" role="status">読み込んでいます…</p>
    {/if}
  {:else if scopeUnsupported}
    <p class="message">この Sendo はワークスペースで絞った集計に対応していません。</p>
  {:else if summary.workspaces !== null && summary.workspaces.length === 0}
    <p class="message">選んだワークスペースがありません。</p>
  {:else}
    <p class="scope">
      Workspaces:
      {#if summary.workspaces === null}
        All
      {:else}
        {summary.workspaces.map((workspace) => workspace.name).join(", ")}
      {/if}
    </p>
    {#if loader.failure === "unreachable"}
      <!-- 前の表示を残し、読み直せなかったことを添える（5） -->
      {@render unreachable()}
    {/if}
    {#if empty}
      <p class="message">この期間の読書の記録はありません。短い閲覧は記録されません。</p>
    {:else}
      {@render content(summary)}
    {/if}
  {/if}
{/snippet}

{#snippet content(current: NonNullable<typeof summary>)}
  <dl class="totals" aria-label="Totals">
    <div>
      <dt>Articles read</dt>
      <dd>{formatCount(current.totals.articles)}</dd>
    </div>
    <div>
      <dt>Reading time</dt>
      <dd>{formatReadingTime(current.totals.activeSeconds)}</dd>
    </div>
    <div>
      <dt>Views</dt>
      <dd>{formatCount(current.totals.views)}</dd>
    </div>
    <div>
      <dt>Links opened</dt>
      <dd>{formatCount(current.totals.linkOpens)}</dd>
    </div>
  </dl>

  <section aria-labelledby="dashboard-articles">
    <h3 id="dashboard-articles">Articles</h3>
    <ol class="articles">
      {#each current.articles as article (article.articleId)}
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
    {#if current.articlesTruncated}
      <p class="note">上位 20 件を出しています</p>
    {/if}
  </section>

  <section aria-labelledby="dashboard-feeds">
    <h3 id="dashboard-feeds">Feeds</h3>
    <ol class="feeds">
      {#each current.feeds as feed (feed.feedId)}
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
    {#if current.feedsTruncated}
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
      onpointerleave={() => (activeCell = null)}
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
            tabindex={focusCell.weekday === cell.weekday && focusCell.hour === cell.hour ? 0 : -1}
            onpointerenter={() => showCell(cell.weekday, cell.hour)}
            onfocus={() => {
              focusCell = { weekday: cell.weekday, hour: cell.hour };
              showCell(cell.weekday, cell.hour);
            }}
            onclick={() => showCell(cell.weekday, cell.hour)}
          ></button>
        {/each}
      {/each}
    </fieldset>
    <p class="cell-detail" aria-live="polite">
      {activeLabel ?? "マスに乗せるか押すと、曜日・時・読んでいた時間・閲覧の数を出します。"}
    </p>
  </section>
{/snippet}

<style>
  .dashboard {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1.5rem;
    align-content: start;
    padding: 2rem 2.5rem 3rem;
    overflow-y: auto;
  }

  /* 狭い画面では、ページ全体を動かす（docs/decisions/ui.md の 6） */
  @media (max-width: 56rem) {
    .dashboard {
      padding: 1.5rem 1rem 2rem;
      overflow-y: visible;
    }
  }

  h1 {
    margin: 0;
    font-size: 1.5rem;
    letter-spacing: -0.025em;
  }

  h2 {
    margin: 0;
    font-size: 1.125rem;
  }

  h3 {
    margin: 0;
    font-size: 1rem;
  }

  section {
    display: grid;
    gap: 0.75rem;
    min-width: 0;
  }

  .reading {
    gap: 1.25rem;
  }

  .lead,
  .note,
  .muted,
  .scope,
  .cell-detail {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }

  .lead {
    margin-top: 0.25rem;
  }

  .message {
    margin: 0;
  }

  .section-header {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    align-items: center;
    justify-content: space-between;
  }

  .periods {
    display: flex;
    min-width: 0;
    margin: 0;
    padding: 0.125rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
  }

  .periods button {
    padding: 0.25rem 0.75rem;
    border: 0;
    border-radius: calc(var(--radius-small) - 0.125rem);
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 0.8125rem;
    cursor: pointer;
  }

  .periods button[aria-pressed="true"] {
    background: var(--selected);
    color: var(--text);
  }

  .problem {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    color: var(--danger);
  }

  .problem p {
    margin: 0;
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
