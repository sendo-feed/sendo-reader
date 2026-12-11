<script lang="ts">
  import {
    type Feed,
    feedName,
    toSafeHttpUrl,
    type UserHealth,
    type UserHealthMetric,
  } from "@sendo-reader/core";
  import { reloadGuard } from "../../lib/app/reload-guard.svelte";
  import { useReader } from "../../lib/context";
  import {
    fetchErrorText,
    formatIssueValue,
    issueDescriptions,
    issueHeadingId,
    issueMetricLabel,
    issueRows,
    issueSection,
    issuesJudgedAt,
    issueTargets,
    withoutHiddenBells,
  } from "../../lib/dashboard/issues";
  import type { IssuesLoader } from "../../lib/dashboard/issues-loader.svelte";
  import { IssuesRows } from "../../lib/dashboard/issues-rows.svelte";
  import { formatDateTime, fromNow } from "../../lib/format";
  import { unsubscribeConfirmText } from "../../lib/manage/unsubscribe";
  import { healthConclusion, healthStateBadge } from "../../lib/system/health-summary";
  import Dialog from "../Dialog.svelte";
  import Icon from "../Icon.svelte";

  /**
   * Issues のタブの中身（docs/decisions/dashboard-issues.md の 1・2・4・9）。sendo の利用者の指標の今の判定を、
   * 全体の結論の 1 行、指標ごとのカード、Subscriptions と Bells の区画、タブの説明の文の順に出す。判定し直さず、
   * 数えて書くだけにする。
   *
   * 対象の名前は、購読ならフィード ID、ベルならベルの ID で、手元の購読とベルから名前と中身を引く。フィードの名前と
   * ベルの言葉、sendo の説明の文は、信頼できないデータとしてプレーンテキストで出す。
   *
   * 手元の購読・ベル・記事のあるフィードと、行の操作（6。Subscribe、Unsubscribe、Remove bell）は
   * lib/dashboard/issues-rows.svelte.ts（IssuesRows）。外したベルと足せた候補は、画面を出している間 loader（IssuesLoader）が
   * 覚える
   */
  let { health, loader }: { health: UserHealth; loader: IssuesLoader } = $props();

  const reader = useReader();
  const rowState = new IssuesRows(reader, () => loader);
  rowState.connect();
  // 確かめの窓を出している間は、読み込み直すと消えるので、新しい版への自動の読み込み直しを待たせる（ui.md の 5）
  $effect(() => (rowState.confirmOpen ? reloadGuard.hold() : undefined));

  const metrics = $derived(health.health);
  /** 外したベルの対象を除いた指標。カードの補足と区画の行に使う（カードの状態と値、結論の行は metrics のまま） */
  const shown = $derived(metrics.map((item) => withoutHiddenBells(item, loader.hiddenBells)));
  const conclusion = $derived(metrics.length === 0 ? null : healthConclusion(metrics));
  const judgedAt = $derived(issuesJudgedAt(metrics));
  const subscriptionMetrics = $derived(
    metrics.filter((item) => issueSection(item.metric) === "subscriptions"),
  );
  const bellMetrics = $derived(metrics.filter((item) => issueSection(item.metric) === "bells"));

  /** 購読のサイトの URL。http ／ https のときだけ（Open site を出す） */
  function siteOf(feed: Feed): string | null {
    return toSafeHttpUrl(feed.siteUrl);
  }

  function moveTo(id: string) {
    const target = document.getElementById(id);
    if (target === null) return;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }
</script>

<!--
  カードは System の Health と同じ 3 行（決定の 2）。1 行目は呼び名、2 行目は状態のバッジ（左）と今の値（右）、
  3 行目は補足（対象）。どの行も 1 行で「…」で切り、全文は title で出す
-->
{#snippet card(item: UserHealthMetric, visible: UserHealthMetric)}
  {@const badge = healthStateBadge(item.state)}
  {@const label = issueMetricLabel(item.metric)}
  {@const value = formatIssueValue(item.value, item.unit)}
  {@const targets = issueTargets(visible.targets, (target) =>
    rowState.targetName(item.metric, target),
  )}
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
  {@const { rows, unknown } = issueRows(withoutHiddenBells(item, loader.hiddenBells))}
  <!-- 行がすべて、外したベルとして隠れた（6） -->
  {@const waiting = rows.length === 0 && issueRows(item).rows.length > 0}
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
              {@const content = rowState.targetName(item.metric, target)}
              {@const bell = rowState.bellOf(target.target)}
              <span class="row-name">{content ?? "このベルは、まだ手元にありません。"}</span>
              <span class="row-meta">
                <span class="badge {badge.tone}">{badge.label}</span>
                {#if target.value !== null}
                  <span>{rowState.rowValue(item, target)}</span>
                {/if}
              </span>
              <!-- 手元にない対象には、操作を出さない（4） -->
              {#if bell !== null && content !== null}
                <span class="row-actions">
                  <button
                    type="button"
                    aria-label="Remove bell: {content}"
                    onclick={() => rowState.removeBell(bell)}
                  >
                    Remove bell
                  </button>
                </span>
              {/if}
              {#if rowState.rowErrors.has(target.target)}
                <span class="row-error" role="alert">{rowState.rowErrors.get(target.target)}</span>
              {/if}
            {:else}
              {@const feed = rowState.feedOf(target.target)}
              <span class="row-name">
                {feed === null ? "この購読は、まだ手元にありません。" : feedName(feed)}
              </span>
              <span class="row-meta">
                <span class="badge {badge.tone}">{badge.label}</span>
                {#if target.value !== null}
                  <span>{rowState.rowValue(item, target, feed)}</span>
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
              {#if feed !== null}
                {@render feedActions(item, feed)}
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if waiting}
      <p class="note">外したベルの反映を待っています。</p>
    {/if}
    {#if unknown > 0}
      <p class="note">ほかに {unknown} 件は、まだ判定できません。</p>
    {:else if rows.length === 0 && !waiting}
      <p class="note">問題はありません。</p>
    {/if}
  </section>
{/snippet}

<!--
  購読の行の操作（6）。取得に失敗した購読は、移転先の候補があれば Subscribe（もう購読していれば Subscribed）。
  Open site は、サイトの URL が http ／ https のときだけ出す（閲覧の記録には積まない）
-->
{#snippet feedActions(item: UserHealthMetric, feed: Feed)}
  {@const name = feedName(feed)}
  {@const candidate =
    item.metric === "subscription-fetch-failure"
      ? (feed.fetchState?.relocationCandidate ?? null)
      : null}
  {@const site = siteOf(feed)}
  {@const busy = rowState.subscribing.has(feed.id)}
  <span class="row-actions">
    {#if candidate !== null}
      {#if rowState.isSubscribed(candidate.url)}
        <span class="done">Subscribed</span>
      {:else}
        <button
          type="button"
          class="primary"
          disabled={busy}
          aria-busy={busy}
          aria-label="{busy ? "Subscribing…" : "Subscribe"}: {name}"
          onclick={() => rowState.subscribeCandidate(feed, candidate.url)}
        >
          {busy ? "Subscribing…" : "Subscribe"}
        </button>
      {/if}
    {/if}
    <button
      type="button"
      aria-label="Unsubscribe: {name}"
      onclick={() => rowState.askUnsubscribe(feed)}
    >
      Unsubscribe
    </button>
    {#if site !== null}
      <a href={site} target="_blank" rel="noopener noreferrer" aria-label="Open site: {name}"
        >Open site</a
      >
    {/if}
  </span>
  {#if busy}
    <span class="row-status" role="status">購読しています…</span>
  {:else if rowState.rowNotices.has(feed.id)}
    <span class="row-status" role="status">{rowState.rowNotices.get(feed.id)}</span>
  {/if}
  {#if rowState.rowErrors.has(feed.id)}
    <span class="row-error" role="alert">{rowState.rowErrors.get(feed.id)}</span>
  {/if}
{/snippet}

<div class="issues">
  {#if !rowState.ready}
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
        {@const visible = shown[index] ?? item}
        <li>
          {#if destination !== null}
            <button type="button" class="metric" onclick={() => moveTo(destination)}>
              {@render card(item, visible)}
              <span class="arrow"><Icon name="chevronRight" /></span>
            </button>
          {:else}
            <div class="metric">{@render card(item, visible)}</div>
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
  <Dialog
    bind:open={rowState.confirmOpen}
    title={rowState.confirming === null ? "Unsubscribe" : feedName(rowState.confirming)}
  >
    {#if rowState.confirming !== null}
      <p class="confirm">{unsubscribeConfirmText(rowState.confirming)}</p>
      <div class="confirm-actions">
        <button type="button" onclick={() => (rowState.confirmOpen = false)}>Cancel</button>
        <button type="button" class="danger" onclick={() => rowState.unsubscribe()}>
          Unsubscribe
        </button>
      </div>
      {#if rowState.confirmError !== null}
        <p class="row-error" role="alert">{rowState.confirmError}</p>
      {/if}
    {/if}
  </Dialog>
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

  .row-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    align-items: center;
  }

  .row-actions button,
  .row-actions a {
    padding: 0.125rem 0.625rem;
    font-size: 0.8125rem;
  }

  /* Open site はリンクだが、ほかの操作のボタンと同じ見た目にする */
  .row-actions a {
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-small);
    background: var(--raised);
    color: inherit;
    text-decoration: none;
  }

  .row-actions a:hover {
    background: var(--hover);
  }

  .done {
    color: var(--success);
    font-size: 0.8125rem;
  }

  .row-status {
    color: var(--muted);
    font-size: 0.8125rem;
  }

  .row-error {
    margin: 0;
    color: var(--danger);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }

  .confirm {
    margin: 0 0 1rem;
  }

  .confirm-actions .danger {
    color: var(--danger);
  }

  .confirm-actions {
    display: flex;
    gap: 0.5rem;
    justify-content: flex-end;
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
