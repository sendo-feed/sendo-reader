<script lang="ts">
  import { untrack } from "svelte";
  import IssuesContent from "../components/dashboard/IssuesContent.svelte";
  import ReadingContent from "../components/dashboard/ReadingContent.svelte";
  import Problem from "../components/settings/Problem.svelte";
  import { useReader } from "../lib/context";
  import {
    deviceTimeZone,
    isKnownPeriodParam,
    PERIODS,
    parsePeriod,
    periodParam,
    scopeMessage,
  } from "../lib/dashboard/dashboard";
  import { DashboardPage, SIGNED_OUT } from "../lib/dashboard/dashboard-page.svelte";
  import { type DashboardTab, parseTab, scopeLine, tabParam } from "../lib/dashboard/issues";
  import { router } from "../lib/router.svelte";

  /**
   * Dashboard の画面（docs/decisions/dashboard.md）。Reading（読んだ記事と読んでいた時間のふり返り）と Issues（利用者
   * が対処すべき指標。docs/decisions/dashboard-issues.md）の 2 つのタブに分ける（1）。どちらも sendo のその時の値
   * なので、手元に置かず、開くたびに sendo に聞く（2）。開いたときは、どちらのタブを出していても両方を別々に読む
   * （1）。タブで選んでいるワークスペースの範囲を渡して読む（3）。
   *
   * 入口はサイドバーの Manage semantic tags の下（components/Sidebar.svelte。すべての利用者に出す）。タブは URL の
   * ?tab=（Reading は付けない。lib/router.svelte.ts の setDashboardTab）、期間は URL の ?period=（Today は付けない。
   * lib/router.svelte.ts の setDashboardPeriod）に持つ。
   *
   * - 範囲、読むきっかけ（範囲・期間・送られていない操作・前に戻った・つながった・手元のデータを消した）、
   *   Retry、サイドバーの入口の印とのつなぎ、手元で開ける記事は lib/dashboard/dashboard-page.svelte.ts（DashboardPage）
   * - 期間の端（端末のタイムゾーンの暦の日）、範囲（タブの選択を手元のワークスペースの一覧で絞る）、数と時間の
   *   書き方、When のマスの濃さは lib/dashboard/dashboard.ts
   * - Reading の読む時機、前の表示を消すか残すか、失敗の出し分けは lib/dashboard/reading-summary.svelte.ts（ReadingLoader）。
   *   集計の中身（Totals、Articles、Feeds、When）は components/dashboard/ReadingContent.svelte
   * - Issues のタブの中身は components/dashboard/IssuesContent.svelte、呼び名・数・行の書き方とタブの上の範囲の
   *   表示は lib/dashboard/issues.ts、読む時機と失敗の出し分けは lib/dashboard/issues-loader.svelte.ts
   *   （IssuesLoader）。結論の行と状態のバッジは System の Health と同じ lib/system/health-summary.ts を使う
   * - Articles から開く手元の記事は、一覧を持たない記事の画面（/dashboard?article=<id>）。routes/Reader.svelte が
   *   ArticleView を standalone で出し、前後の記事への移動はない
   */
  const reader = useReader();

  const period = $derived(parsePeriod(router.url.searchParams.get("period")));

  /** 出しているタブ（1）。URL のクエリに持つ（知らない値は Reading） */
  const tab = $derived<DashboardTab>(parseTab(router.url.searchParams.get("tab")));

  const page = new DashboardPage(reader, () => period, {
    now: () => Date.now(),
    timeZone: deviceTimeZone,
  });
  const loader = page.reading;
  const issuesLoader = page.issues;
  page.connect();

  // 知らない期間（?period=24h など）は Today として出し、URL も Today の形に置き換える（履歴は足さない）
  $effect(() => {
    const raw = router.url.searchParams.get("period");
    if (router.view.kind !== "dashboard" || router.articleId !== null || isKnownPeriodParam(raw)) {
      return;
    }
    untrack(() => router.setDashboardPeriod(null));
  });

  const tabs: DashboardTab[] = ["reading", "issues"];

  function selectTab(next: DashboardTab) {
    if (next === tab) return;
    router.setDashboardTab(tabParam(next));
  }

  function onTabKeydown(event: KeyboardEvent, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
        next = (index + tabs.length - 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = tabs[next];
    if (target === undefined) return;
    selectTab(target);
    document.getElementById(`dashboard-tab-${target}`)?.focus();
  }

  /** タブの上の範囲の表示（3）。出しているタブの答えを先にする */
  const readingAnswer = $derived(
    loader.summary === null ? null : { workspaces: loader.summary.workspaces },
  );
  const issuesAnswer = $derived(
    issuesLoader.health === null ? null : { workspaces: issuesLoader.health.workspaces },
  );
  const shownScope = $derived(
    scopeLine({
      shown: tab === "issues" ? issuesAnswer : readingAnswer,
      other: tab === "issues" ? readingAnswer : issuesAnswer,
      loading: loader.loading || issuesLoader.loading,
    }),
  );

  function selectPeriod(next: typeof period) {
    if (next === period) return;
    router.setDashboardPeriod(periodParam(next));
  }

  const summary = $derived(loader.summary);
  const empty = $derived(
    summary !== null &&
      summary.totals.views === 0 &&
      summary.totals.articles === 0 &&
      summary.totals.linkOpens === 0,
  );
  const retry = () => page.retryReading();
  const retryIssues = () => page.retryIssues();
</script>

<main class="dashboard">
  <header>
    <h1>Dashboard</h1>
    <p class="lead">
      読んだ記事と読んでいた時間をふり返り、購読とベルの対処の要る問題を確かめます。開いたときに
      Sendo から読みます。インターネット接続が必要です。
    </p>
  </header>

  <!-- 範囲の表示は、2 つのタブで共通にし、タブの上に 1 つだけ出す（dashboard.md の 1・3） -->
  {#if scopeMessage(page.scope) !== null}
    <p class="message">{scopeMessage(page.scope)}</p>
  {:else if shownScope?.kind === "empty"}
    <p class="message">選んだワークスペースがありません。</p>
  {:else if shownScope !== null}
    <p class="scope">
      Workspaces:
      {#if shownScope.kind === "all"}
        All
      {:else if shownScope.kind === "names"}
        {shownScope.names.join(", ")}
      {:else}
        …
      {/if}
    </p>
  {/if}

  <div class="tabs" role="tablist" aria-label="Dashboard">
    {#each tabs as item, index (item)}
      <button
        id={`dashboard-tab-${item}`}
        type="button"
        role="tab"
        aria-selected={tab === item}
        aria-controls={`dashboard-panel-${item}`}
        aria-label={item === "issues" && page.issuesBadge !== null
          ? `Issues, ${page.issuesBadge.conclusion}`
          : undefined}
        tabindex={tab === item ? 0 : -1}
        onclick={() => selectTab(item)}
        onkeydown={(event) => onTabKeydown(event, index)}
      >
        {#if item === "reading"}
          Reading
        {:else}
          Issues
          {#if page.issuesBadge !== null}
            <span class="count {page.issuesBadge.tone}">{` · ${page.issuesBadge.count}`}</span>
          {/if}
        {/if}
      </button>
    {/each}
  </div>

  {#each tabs as item (item)}
    <div
      class="panel"
      role="tabpanel"
      id={`dashboard-panel-${item}`}
      aria-labelledby={`dashboard-tab-${item}`}
      hidden={tab !== item}
    >
      {#if tab === item}
        {#if item === "reading"}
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
          {@render reading()}
        {:else}
          {@render issues()}
        {/if}
      {/if}
    </div>
  {/each}
</main>

{#snippet unreachable()}
  <div class="problem" role="alert">
    <p>Sendo に届かないため、読書の記録を表示できません。</p>
    <button type="button" disabled={loader.loading && !loader.waitingForOps} onclick={retry}>
      Retry
    </button>
  </div>
{/snippet}

{#snippet issuesUnreachable()}
  <div class="problem" role="alert">
    <p>Sendo に届かないため、対処の要る問題を表示できません。</p>
    <button
      type="button"
      disabled={issuesLoader.loading && !issuesLoader.waitingForOps}
      onclick={retryIssues}
    >
      Retry
    </button>
  </div>
{/snippet}

{#snippet issues()}
  {#if scopeMessage(page.scope) !== null}
    <!-- 読まない範囲。文はタブの上に出している -->
  {:else if issuesLoader.failure === "rejected"}
    <p class="message">対処の要る問題を調べられませんでした。</p>
  {:else if issuesLoader.failure === "unauthorized"}
    <Problem error={issuesLoader.error} retry={retryIssues} retryLabel="Retry" />
  {:else if page.issuesStopped === "unauthorized"}
    <Problem error={SIGNED_OUT} retry={retryIssues} retryLabel="Retry" />
  {:else if page.issuesStopped === "unreachable"}
    {@render issuesUnreachable()}
  {:else if issuesLoader.health === null}
    {#if issuesLoader.failure === "unreachable" && !issuesLoader.loading}
      {@render issuesUnreachable()}
    {:else}
      <p class="muted" role="status">読み込んでいます…</p>
    {/if}
  {:else}
    {#if issuesLoader.failure === "unreachable"}
      <!-- 前の表示を残し、読み直せなかったことを添える（dashboard-issues.md の 8） -->
      {@render issuesUnreachable()}
    {/if}
    <IssuesContent health={issuesLoader.health} loader={issuesLoader} />
  {/if}
{/snippet}

{#snippet reading()}
  {#if scopeMessage(page.scope) !== null}
    <!-- 読まない範囲。文はタブの上に出している -->
  {:else if loader.failure === "rejected"}
    <p class="message">読書の記録を集計できませんでした。</p>
  {:else if loader.failure === "unauthorized"}
    <Problem error={loader.error} {retry} retryLabel="Retry" />
  {:else if page.readingStopped === "unauthorized"}
    <Problem error={SIGNED_OUT} {retry} retryLabel="Retry" />
  {:else if page.readingStopped === "unreachable"}
    {@render unreachable()}
  {:else if summary === null}
    {#if loader.failure === "unreachable" && !loader.loading}
      {@render unreachable()}
    {:else}
      <p class="muted" role="status">読み込んでいます…</p>
    {/if}
  {:else}
    {#if loader.failure === "unreachable"}
      <!-- 前の表示を残し、読み直せなかったことを添える（5） -->
      {@render unreachable()}
    {/if}
    {#if empty}
      <p class="message">この期間の読書の記録はありません。短い閲覧は記録されません。</p>
    {:else}
      <ReadingContent {summary} openable={page.openable} when={page.when} />
    {/if}
  {/if}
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

  .panel {
    display: grid;
    gap: 1.25rem;
    min-width: 0;
  }

  .panel[hidden] {
    display: none;
  }

  /* Settings と同じタブの並び（dashboard.md の 1） */
  .tabs {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(6.5rem, 1fr));
    padding: 0.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
    background: var(--surface);
  }

  .tabs button {
    min-width: 0;
    min-height: 2.75rem;
    padding: 0.6rem 0.1rem;
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 0.75rem;
  }

  .tabs button[aria-selected="true"] {
    background: var(--selected);
    color: var(--accent);
    font-weight: 600;
  }

  /* 数は色だけに頼らず必ず出す。危険があれば赤、注意だけなら黄（dashboard-issues.md の 1） */
  .count.danger {
    color: var(--danger);
  }

  .count.warning {
    color: var(--warning);
  }

  .lead,
  .muted,
  .scope {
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

  .periods {
    display: flex;
    justify-self: start;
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
</style>
