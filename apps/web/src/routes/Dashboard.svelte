<script lang="ts">
  import { type ActivityArticle, ApiError, toSafeHttpUrl } from "@sendo-reader/core";
  import { tick, untrack } from "svelte";
  import IssuesContent from "../components/dashboard/IssuesContent.svelte";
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
  import { healthConclusion } from "../lib/health-summary";
  import { type DashboardTab, issueCount, parseTab, scopeLine, tabParam } from "../lib/issues";
  import { IssuesLoader } from "../lib/issues-loader.svelte";
  import { ReadingLoader } from "../lib/reading-summary.svelte";
  import { isPlainClick, router } from "../lib/router.svelte";

  /**
   * Dashboard の画面（docs/decisions/dashboard.md）。Reading（読んだ記事と読んでいた時間のふり返り）と Issues（利用者
   * が対処すべき指標。docs/decisions/dashboard-issues.md）の 2 つのタブに分ける（1）。どちらも sendo のその時の値
   * なので、手元に置かず、開くたびに sendo に聞く（2）。開いたときは、どちらのタブを出していても両方を別々に読む
   * （1）。タブで選んでいるワークスペースの範囲を渡して読む（3）。
   *
   * 記事のタイトルと URL、フィードとワークスペースの名前は、sendo から来た信頼できないデータなので、プレーンテキスト
   * のまま出す。URL は toSafeHttpUrl を通したものだけをリンクにする
   *
   * 入口はサイドバーの Manage semantic tags の下（components/Sidebar.svelte。すべての利用者に出す）。タブは URL の
   * ?tab=（Reading は付けない。lib/router.svelte.ts の setDashboardTab）、期間は URL の ?period=（Today は付けない。
   * lib/router.svelte.ts の setDashboardPeriod）に持つ。
   *
   * - 期間の端（端末のタイムゾーンの暦の日）、範囲（タブの選択を手元のワークスペースの一覧で絞る）、数と時間の
   *   書き方、When のマスの濃さは lib/dashboard.ts
   * - Reading の読む時機、前の表示を消すか残すか、失敗の出し分けは lib/reading-summary.svelte.ts（ReadingLoader）
   * - Issues のタブの中身は components/dashboard/IssuesContent.svelte、呼び名・数・行の書き方とタブの上の範囲の
   *   表示は lib/issues.ts、読む時機と失敗の出し分け（404 でタブごと消す）は lib/issues-loader.svelte.ts
   *   （IssuesLoader）。結論の行と状態のバッジは System の Health と同じ lib/health-summary.ts を使う
   * - Articles から開く手元の記事は、一覧を持たない記事の画面（/dashboard?article=<id>）。routes/Reader.svelte が
   *   ArticleView を standalone で出し、前後の記事への移動はない
   */
  const reader = useReader();
  const loader = new ReadingLoader(
    (userId, query) => reader.client.summarizeReading(userId, query),
    { now: () => Date.now(), timeZone: deviceTimeZone },
  );

  const issuesLoader = new IssuesLoader((userId, query) => {
    // Dashboard の読み込みも、サイドバーの入口の印の 15 分を数える時刻に入れる（dashboard-issues.md の 7）
    reader.issuesMark.dashboardStarted();
    return reader.client.checkUserHealth(userId, query);
  });

  // 開いている間は、入口の印の裏の読み込みを止め、印を Issues のタブの数と同じにする（dashboard-issues.md の 7）
  $effect(() => reader.issuesMark.attachDashboard());
  $effect(() => reader.issuesMark.showDashboard(issuesLoader.health));

  const period = $derived(parsePeriod(router.url.searchParams.get("period")));

  /**
   * 出しているタブ（1）。URL のクエリに持つ（知らない値は Reading）。指標の API のない古い sendo（404）では、
   * Issues のタブごと出さない（dashboard-issues.md の 8）
   */
  const tab = $derived<DashboardTab>(
    issuesLoader.unavailable ? "reading" : parseTab(router.url.searchParams.get("tab")),
  );

  // 404 を受けたら、URL の tab=issues を外す（履歴の項目は置き換える。dashboard-issues.md の 8）。消える Issues の
  // タブに焦点があったら、Reading のタブに移す（読み上げの位置を失わないように）
  $effect(() => {
    if (!issuesLoader.unavailable) return;
    const strip =
      router.view.kind === "dashboard" &&
      router.articleId === null &&
      router.url.searchParams.get("tab") === "issues";
    if (strip) untrack(() => router.setDashboardTab(null));
  });
  // 知らない期間（?period=24h など）は Today として出し、URL も Today の形に置き換える（履歴は足さない）
  $effect(() => {
    const raw = router.url.searchParams.get("period");
    if (router.view.kind !== "dashboard" || router.articleId !== null || isKnownPeriodParam(raw)) {
      return;
    }
    untrack(() => router.setDashboardPeriod(null));
  });

  // 焦点は、タブとパネルが DOM から消える前に確かめる
  $effect.pre(() => {
    if (!issuesLoader.unavailable) return;
    const focused = document.activeElement;
    const inIssues =
      focused?.id === "dashboard-tab-issues" ||
      (focused !== null && document.getElementById("dashboard-panel-issues")?.contains(focused));
    if (!inIssues) return;
    void tick().then(() => document.getElementById("dashboard-tab-reading")?.focus());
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

  // 範囲（か、ユーザー）が変わったら、前の表示を消して指標を読み直す（期間では読み直さない。dashboard-issues.md の 8）
  $effect(() => {
    const userId = reader.user?.id ?? null;
    const current = scope;
    untrack(() =>
      issuesLoader.setRequest(
        userId !== null && current !== null && (current.kind === "all" || current.kind === "ids")
          ? { key: JSON.stringify([userId, scopeKey(current)]), userId, scope: current }
          : null,
      ),
    );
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
        if (check !== pendingCheck) return;
        loader.setPending(pending);
        issuesLoader.setPending(pending);
      },
      () => {
        // 確かめられない（版の違うタブなど）ときは、読んで、読めなかった文を出す
        if (check !== pendingCheck) return;
        loader.setPending(false);
        issuesLoader.setPending(false);
      },
    );
  });

  /**
   * Issues の行で外したベルの、外す操作を送り終えたかを確かめる（dashboard-issues.md の 6）。外したとき（書き込みを
   * 終えた）と、同期の様子の未送信の数が変わったときに確かめ直し、送り終えていたら指標を読み直す
   */
  let bellCheck = 0;
  $effect(() => {
    void reader.status?.pending;
    void reader.status?.syncing;
    if (issuesLoader.unsentBells === 0) return;
    const check = ++bellCheck;
    reader.client.listPendingBellRemovals().then(
      (ids) => {
        if (check === bellCheck) issuesLoader.bellRemovalsPending(new Set(ids));
      },
      () => {
        // 確かめられない（版の違うタブなど）ときは、送り終えたとみなして読む（外したベルを隠したままにしない）
        if (check === bellCheck) issuesLoader.bellRemovalsPending(new Set());
      },
    );
  });

  // 裏から前に戻ったとき、届かなかったあとにつながったときに読み直す（5）。一定の間隔では読み直さない
  $effect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      loader.refresh();
      issuesLoader.refresh();
    };
    const onOnline = () => {
      loader.refreshIfUnreachable();
      issuesLoader.refreshIfUnreachable();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  });

  // 手元のデータを消した（ログアウト、ユーザーの切り替え）ら、出している集計と指標を捨てる（2）
  $effect(() =>
    reader.client.onCleared(() => {
      loader.discard();
      issuesLoader.discard();
    }),
  );

  /**
   * 送られていない操作を待っていて、同期が止まっている（3）。ログインが切れて止まっていればログインし直すよう出し
   * （8 の 401）、届かなければ届かないときの表示と Retry を出す
   */
  function stoppedFor(waiting: boolean): "unauthorized" | "unreachable" | null {
    return !waiting || reader.status === null || reader.status.syncing
      ? null
      : reader.status.error === "unauthorized"
        ? "unauthorized"
        : reader.status.error !== null
          ? "unreachable"
          : null;
  }
  const opsStopped = $derived(stoppedFor(loader.waitingForOps));
  const issuesOpsStopped = $derived(stoppedFor(issuesLoader.waitingForOps));
  const signedOut = new ApiError("unauthorized", "ログインが切れているため、操作を送れない");

  function retry() {
    // 操作を待っているなら、同期を頼む（送り終えたら、確かめ直して読む）
    if (loader.waitingForOps) void reader.client.syncNow().catch(() => {});
    else loader.refresh();
  }

  function retryIssues() {
    if (issuesLoader.waitingForOps) void reader.client.syncNow().catch(() => {});
    else issuesLoader.refresh();
  }

  const tabs = $derived<DashboardTab[]>(
    issuesLoader.unavailable ? ["reading"] : ["reading", "issues"],
  );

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

  /** Issues のタブの名前に添える数と、読み上げに添える全体の結論（dashboard-issues.md の 1） */
  const issuesBadge = $derived.by(() => {
    const health = issuesLoader.health?.health ?? null;
    if (health === null) return null;
    const count = issueCount(health);
    return count === null ? null : { ...count, conclusion: healthConclusion(health).text };
  });

  /** タブの上の範囲の表示（3）。出しているタブの答えを先にする */
  const readingAnswer = $derived(
    loader.summary !== null && (loader.summary.workspacesKnown || scope?.kind === "all")
      ? { workspaces: loader.summary.workspaces }
      : null,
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
      読んだ記事と読んでいた時間をふり返り、購読とベルの対処の要る問題を確かめます。開いたときに
      Sendo から読みます。インターネット接続が必要です。
    </p>
  </header>

  <!-- 範囲の表示は、2 つのタブで共通にし、タブの上に 1 つだけ出す（dashboard.md の 1・3） -->
  {#if scopeMessage(scope) !== null}
    <p class="message">{scopeMessage(scope)}</p>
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
        aria-label={item === "issues" && issuesBadge !== null
          ? `Issues, ${issuesBadge.conclusion}`
          : undefined}
        tabindex={tab === item ? 0 : -1}
        onclick={() => selectTab(item)}
        onkeydown={(event) => onTabKeydown(event, index)}
      >
        {#if item === "reading"}
          Reading
        {:else}
          Issues
          {#if issuesBadge !== null}
            <span class="count {issuesBadge.tone}">{` · ${issuesBadge.count}`}</span>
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
  {#if scopeMessage(scope) !== null}
    <!-- 読まない範囲。文はタブの上に出している -->
  {:else if issuesLoader.failure === "rejected"}
    <p class="message">対処の要る問題を調べられませんでした。</p>
  {:else if issuesLoader.failure === "unauthorized"}
    <Problem error={issuesLoader.error} retry={retryIssues} retryLabel="Retry" />
  {:else if issuesOpsStopped === "unauthorized"}
    <Problem error={signedOut} retry={retryIssues} retryLabel="Retry" />
  {:else if issuesOpsStopped === "unreachable"}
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
  {#if scopeMessage(scope) !== null}
    <!-- 読まない範囲。文はタブの上に出している -->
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
  {:else}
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

  h3 {
    margin: 0;
    font-size: 1rem;
  }

  section {
    display: grid;
    gap: 0.75rem;
    min-width: 0;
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
