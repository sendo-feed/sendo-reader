<script lang="ts">
  import {
    ApiError,
    type Bell,
    bellRemoval,
    type Feed,
    feedName,
    toSafeHttpUrl,
    type UserHealth,
    type UserHealthMetric,
    type UserHealthTarget,
  } from "@sendo-reader/core";
  import { BellList } from "../../lib/bells.svelte";
  import { useReader } from "../../lib/context";
  import { describeError } from "../../lib/errors";
  import { formatDateTime, fromNow } from "../../lib/format";
  import { healthConclusion, healthStateBadge } from "../../lib/health-summary";
  import {
    bellContent,
    fetchErrorText,
    formatIssueValue,
    formatMinutes,
    isCandidateSubscribed,
    isNoArticles,
    issueDescriptions,
    issueHeadingId,
    issueMetricLabel,
    issueRows,
    issueSection,
    issuesJudgedAt,
    issueTargets,
    withoutHiddenBells,
  } from "../../lib/issues";
  import type { IssuesLoader } from "../../lib/issues-loader.svelte";
  import { reloadGuard } from "../../lib/reload-guard.svelte";
  import { unsubscribeConfirmText } from "../../lib/unsubscribe";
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
   * 行の操作（6）は、その場で行う。Subscribe は sendo に届かないとできない操作で、待っている間の表示と失敗の文を行に
   * 出す。Unsubscribe と Remove bell は、購読の管理と Settings の Bells と同じ操作で、手元に反映して操作キューに積む。
   * 外したベルと足せた候補は、画面を出している間 loader（IssuesLoader）が覚える
   */
  let { health, loader }: { health: UserHealth; loader: IssuesLoader } = $props();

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
  /** 外したベルの対象を除いた指標。カードの補足と区画の行に使う（カードの状態と値、結論の行は metrics のまま） */
  const shown = $derived(metrics.map((item) => withoutHiddenBells(item, loader.hiddenBells)));
  const conclusion = $derived(metrics.length === 0 ? null : healthConclusion(metrics));
  const judgedAt = $derived(issuesJudgedAt(metrics));
  const subscriptionMetrics = $derived(
    metrics.filter((item) => issueSection(item.metric) === "subscriptions"),
  );
  const bellMetrics = $derived(metrics.filter((item) => issueSection(item.metric) === "bells"));

  /** 移転先の候補を購読している途中の購読（フィード ID） */
  let subscribing = $state.raw<ReadonlySet<string>>(new Set());
  /** 行ごとの、操作の失敗の文と知らせ（フィード ID かベルの ID ごと） */
  let rowErrors = $state.raw<ReadonlyMap<string, string>>(new Map());
  let rowNotices = $state.raw<ReadonlyMap<string, string>>(new Map());
  /** 購読をやめる確かめを出している購読 */
  let confirming = $state.raw<Feed | null>(null);
  let confirmOpen = $state(false);
  let confirmError = $state<string | null>(null);
  // 確かめの窓を出している間は、読み込み直すと消えるので、新しい版への自動の読み込み直しを待たせる（ui.md の 5）
  $effect(() => (confirmOpen ? reloadGuard.hold() : undefined));

  function setRow(
    map: ReadonlyMap<string, string>,
    id: string,
    text: string | null,
  ): ReadonlyMap<string, string> {
    const next = new Map(map);
    if (text === null) next.delete(id);
    else next.set(id, text);
    return next;
  }

  /**
   * 移転先の候補を、元の購読と同じワークスペースに足す（6）。元の購読が未割り当てなら、所属を指定しない（sendo の
   * デフォルトに入る）。元の購読はやめない。足せたら、応答の実際の所属が今の範囲の外なら知らせ、指標を読み直す
   */
  async function subscribeCandidate(feed: Feed, url: string) {
    if (subscribing.has(feed.id)) return;
    subscribing = new Set([...subscribing, feed.id]);
    rowErrors = setRow(rowErrors, feed.id, null);
    rowNotices = setRow(rowNotices, feed.id, null);
    try {
      // 未割り当て（null）なら、購読の追加の画面と同じく、sendo が所属先の省略に対応しているかを確かめてから省く
      // （対応していない sendo に、意図しない未割り当ての購読を作らない）。ワークスペースを知らない sendo
      // （undefined）には、何も指定しない
      const added = await reader.client.subscribe(
        url,
        null,
        feed.workspaceId === undefined ? null : (feed.workspaceId ?? { useDefault: true }),
      );
      // 購読による読み直しの間も、利用者が選んだ範囲から判定する（購読の追加の画面と同じ）
      const scope = reader.workspaceIds;
      const actual = added?.workspaceId;
      const outside =
        scope !== undefined && actual !== undefined && (actual === null || !scope.includes(actual));
      rowNotices = setRow(
        rowNotices,
        feed.id,
        outside ? "購読しました。追加先は現在の閲覧範囲外です。" : "購読しました。",
      );
      loader.candidateSubscribed(url);
    } catch (error) {
      // 元の購読の所属先が sendo で消えていた。同期で手元の所属を直す（購読の追加の画面と同じ）
      if (error instanceof ApiError && error.code === "workspace_not_found") {
        void reader.client.syncNow().catch(() => {});
      }
      rowErrors = setRow(rowErrors, feed.id, describeError(error));
    } finally {
      const next = new Set(subscribing);
      next.delete(feed.id);
      subscribing = next;
    }
  }

  function askUnsubscribe(feed: Feed) {
    confirming = feed;
    confirmError = null;
    confirmOpen = true;
  }

  /**
   * 購読をやめる（購読の管理と同じ操作。6）。手元に反映して操作キューに積む。送り終えるまで指標は読まずに読み込み中に
   * する（Dashboard が、購読の所属を変える操作が残っている間は読まない）
   */
  async function unsubscribe() {
    const feed = confirming;
    if (feed === null) return;
    confirmError = null;
    try {
      await reader.client.unsubscribe(feed.id);
      confirmOpen = false;
    } catch (error) {
      confirmError = describeError(error);
    }
  }

  /**
   * ベルを外す（Settings の Bells と同じ操作。6）。行をすぐ消し、外す操作を送り終えたあとに始めた読み直しの答えが
   * 届くまで、行とカードの補足に出さない
   */
  async function removeBell(bell: Bell) {
    rowErrors = setRow(rowErrors, bell.id, null);
    loader.hideBell(bell.id);
    try {
      await bellList.change(
        (bells) => bellRemoval(bells, bell.id),
        () => reader.client.removeBell(bell.id),
      );
      loader.bellWritten(bell.id, true);
    } catch (error) {
      loader.bellWritten(bell.id, false);
      rowErrors = setRow(rowErrors, bell.id, describeError(error));
    }
  }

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
{#snippet card(item: UserHealthMetric, visible: UserHealthMetric)}
  {@const badge = healthStateBadge(item.state)}
  {@const label = issueMetricLabel(item.metric)}
  {@const value = formatIssueValue(item.value, item.unit)}
  {@const targets = issueTargets(visible.targets, (target) => targetName(item.metric, target))}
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
              {@const content = targetName(item.metric, target)}
              {@const bell = bellList.bells.find((entry) => entry.id === target.target)}
              <span class="row-name">{content ?? "このベルは、まだ手元にありません。"}</span>
              <span class="row-meta">
                <span class="badge {badge.tone}">{badge.label}</span>
                {#if target.value !== null}
                  <span>{rowValue(item, target)}</span>
                {/if}
              </span>
              <!-- 手元にない対象には、操作を出さない（4） -->
              {#if bell !== undefined && content !== null}
                <span class="row-actions">
                  <button
                    type="button"
                    aria-label="Remove bell: {content}"
                    onclick={() => removeBell(bell)}
                  >
                    Remove bell
                  </button>
                </span>
              {/if}
              {#if rowErrors.has(target.target)}
                <span class="row-error" role="alert">{rowErrors.get(target.target)}</span>
              {/if}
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
  {@const site = toSafeHttpUrl(feed.siteUrl)}
  {@const busy = subscribing.has(feed.id)}
  <span class="row-actions">
    {#if candidate !== null}
      {#if isCandidateSubscribed(candidate.url, reader.allFeeds, loader.subscribedUrls)}
        <span class="done">Subscribed</span>
      {:else}
        <button
          type="button"
          class="primary"
          disabled={busy}
          aria-busy={busy}
          aria-label="{busy ? "Subscribing…" : "Subscribe"}: {name}"
          onclick={() => subscribeCandidate(feed, candidate.url)}
        >
          {busy ? "Subscribing…" : "Subscribe"}
        </button>
      {/if}
    {/if}
    <button type="button" aria-label="Unsubscribe: {name}" onclick={() => askUnsubscribe(feed)}>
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
  {:else if rowNotices.has(feed.id)}
    <span class="row-status" role="status">{rowNotices.get(feed.id)}</span>
  {/if}
  {#if rowErrors.has(feed.id)}
    <span class="row-error" role="alert">{rowErrors.get(feed.id)}</span>
  {/if}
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
    bind:open={confirmOpen}
    title={confirming === null ? "Unsubscribe" : feedName(confirming)}
  >
    {#if confirming !== null}
      <p class="confirm">{unsubscribeConfirmText(confirming)}</p>
      <div class="confirm-actions">
        <button type="button" onclick={() => (confirmOpen = false)}>Cancel</button>
        <button type="button" class="danger" onclick={unsubscribe}>Unsubscribe</button>
      </div>
      {#if confirmError !== null}
        <p class="row-error" role="alert">{confirmError}</p>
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
