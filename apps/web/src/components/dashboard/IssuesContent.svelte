<script lang="ts">
  import {
    type Feed,
    feedName,
    type UserHealth,
    type UserHealthMetric,
    type UserHealthTarget,
  } from "@sendo-reader/core";
  import { BellList } from "../../lib/bells.svelte";
  import { useReader } from "../../lib/context";
  import { formatDateTime, fromNow } from "../../lib/format";
  import { healthConclusion, healthStateBadge } from "../../lib/health-summary";
  import {
    bellContent,
    fetchErrorText,
    formatIssueValue,
    formatMinutes,
    isNoArticles,
    issueDescriptions,
    issueHeadingId,
    issueMetricLabel,
    issueRows,
    issueSection,
    issuesJudgedAt,
    issueTargets,
  } from "../../lib/issues";
  import Icon from "../Icon.svelte";

  /**
   * Issues のタブの中身（docs/decisions/dashboard-issues.md の 1・2・4・9）。sendo の利用者の指標の今の判定を、
   * 全体の結論の 1 行、指標ごとのカード、Subscriptions と Bells の区画、タブの説明の文の順に出す。判定し直さず、
   * 数えて書くだけにする。
   *
   * 対象の名前は、購読ならフィード ID、ベルならベルの ID で、手元の購読とベルから名前と中身を引く。フィードの名前と
   * ベルの言葉、sendo の説明の文は、信頼できないデータとしてプレーンテキストで出す
   */
  let { health }: { health: UserHealth } = $props();

  const reader = useReader();
  const bellList = new BellList(reader.client);
  $effect(() => bellList.watch());

  /**
   * 手元の購読。ワークスペースの範囲で手元の一覧を読み直している間（reader.feeds が空になる）は、前に読めた一覧の
   * ままにする（その間に、手元にある購読を「まだ手元にありません」と出さないため）
   */
  let feeds = $state.raw<readonly Feed[]>([]);
  let feedsRead = $state(false);
  $effect(() => {
    if (reader.workspaceIds !== undefined && !reader.workspaceDataReady) return;
    feeds = reader.feeds;
    feedsRead = true;
  });

  /** 記事が手元に 1 件でもあるフィード（記事のない購読の見分けに使う。4） */
  let withArticles = $state.raw<ReadonlySet<string> | null>(null);
  /** 記事のあるフィードを一度読み終えたか（読めなかったときも true） */
  let articlesRead = $state(false);
  $effect(() => {
    void reader.articlesVersion;
    let active = true;
    reader.client.listLatestArticleDates().then(
      (dates) => {
        if (!active) return;
        withArticles = new Set(dates.keys());
        articlesRead = true;
      },
      () => {
        if (!active) return;
        withArticles = null;
        articlesRead = true;
      },
    );
    return () => {
      active = false;
    };
  });

  /**
   * 手元の購読の記事とベルを読み終えるまでは、行とカードを出さない（読む前に「まだ手元にありません」や、記事のない
   * 購読を最後の記事からの長さで出さないため）
   */
  const ready = $derived(bellList.loaded && articlesRead && feedsRead);
  const metrics = $derived(health.health);
  const conclusion = $derived(metrics.length === 0 ? null : healthConclusion(metrics));
  const judgedAt = $derived(issuesJudgedAt(metrics));
  const subscriptionMetrics = $derived(
    metrics.filter((item) => issueSection(item.metric) === "subscriptions"),
  );
  const bellMetrics = $derived(metrics.filter((item) => issueSection(item.metric) === "bells"));

  function feedOf(id: string): Feed | null {
    return feeds.find((feed) => feed.id === id) ?? null;
  }

  /** 対象の名前。手元にない対象は null */
  function targetName(metric: string, target: UserHealthTarget): string | null {
    if (issueSection(metric) === "bells") {
      const bell = bellList.bells.find((item) => item.id === target.target);
      return bell === undefined ? null : bellContent(bell, feeds);
    }
    if (issueSection(metric) === "subscriptions") {
      const feed = feedOf(target.target);
      return feed === null ? null : feedName(feed);
    }
    // 知らない指標の対象は、名前を文字のまま出す（Health と同じ）
    return target.target;
  }

  function moveTo(id: string) {
    const target = document.getElementById(id);
    if (target === null) return;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }

  /** 長く記事のない購読の行の値（4） */
  function quietValue(metric: UserHealthMetric, target: UserHealthTarget, feed: Feed): string {
    if (target.value === null) return "";
    const noArticles =
      withArticles !== null &&
      isNoArticles({
        value: target.value,
        unit: target.unit,
        subscribedAt: feed.createdAt,
        judgedAt: metric.judgedAt,
        hasArticles: withArticles.has(feed.id),
      });
    return noArticles
      ? `No articles · subscribed ${formatMinutes(target.value)}`
      : `Last article ${formatIssueValue(target.value, target.unit)}`;
  }

  /** 行の値（4）。値が null なら出さない */
  function rowValue(metric: UserHealthMetric, target: UserHealthTarget): string {
    if (target.value === null) return "";
    if (metric.metric === "subscription-fetch-failure") {
      return `Failing ${formatIssueValue(target.value, target.unit)}`;
    }
    if (metric.metric === "bell-limited") return `${target.value.toLocaleString()} not sent`;
    if (metric.metric === "subscription-quiet") {
      return `Last article ${formatIssueValue(target.value, target.unit)}`;
    }
    return formatIssueValue(target.value, target.unit);
  }
</script>

<!--
  カードは System の Health と同じ 3 行（決定の 2）。1 行目は呼び名、2 行目は状態のバッジ（左）と今の値（右）、
  3 行目は補足（対象）。どの行も 1 行で「…」で切り、全文は title で出す
-->
{#snippet card(item: UserHealthMetric)}
  {@const badge = healthStateBadge(item.state)}
  {@const label = issueMetricLabel(item.metric)}
  {@const value = formatIssueValue(item.value, item.unit)}
  {@const targets = issueTargets(item.targets, (target) => targetName(item.metric, target))}
  <span class="name" title={label}>{label}</span>
  <span class="state">
    <span class="badge {badge.tone}" title={badge.label}>{badge.label}</span>
    <span class="value" title={value}>{value}</span>
  </span>
  <span
    class="detail"
    title={targets ?? undefined}
    aria-hidden={targets === null ? "true" : undefined}
  >
    {#if targets !== null}
      {targets}
    {/if}
  </span>
{/snippet}

{#snippet metricSection(item: UserHealthMetric)}
  {@const id = issueHeadingId(item.metric) ?? ""}
  {@const { rows, unknown } = issueRows(item)}
  <section class="metric-section" aria-labelledby={id}>
    <h4 {id} tabindex="-1">{issueMetricLabel(item.metric)}</h4>
    {#each issueDescriptions(item) as text, index (index)}
      <p class="description">{text}</p>
    {/each}
    {#if rows.length > 0}
      <ul class="rows">
        {#each rows as target, index (index)}
          {@const badge = healthStateBadge(target.state)}
          <li>
            {#if item.metric === "bell-limited"}
              {@const content = targetName(item.metric, target)}
              <span class="row-name">{content ?? "このベルは、まだ手元にありません。"}</span>
              <span class="row-meta">
                <span class="badge {badge.tone}">{badge.label}</span>
                {#if target.value !== null}
                  <span>{rowValue(item, target)}</span>
                {/if}
              </span>
            {:else}
              {@const feed = feedOf(target.target)}
              <span class="row-name">
                {feed === null ? "この購読は、まだ手元にありません。" : feedName(feed)}
              </span>
              <span class="row-meta">
                <span class="badge {badge.tone}">{badge.label}</span>
                {#if target.value !== null}
                  <span>
                    {item.metric === "subscription-quiet" && feed !== null
                      ? quietValue(item, target, feed)
                      : rowValue(item, target)}
                  </span>
                {/if}
              </span>
              <!-- 失敗の理由と移転先の候補（5）。手元の購読が取得の状態を受け取るまでは出さない -->
              {#if item.metric === "subscription-fetch-failure" && feed?.fetchState !== undefined}
                {@const reason = fetchErrorText(feed.fetchState.lastErrorCode)}
                {@const candidate = feed.fetchState.relocationCandidate}
                {#if reason !== null}
                  <span class="row-reason">{reason}</span>
                {/if}
                {#if candidate !== null}
                  <!-- 候補の URL はリンクにしない（フィードのファイルを開いても読めないため。4） -->
                  <span class="row-candidate">
                    {#if candidate.title !== null}
                      <span class="candidate-title">{candidate.title}</span>
                    {/if}
                    <span class="candidate-url">{candidate.url}</span>
                  </span>
                {/if}
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if unknown > 0}
      <p class="note">ほかに {unknown} 件は、まだ判定できません。</p>
    {:else if rows.length === 0}
      <p class="note">問題はありません。</p>
    {/if}
  </section>
{/snippet}

<div class="issues">
  {#if !ready}
    <p class="note" role="status">読み込んでいます…</p>
  {:else if conclusion === null}
    <p class="message">対処の要る問題はありません。</p>
  {:else}
    <div class="conclusion-block">
      <!-- 読み直しのたびに読み上げないよう、ライブリージョンにしない -->
      <p class="conclusion {conclusion.tone}">{conclusion.text}</p>
      {#if judgedAt !== null}
        <p class="judged">
          Judged
          <time datetime={new Date(judgedAt).toISOString()} title={formatDateTime(judgedAt)}
            >{fromNow(judgedAt)}</time
          >
        </p>
      {/if}
    </div>
    <ul class="metrics" aria-label="Issues by metric">
      {#each metrics as item, index (index)}
        {@const destination = issueHeadingId(item.metric)}
        <li>
          {#if destination !== null}
            <button type="button" class="metric" onclick={() => moveTo(destination)}>
              {@render card(item)}
              <span class="arrow"><Icon name="chevronRight" /></span>
            </button>
          {:else}
            <div class="metric">{@render card(item)}</div>
          {/if}
        </li>
      {/each}
    </ul>
    {#if subscriptionMetrics.length > 0}
      <section class="area" aria-labelledby="dashboard-issues-subscriptions">
        <h3 id="dashboard-issues-subscriptions">Subscriptions</h3>
        {#each subscriptionMetrics as item, index (index)}
          {@render metricSection(item)}
        {/each}
      </section>
    {/if}
    {#if bellMetrics.length > 0}
      <section class="area" aria-labelledby="dashboard-issues-bells">
        <h3 id="dashboard-issues-bells">Bells</h3>
        {#each bellMetrics as item, index (index)}
          {@render metricSection(item)}
        {/each}
      </section>
    {/if}
  {/if}
  <p class="note about">
    あなたの購読とベルで、対処の要る問題です。sendo
    が今の状態から判定し、選んでいるワークスペースの購読だけを数えます。Unknown
    は、まだ判定できないもので、問題には数えません。カードを押すと、下の一覧へ移ります。
  </p>
</div>

<style>
  .issues {
    display: grid;
    gap: 1.25rem;
    min-width: 0;
  }

  .message,
  .conclusion,
  .judged,
  .description,
  .note {
    margin: 0;
  }

  .conclusion-block {
    display: grid;
    gap: 0.125rem;
  }

  .conclusion {
    font-size: 1.125rem;
    font-weight: 600;
  }

  .conclusion.success {
    color: var(--success);
  }

  .conclusion.warning {
    color: var(--warning);
  }

  .conclusion.danger {
    color: var(--danger);
  }

  .judged,
  .note {
    color: var(--muted);
    font-size: 0.875rem;
  }

  /* 1 つの最小の幅で、入る数だけ並べて折り返す。スマートフォンの幅（390px）では 2 列（Health と同じ） */
  .metrics {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  @media (max-width: 30rem) {
    .metrics {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.375rem;
    }
  }

  .metrics li {
    display: grid;
    min-width: 0;
  }

  .metric {
    position: relative;
    display: grid;
    grid-template-rows: repeat(3, auto);
    gap: 0.25rem;
    align-content: start;
    min-width: 0;
    padding: 0.5rem 0.4375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
  }

  button.metric {
    cursor: pointer;
  }

  button.metric .name {
    padding-right: 1.25rem;
  }

  button.metric:hover {
    background: var(--hover);
  }

  .arrow {
    position: absolute;
    top: 0.5rem;
    right: 0.375rem;
    color: var(--muted);
  }

  .name,
  .value,
  .detail,
  .state .badge {
    display: block;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .name {
    height: calc(0.875rem * 1.5);
    font-size: 0.875rem;
    line-height: 1.5;
  }

  .state {
    display: flex;
    gap: 0.25rem;
    align-items: center;
    min-width: 0;
  }

  .state .badge {
    flex: 0 1 auto;
    padding: 0 0.25rem;
  }

  .value {
    flex: 1 1 0;
    font-size: 0.8125rem;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  .detail {
    height: calc(0.75rem * 1.5);
    color: var(--muted);
    font-size: 0.75rem;
    line-height: 1.5;
  }

  .area {
    display: grid;
    gap: 1rem;
    min-width: 0;
  }

  .area h3 {
    margin: 0;
    font-size: 1rem;
  }

  .metric-section {
    display: grid;
    gap: 0.5rem;
    min-width: 0;
  }

  .metric-section h4 {
    margin: 0;
    font-size: 0.9375rem;
  }

  /* sendo の説明の文は、切らずに折り返す */
  .description {
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }

  .rows {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .rows li {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
    padding: 0.5rem 0;
    border-bottom: 1px solid var(--border);
  }

  .row-name {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .row-reason {
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }

  .row-candidate {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.5rem;
    min-width: 0;
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }

  .candidate-url {
    color: var(--muted);
  }

  .row-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: center;
    color: var(--muted);
    font-size: 0.8125rem;
    font-variant-numeric: tabular-nums;
  }

  /* 色だけに頼らず、言葉を必ず出す（Health と同じ色） */
  .badge {
    display: inline-block;
    padding: 0 0.375rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-small);
    font-size: 0.75rem;
    line-height: 1.5;
  }

  .badge.success {
    border-color: var(--success);
    color: var(--success);
  }

  .badge.muted {
    border-color: var(--border);
    color: var(--muted);
  }

  .badge.warning {
    border-color: var(--warning);
    color: var(--warning);
  }

  .badge.danger {
    border-color: var(--danger);
    color: var(--danger);
  }

  /* カードから移る先の見出しを、狭い画面のページの上に固定したバーの下に送る（System と同じ） */
  @media (max-width: 56rem) {
    .metric-section h4 {
      scroll-margin-top: 3.75rem;
    }
  }
</style>
