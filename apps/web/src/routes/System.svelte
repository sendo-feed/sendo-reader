<script lang="ts">
  import Problem from "../components/settings/Problem.svelte";
  import Health from "../components/system/Health.svelte";
  import History from "../components/system/History.svelte";
  import JobRuns from "../components/system/JobRuns.svelte";
  import RecentIssues from "../components/system/RecentIssues.svelte";
  import { admin } from "../lib/admin";
  import { formatBytes } from "../lib/content-storage.svelte";
  import { formatDateTime, formatDuration, fromNow, truncate } from "../lib/format";
  import { DEFAULT_PERIOD, PERIODS, type Period, periodRange } from "../lib/system-charts";
  import {
    STATUS_INTERVAL_MS,
    StatusPoller,
    StatusUpdatesConnection,
  } from "../lib/system-status.svelte";

  /**
   * System の画面（docs/decisions/system.md）。sendo の管理者が、裏の仕事が進んでいるか、詰まっていないかを
   * 確かめる。sendo のその時の値なので、手元に置かず、開くたびに sendo に聞く（2）。今の状態は、画面が
   * 見えている間だけ、状態の通知で変わったと知らされたときと 15 秒ごとに読み直す（3）。管理者でない（403）か、管理者の API のない古い sendo（404）
   * なら、中身を出さず、読み直しも止める（6）。
   *
   * 仕組みの名前と仕事の種類は sendo から来た文字なので、プレーンテキストのまま出す。
   *
   * 入口はサイドバーの Dashboard の下（components/Sidebar.svelte。管理者にだけ、Admin のラベル付きで出す。管理者かを
   * 聞くのは lib/admin-entry.svelte.ts）。
   *
   * - 画面の上の Health（全体の結論と、指標ごとの今の判定）は components/system/Health.svelte
   * - 今の状態と Recent issues の読み直しと、いつ状態の通知につなぐか・閉じるかは lib/system-status.svelte.ts、
   *   API の窓口は lib/admin.ts
   * - 時間の変化のグラフは components/system/History.svelte（期間の端は、この画面で 1 回だけ決める）、実行の記録は
   *   components/system/JobRuns.svelte
   */
  const poller = new StatusPoller((signal) => admin.status(signal), document, STATUS_INTERVAL_MS, {
    onResumed: () => connection.resumed(),
  });

  /**
   * 健全性の指標の直近の記録（7）。今の状態とは別の求めにし、同じく見えている間だけ、知らせと 15 秒ごとに
   * 読み直す。記録の API のない古い sendo（404）では、区画ごと出さず、画面全体は替えない。403 は画面全体を替える
   */
  const healthPoller = new StatusPoller(
    (signal) => admin.recentHealthEvents(signal),
    document,
    STATUS_INTERVAL_MS,
    { unavailable: "hide", onResumed: () => connection.resumed() },
  );

  /**
   * 状態の通知（3）。画面を出していて、見えている間だけつなぎ、知らせで今の状態と Recent issues を読み直す。
   * つながらなくても、15 秒ごとの読み直しで動く
   */
  const connection = new StatusUpdatesConnection(poller, healthPoller);
  // 下の effect の並びは、テスト（test/system-effects.svelte.ts）が写している。変えたら、そちらも直す
  $effect(() => poller.start());
  $effect(() => healthPoller.start());
  $effect(() => connection.start());
  // 画面全体を替える失敗は、どちらで受けても、もう片方の読み直しと状態の通知も止める
  $effect(() => {
    if (healthPoller.fatal !== null) poller.fail(healthPoller.fatal);
  });
  $effect(() => {
    if (poller.fatal !== null) {
      healthPoller.fail(poller.fatal);
      connection.stop();
    }
  });

  const status = $derived(poller.status);

  /**
   * 期間（4）。画面のメモリーにだけ持ち、開き直すと 24h に戻る。端は、開いたときと期間を選んだときに
   * 1 回だけ決め、グラフと実行の記録に同じ端を渡す。今の期間を選び直しても何もしない
   */
  let period = $state<Period>(DEFAULT_PERIOD);
  let range = $state(periodRange(DEFAULT_PERIOD));
  /** 画面全体を替える失敗（6）。グラフの読み込みで受けたときも、poller に渡して今の状態の読み直しを止める */
  const fatal = $derived(poller.fatal);

  function selectPeriod(next: Period) {
    if (next === period) return;
    period = next;
    range = periodRange(next);
  }

  /**
   * sendo が決めた遅れの状態の、言葉と色のクラス（3）。画面は状態を決め直さない。知らない値は、そのままの文字で
   * 色を付けずに出す
   */
  const STATES: Record<string, { label: string; tone: string }> = {
    idle: { label: "Idle", tone: "idle" },
    on_schedule: { label: "On schedule", tone: "success" },
    delay_expected: { label: "Delay expected", tone: "warning" },
    delayed: { label: "Delayed", tone: "danger" },
  };

  function stateBadge(state: string) {
    // Object.prototype の名前（constructor など）を引かないよう、自分の項目だけを見る
    return Object.hasOwn(STATES, state)
      ? (STATES[state] as { label: string; tone: string })
      : { label: truncate(state, 64), tone: "plain" };
  }

  /** Waited の待った長さ。sendo と同じく、起点から集めた時刻までで測る（画面の時計では測らない） */
  function waited(waitedSince: number | null, collectedAt: number): string {
    return waitedSince === null ? "—" : formatDuration(collectedAt - waitedSince);
  }

  /**
   * 押した指標の区画（8）まで画面を送り、焦点を移す。URL と履歴は変えない。区画がまだない（History を読んでいる
   * など）ときは何もしない
   */
  function moveTo(id: string) {
    const target = document.getElementById(id);
    if (target === null) return;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }

  /** 使用量の割合。Health の storage-usage（sendo の判定）と同じく、切り捨てた百分率にする（8） */
  function percent(used: number, limit: number): string {
    if (limit === 0) return "";
    return ` (${Math.floor((used * 100) / limit)}%)`;
  }
</script>

{#snippet time(ms: number | null)}
  {#if ms === null}
    <span class="muted">—</span>
  {:else}
    <time datetime={new Date(ms).toISOString()} title={formatDateTime(ms)}>{fromNow(ms)}</time>
  {/if}
{/snippet}

<main class="system">
  <header>
    <h1>System</h1>
    {#if fatal === null}
      <p class="lead">
        セルフホストした Sendo の管理者（ADMIN_EMAILS
        にメールがある人）だけが見られる、裏の仕事の今の状態と、時間の変化です。今の判定（Health）、直近の問題（Recent
        issues）と今の状態は、開いている間、変わったと知らされたときと 15
        秒ごとに読み直します。History（グラフと実行の記録）は、開いたときと期間を選んだときに読みます。インターネット接続が必要です。
      </p>
    {/if}
  </header>

  {#if fatal === "admin_required"}
    <p class="message" role="alert">この画面は管理者だけが見られます。</p>
  {:else if fatal === "unavailable"}
    <p class="message" role="alert">この sendo は System の画面に対応していません。</p>
  {:else}
    {@render statusMeta()}
    {#if status !== null && status.health !== null && status.health.length > 0}
      <!-- 今の判定を返さない前の版の sendo では、区画ごと出さない（8） -->
      <Health health={status.health} collectedAt={status.collectedAt} onMove={moveTo} />
    {/if}
    {#if !healthPoller.hidden}
      <RecentIssues poller={healthPoller} />
    {/if}
    {@render current()}

    <section class="history" aria-labelledby="system-history">
      <div class="history-header">
        <h2 id="system-history">History</h2>
        <fieldset class="periods" aria-label="Period">
          {#each PERIODS as option (option)}
            <button
              type="button"
              aria-pressed={period === option}
              onclick={() => selectPeriod(option)}
            >
              {option}
            </button>
          {/each}
        </fieldset>
      </div>
      <History {range} onFatal={(value) => poller.fail(value)} />
      <JobRuns {range} onFatal={(value) => poller.fail(value)} />
    </section>
  {/if}
</main>

{#snippet statusMeta()}
  <!--
    今の状態の時刻と表示（8）。今の状態から出す区画（Health、Backlogs など）の読み込み・失敗・読み直せなかった
    ことを、ここに 1 つだけ出す
  -->
  {#if status === null}
    {#if poller.error !== null && !poller.loading}
      <Problem error={poller.error} retry={() => poller.retry()} retryLabel="Retry" />
    {:else}
      <p class="muted" role="status">読み込んでいます…</p>
    {/if}
  {:else}
    <p class="meta" id="system-collected" tabindex="-1">
      Collected {@render time(status.collectedAt)} · Last sample {@render time(status.lastSampleAt)}
    </p>
    {#if poller.error !== null}
      <!-- 前の値は残す。ログインが切れたときは、ほかの画面と同じく Sign in again を出す（system.md の 6） -->
      <div class="stale">
        <p>読み直せませんでした。前の値を出しています。</p>
        <Problem
          error={poller.error}
          retry={() => poller.retry()}
          retryLabel="Retry"
          busy={poller.loading}
        />
      </div>
    {/if}
  {/if}
{/snippet}

{#snippet current()}
  {#if status !== null}
    <section aria-labelledby="system-backlogs">
      <h2 id="system-backlogs" tabindex="-1">Backlogs</h2>
      <p class="note">
        ジョブの表の外に待ちを持つ仕組みごとの積み残しです。Due は待っている数と 1
        回に拾える数、Waited
        は待った長さと遅れとみなす長さです。待った長さは、いちばん古い待ちから測ります（待ち始めを表す時刻のない仕組みは、最後に進んだ時刻か、sendo
        が起動した時刻の新しいほうから測ります）。Delay expected は次の回で片付かない見込み、Delayed
        は遅れとみなす長さを超えて待っていることを表します。どちらも sendo が決めます。
      </p>
      {#if status.backlogs.length === 0}
        <p class="muted">仕組みの報告はありません。</p>
      {:else}
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col" class="number">Due</th>
                <th scope="col" class="number">Waited</th>
                <th scope="col">Last progress</th>
              </tr>
            </thead>
            <tbody>
              {#each status.backlogs as backlog, index (index)}
                <tr>
                  <th scope="row">
                    <span class="backlog-name">{truncate(backlog.name, 64)}</span>
                    {#if backlog.state !== null}
                      {@const badge = stateBadge(backlog.state)}
                      <span class="badge {badge.tone}">{badge.label}</span>
                    {/if}
                  </th>
                  <td class="number">
                    {backlog.pending.toLocaleString()}
                    {#if backlog.perRunCount !== null}
                      / {backlog.perRunCount.toLocaleString()}
                    {/if}
                  </td>
                  <td class="number">
                    {waited(backlog.waitedSince, status.collectedAt)}
                    {#if backlog.delayAfterMinutes !== null}
                      / {formatDuration(backlog.delayAfterMinutes * 60_000)}
                    {/if}
                  </td>
                  <td class:faded={backlog.state === "idle"}>
                    {@render time(backlog.lastProgressAt)}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>

    <section aria-labelledby="system-queue">
      <h2 id="system-queue" tabindex="-1">Job queue</h2>
      <p class="note">
        仕事の種類ごとの数です。Due は時期の来た仕事、Retry due
        は借りの期限が切れたかやり直しの時期が来た仕事、Scheduled は時刻を指定して積んだ仕事、Leased
        は動いているかやり直しを待っている仕事です。
      </p>
      {#if status.jobQueue.length === 0}
        <p class="muted">ジョブの表は空です。</p>
      {:else}
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Type</th>
                <th scope="col" class="number">Due</th>
                <th scope="col">Oldest due</th>
                <th scope="col" class="number">Retry due</th>
                <th scope="col" class="number">Scheduled</th>
                <th scope="col" class="number">Leased</th>
              </tr>
            </thead>
            <tbody>
              {#each status.jobQueue as item, index (index)}
                <tr>
                  <th scope="row">{truncate(item.type, 64)}</th>
                  <td class="number">{item.unclaimedDue.toLocaleString()}</td>
                  <td>{@render time(item.oldestUnclaimedDueAt)}</td>
                  <td class="number">{item.claimedDue.toLocaleString()}</td>
                  <td class="number">{item.unclaimedScheduled.toLocaleString()}</td>
                  <td class="number">{item.claimedPending.toLocaleString()}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>

    <section aria-labelledby="system-running">
      <h2 id="system-running">Running</h2>
      {#if status.running.length === 0}
        <p class="muted">いま動いている仕事はありません。</p>
      {:else}
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Type</th>
                <th scope="col" class="number">Attempt</th>
                <th scope="col">Started</th>
              </tr>
            </thead>
            <tbody>
              {#each status.running as job, index (index)}
                <tr>
                  <th scope="row">{truncate(job.type, 64)}</th>
                  <td class="number">{job.attempt}</td>
                  <td>{@render time(job.startedAt)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>

    <section aria-labelledby="system-resources">
      <h2 id="system-resources" tabindex="-1">Storage and memory</h2>
      <dl class="resources">
        <div>
          <dt>Storage</dt>
          <dd>
            {formatBytes(status.storage.usedBytes)}
            / {formatBytes(status.storage.limitBytes)}{percent(
              status.storage.usedBytes,
              status.storage.limitBytes,
            )}
          </dd>
        </div>
        <div>
          <dt>Database file</dt>
          <dd>{formatBytes(status.storage.databaseBytes)}</dd>
        </div>
        <div>
          <dt>Memory (RSS)</dt>
          <dd>{formatBytes(status.memory.rssBytes)}</dd>
        </div>
        <div>
          <dt>Heap used</dt>
          <dd>{formatBytes(status.memory.heapUsedBytes)}</dd>
        </div>
      </dl>
    </section>
  {/if}
{/snippet}

<style>
  .system {
    display: grid;
    /* 表が画面より広がらないようにする（広い表は、表の入れ物の中で横に動かす） */
    grid-template-columns: minmax(0, 1fr);
    gap: 1.5rem;
    align-content: start;
    padding: 2rem 2.5rem 3rem;
    overflow-y: auto;
  }

  /* 狭い画面では、ページ全体を動かす（docs/decisions/ui.md の 6） */
  @media (max-width: 56rem) {
    .system {
      padding: 1.5rem 1rem 2rem;
      overflow-y: visible;
    }

    /*
     * Health から移る先（tabindex="-1" の見出しと時刻の行。JobRuns の h3 を含む）を、ページの上に固定した
     * バー（routes/Reader.svelte の .bar。高さ 3.25rem）の下に送る（docs/decisions/system.md の 8）
     */
    .system :global([tabindex="-1"]) {
      scroll-margin-top: 3.75rem;
    }
  }

  h1 {
    margin: 0;
    font-size: 1.5rem;
    letter-spacing: -0.025em;
  }

  h2 {
    margin: 0;
    font-size: 1rem;
  }

  section {
    display: grid;
    gap: 0.5rem;
  }

  .lead,
  .note,
  .meta,
  .muted {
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

  .history-header {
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

  .stale {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    color: var(--danger);
    font-size: 0.875rem;
  }

  .stale p {
    margin: 0;
  }

  .scroll {
    overflow-x: auto;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.875rem;
  }

  th,
  td {
    text-align: left;
    border-bottom: 1px solid var(--border);
    padding: 0.5rem;
    white-space: nowrap;
  }

  thead th {
    color: var(--muted);
    font-weight: 400;
    font-size: 0.75rem;
  }

  tbody th {
    font-weight: 400;
  }

  .number {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  /* 積み残しの名前の下に、sendo が決めた遅れの状態を出す（docs/decisions/system.md の 3） */
  .backlog-name {
    display: block;
  }

  .badge {
    display: inline-block;
    margin-top: 0.25rem;
    padding: 0 0.375rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-small);
    font-size: 0.75rem;
    line-height: 1.5;
  }

  /* 色だけに頼らず、言葉を必ず出す。緑・黄・赤は、文字と枠に色を付ける */
  .badge.idle {
    border-color: var(--border);
    color: var(--muted);
  }

  .badge.success {
    border-color: var(--success);
    color: var(--success);
  }

  .badge.warning {
    border-color: var(--warning);
    color: var(--warning);
  }

  .badge.danger {
    border-color: var(--danger);
    color: var(--danger);
  }

  /* 待ちが 0 の仕組みの Last progress は、やることがなかっただけなので薄くする */
  .faded {
    color: var(--muted);
  }

  .resources {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
    gap: 0.75rem;
    margin: 0;
  }

  .resources div {
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
  }

  dt {
    color: var(--muted);
    font-size: 0.75rem;
  }

  dd {
    margin: 0.25rem 0 0;
    font-variant-numeric: tabular-nums;
  }
</style>
