<script lang="ts">
  import {
    type AdminJobAttempt,
    type AdminJobRun,
    type AdminJobRunTotals,
    type AdminRange,
    FailedJobRuns,
    jobAttempts,
  } from "@sendo-reader/core";
  import { untrack } from "svelte";
  import { admin } from "../../lib/admin";
  import { formatDateTime, fromNow, truncate } from "../../lib/format";
  import { type AdminFatal, adminFatal } from "../../lib/system-status.svelte";
  import Icon from "../Icon.svelte";
  import Problem from "../settings/Problem.svelte";

  /**
   * 実行の記録（docs/decisions/system.md の 5）。選んだ期間の、種類ごとの集計の表と、失敗した実行
   * （retrying と gave_up）の一覧を出す。行の種類の名前を押すと、その行の下に同じ仕事のすべての回を出す。
   * retrying と gave_up の 2 本の一覧を混ぜるのは core の FailedJobRuns、同じ仕事の回を並べるのは jobAttempts。
   *
   * 開いたときと、期間（range）が変わったときに読む。自動では読み直さない。期間が変わったら、読みかけの
   * 求め（集計、一覧、More、同じ仕事の回）を中断し、届いても使わない。広げていた行は閉じる。管理者でない
   * （403）か古い sendo（404）なら、onFatal で画面全体を替えてもらう（6）。
   *
   * 種類と失敗の種類は sendo から来た文字なので、テキストのまま出す。
   */
  let { range, onFatal }: { range: AdminRange; onFatal: (fatal: AdminFatal) => void } = $props();

  /** 1 ページの行の数 */
  const PAGE = 50;
  /** 同じ仕事の回を読むときの 1 ページ（同じ仕事の回は、多くても数十） */
  const ATTEMPT_PAGE = 200;

  /** 失敗を、画面全体を替えるものか、その区画に出すものかに分ける */
  function handle(error: unknown, show: (error: unknown) => void): void {
    const fatal = adminFatal(error);
    if (fatal !== null) onFatal(fatal);
    else show(error);
  }

  // --- 集計 ---

  let totals = $state<AdminJobRunTotals[] | null>(null);
  let totalsError = $state<unknown>(null);
  let totalsLoading = $state(false);
  let totalsAttempt = $state(0);

  $effect(() => {
    const current = range;
    void totalsAttempt;
    const controller = new AbortController();
    totals = null;
    totalsError = null;
    totalsLoading = true;
    admin.jobRunTotals(current, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        totals = result.sort(
          (a, b) => b.gaveUp + b.retrying - (a.gaveUp + a.retrying) || a.type.localeCompare(b.type),
        );
        totalsLoading = false;
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        totalsLoading = false;
        handle(error, (shown) => (totalsError = shown));
      },
    );
    return () => controller.abort();
  });

  /** かかった時間（850ms、1.2s、3m 4s） */
  function duration(value: number): string {
    // 時計が戻った回は、sendo の集計と同じく 0 にする
    const ms = Math.max(0, value);
    if (ms < 999.5) return `${Math.round(ms)}ms`;
    // 丸めて 60.0s にならない範囲は、小数 1 桁の秒
    if (ms < 59_950) return `${(ms / 1_000).toFixed(1)}s`;
    // 先に秒に丸めてから分と秒に分ける（3m 60s にしない）
    const seconds = Math.round(ms / 1_000);
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  function average(row: AdminJobRunTotals): string {
    const runs = row.succeeded + row.retrying + row.gaveUp;
    return runs === 0 ? "—" : duration(row.totalDurationMs / runs);
  }

  // --- 失敗の一覧 ---

  let list: FailedJobRuns | null = null;
  /** いまの期間の求めを中断する合図（期間が変わったら中断する） */
  let listSignal: AbortSignal | null = null;
  let failures = $state<AdminJobRun[] | null>(null);
  let failuresError = $state<unknown>(null);
  let hasMore = $state(false);
  let moreLoading = $state(false);
  let moreError = $state<unknown>(null);
  let failuresAttempt = $state(0);

  $effect(() => {
    const current = range;
    void failuresAttempt;
    const controller = new AbortController();
    const next = new FailedJobRuns((result, cursor, signal) =>
      admin.jobRuns(
        { result, cursor, since: current.since, until: current.until, limit: PAGE },
        signal,
      ),
    );
    list = next;
    listSignal = controller.signal;
    failures = null;
    failuresError = null;
    moreError = null;
    moreLoading = false;
    hasMore = false;
    // 広げていた行は閉じ、読みかけの回も中断する（expanded の変化では、この effect を走らせない）
    untrack(() => expanded?.controller.abort());
    expanded = null;
    next.first(controller.signal).then(
      (rows) => {
        if (controller.signal.aborted) return;
        failures = rows;
        hasMore = next.hasMore;
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        handle(error, (shown) => (failuresError = shown));
      },
    );
    return () => controller.abort();
  });

  async function more() {
    const current = list;
    const signal = listSignal;
    if (current === null || signal === null || moreLoading) return;
    moreLoading = true;
    moreError = null;
    try {
      const rows = await current.more(signal);
      if (signal.aborted) return;
      failures = [...(failures ?? []), ...rows];
      hasMore = current.hasMore;
    } catch (error) {
      if (signal.aborted) return;
      handle(error, (shown) => (moreError = shown));
    } finally {
      if (!signal.aborted) moreLoading = false;
    }
  }

  // --- 同じ仕事の回 ---

  /** 広げている行（1 行だけ）。期間が変わったら閉じる */
  let expanded = $state<{
    run: AdminJobRun;
    attempts: AdminJobAttempt[] | null;
    error: unknown;
    controller: AbortController;
  } | null>(null);

  function toggle(run: AdminJobRun) {
    const open = expanded;
    open?.controller.abort();
    if (open?.run.id === run.id) {
      expanded = null;
      return;
    }
    loadAttempts(run);
  }

  async function loadAttempts(run: AdminJobRun) {
    const controller = new AbortController();
    expanded = { run, attempts: null, error: null, controller };
    try {
      // jobId だけで絞る（期間の端は渡さない。やり直しの間隔で、前の回が期間の外に出ることがあるため）
      const runs: AdminJobRun[] = [];
      let cursor: string | undefined;
      do {
        const page = await admin.jobRuns(
          { jobId: run.jobId, cursor, limit: ATTEMPT_PAGE },
          controller.signal,
        );
        runs.push(...page.runs);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      if (controller.signal.aborted || expanded?.controller !== controller) return;
      expanded = { run, attempts: jobAttempts(runs), error: null, controller };
    } catch (error) {
      if (controller.signal.aborted || expanded?.controller !== controller) return;
      handle(error, (shown) => {
        expanded = { run, attempts: null, error: shown, controller };
      });
    }
  }

  // 画面を離れたら、読んでいる同じ仕事の回も中断する
  $effect(() => () => expanded?.controller.abort());

  const RESULT_LABELS = { succeeded: "Succeeded", retrying: "Retrying", gave_up: "Gave up" };
</script>

{#snippet time(ms: number)}
  <time datetime={new Date(ms).toISOString()} title={formatDateTime(ms)}>{fromNow(ms)}</time>
{/snippet}

<div class="job-runs">
  <div class="group">
    <h3 id="system-job-runs" tabindex="-1">Job runs</h3>
    {#if totalsError !== null}
      <Problem
        error={totalsError}
        retry={() => totalsAttempt++}
        retryLabel="Retry"
        busy={totalsLoading}
      />
    {:else if totals === null}
      <p class="muted" role="status">読み込んでいます…</p>
    {:else if totals.length === 0}
      <p class="muted">この期間の実行の記録はありません。</p>
    {:else}
      <div class="scroll">
        <table aria-label="Job runs">
          <thead>
            <tr>
              <th scope="col">Type</th>
              <th scope="col" class="number">Succeeded</th>
              <th scope="col" class="number">Retrying</th>
              <th scope="col" class="number">Gave up</th>
              <th scope="col" class="number">Avg</th>
              <th scope="col" class="number">Max</th>
            </tr>
          </thead>
          <tbody>
            {#each totals as row, index (index)}
              <tr>
                <th scope="row">{truncate(row.type, 64)}</th>
                <td class="number">{row.succeeded.toLocaleString()}</td>
                <td class="number">{row.retrying.toLocaleString()}</td>
                <td class="number">{row.gaveUp.toLocaleString()}</td>
                <td class="number">{average(row)}</td>
                <td class="number">{duration(row.maxDurationMs)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>

  <div class="group">
    <h3 id="system-failed-runs" tabindex="-1">Failed runs</h3>
    {#if failuresError !== null}
      <Problem error={failuresError} retry={() => failuresAttempt++} retryLabel="Retry" />
    {:else if failures === null}
      <p class="muted" role="status">読み込んでいます…</p>
    {:else if failures.length === 0 && !hasMore}
      <p class="muted">この期間に失敗した実行はありません。</p>
    {:else}
      <p class="note">種類の名前を押すと、同じ仕事のすべての回を出します。</p>
      <div class="scroll">
        <table aria-label="Failed runs">
          <thead>
            <tr>
              <th scope="col">Type</th>
              <th scope="col">Result</th>
              <th scope="col">Error</th>
              <th scope="col" class="number">Attempt</th>
              <th scope="col">Finished</th>
            </tr>
          </thead>
          <tbody>
            {#each failures as run (run.id)}
              {@const open = expanded?.run.id === run.id}
              <tr class:open>
                <th scope="row">
                  <button
                    type="button"
                    class="toggle"
                    aria-expanded={open}
                    aria-controls={`attempts-${run.id}`}
                    onclick={() => toggle(run)}
                  >
                    <Icon name={open ? "chevronDown" : "chevronRight"} />
                    <span>{truncate(run.type, 64)}</span>
                  </button>
                </th>
                <td>{RESULT_LABELS[run.result]}</td>
                <td>{run.errorKind === null ? "—" : truncate(run.errorKind, 64)}</td>
                <td class="number">{run.attempt}</td>
                <td>{@render time(run.finishedAt)}</td>
              </tr>
              {#if open && expanded !== null}
                <tr class="attempts" id={`attempts-${run.id}`}>
                  <td colspan="5">
                    <!-- 表が画面より広くても、見えている幅で折り返す（狭い画面で、文が右に切れないように） -->
                    <div class="attempt-body">
                      {#if expanded.error !== null}
                        <Problem
                          error={expanded.error}
                          retry={() => loadAttempts(run)}
                          retryLabel="Retry"
                        />
                      {:else if expanded.attempts === null}
                        <p class="muted" role="status">読み込んでいます…</p>
                      {:else}
                        <ol class="attempt-list" aria-label={`Attempts of ${run.type}`}>
                          {#each expanded.attempts as item (item.attempt)}
                            {#if item.runs.length === 0}
                              <li class="missing">
                                <span class="number">#{item.attempt}</span>
                                <span>No record</span>
                                <span class="muted">
                                  途中で落ちたか、記録を書けなかったか、残す日数を過ぎて消えた回です。
                                </span>
                              </li>
                            {:else}
                              {#each item.runs as attempt (attempt.id)}
                                <li>
                                  <span class="number">#{item.attempt}</span>
                                  <span>{RESULT_LABELS[attempt.result]}</span>
                                  <span>
                                    {attempt.errorKind === null
                                      ? ""
                                      : truncate(attempt.errorKind, 64)}
                                  </span>
                                  <span class="muted">
                                    {@render time(attempt.finishedAt)}
                                    · {duration(attempt.finishedAt - attempt.startedAt)}
                                  </span>
                                </li>
                              {/each}
                            {/if}
                          {/each}
                        </ol>
                      {/if}
                    </div>
                  </td>
                </tr>
              {/if}
            {/each}
          </tbody>
        </table>
      </div>
      {#if moreError !== null}
        <Problem error={moreError} retry={more} retryLabel="Retry" busy={moreLoading} />
      {:else if hasMore}
        <div>
          <button type="button" class="more" disabled={moreLoading} onclick={more}>
            {moreLoading ? "読み込んでいます…" : "More"}
          </button>
        </div>
      {/if}
    {/if}
  </div>
</div>

<style>
  .job-runs {
    display: grid;
    gap: 1.25rem;
  }

  .group {
    display: grid;
    gap: 0.5rem;
  }

  h3 {
    margin: 0;
    font-size: 0.875rem;
  }

  .muted,
  .note {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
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

  .toggle {
    display: inline-flex;
    gap: 0.25rem;
    align-items: center;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .toggle:hover span {
    text-decoration: underline;
  }

  .attempts td {
    padding: 0 0.5rem 0.75rem 1.75rem;
    background: var(--hover);
    white-space: normal;
  }

  tr.open th,
  tr.open td {
    border-bottom-color: transparent;
    background: var(--hover);
  }

  .attempt-body {
    position: sticky;
    left: 1.75rem;
    max-width: min(100%, calc(100vw - 4.5rem));
  }

  .attempt-list {
    display: grid;
    gap: 0.25rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .attempt-list li {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: baseline;
  }

  .missing {
    color: var(--danger);
  }

  .more {
    padding: 0.375rem 0.875rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-small);
    background: var(--raised);
    color: var(--text);
    font: inherit;
    font-size: 0.875rem;
    cursor: pointer;
  }
</style>
