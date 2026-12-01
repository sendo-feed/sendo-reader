<script lang="ts">
  import type { AdminHealthEvent } from "@sendo-reader/core";
  import { formatDateTime, formatDuration, fromNow, truncate } from "../../lib/format";
  import type { StatusPoller } from "../../lib/system-status.svelte";
  import Problem from "../settings/Problem.svelte";

  /**
   * 健全性の指標の直近の記録（docs/decisions/system.md の 7）。sendo が 10 分ごとの標本で見つけた、悪い状態 1 回
   * ごとの行を、sendo が返した順（始めた時刻の新しい順）のまま出す。指標の名前、対象、状態、単位は sendo から
   * 来た文字なので、知らない値もプレーンテキストのまま出す。読み直しは、今の状態と同じく見えている間だけ
   * 15 秒ごと（poller）
   */
  let { poller }: { poller: StatusPoller<AdminHealthEvent[]> } = $props();

  const events = $derived(poller.status);

  /** 知っている指標の短い呼び名 */
  const METRICS: Record<string, string> = { "backlog-delay": "Backlog delay" };

  /** 状態の言葉と色のクラス。知らない値は、そのままの文字で色を付けずに出す */
  const STATES: Record<string, { label: string; tone: string }> = {
    critical: { label: "Critical", tone: "danger" },
    warning: { label: "Warning", tone: "warning" },
  };

  function metricLabel(metric: string): string {
    // Object.prototype の名前（constructor など）を引かないよう、自分の項目だけを見る
    return Object.hasOwn(METRICS, metric) ? (METRICS[metric] as string) : truncate(metric, 64);
  }

  function stateBadge(state: string) {
    return Object.hasOwn(STATES, state)
      ? (STATES[state] as { label: string; tone: string })
      : { label: truncate(state, 64), tone: "plain" };
  }

  function tone(state: string): string {
    return Object.hasOwn(STATES, state) ? (STATES[state] as { tone: string }).tone : "plain";
  }

  /** いちばん悪かった値。minutes は Waited と同じ書き方。知らない単位は数と単位をそのまま */
  function worst(event: AdminHealthEvent): string {
    if (event.worstValue === null) return "—";
    if (event.unit === "minutes") return formatDuration(event.worstValue * 60_000);
    if (event.unit === null || event.unit === "") return event.worstValue.toLocaleString();
    return `${event.worstValue.toLocaleString()} ${truncate(event.unit, 64)}`;
  }
</script>

<section aria-labelledby="system-recent-issues">
  <h2 id="system-recent-issues">Recent issues</h2>
  <p class="note">
    sendo が 10 分ごとの標本で見つけた、管理者が対処すべき問題です。1 回の悪い状態を 1 行にし、State
    はその間でいちばん悪かった状態です。Critical が続くと、sendo は、Settings
    で通知を受けている管理者の端末に知らせ、解けたときも知らせます。
  </p>
  {#if events === null}
    {#if poller.error !== null && !poller.loading}
      <Problem error={poller.error} retry={() => poller.retry()} retryLabel="Retry" />
    {:else}
      <p class="muted" role="status">読み込んでいます…</p>
    {/if}
  {:else}
    {#if poller.error !== null}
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
    {#if events.length === 0}
      <p class="muted">記録された問題はありません。</p>
    {:else}
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Metric</th>
              <th scope="col">Target</th>
              <th scope="col">State</th>
              <th scope="col">Started</th>
              <th scope="col" class="number">Duration</th>
              <th scope="col" class="number">Worst</th>
            </tr>
          </thead>
          <tbody>
            {#each events as event, index (index)}
              {@const badge = stateBadge(event.state)}
              <tr>
                <th scope="row">{metricLabel(event.metric)}</th>
                <td>{event.target === "" ? "—" : truncate(event.target, 64)}</td>
                <td><span class="badge {badge.tone}">{badge.label}</span></td>
                <td>
                  <time
                    datetime={new Date(event.startedAt).toISOString()}
                    title={formatDateTime(event.startedAt)}
                    >{fromNow(event.startedAt)}</time
                  >
                </td>
                <td class="number">
                  {#if event.endedAt === null}
                    <span class="ongoing {tone(event.lastState)}">Ongoing</span>
                  {:else}
                    {formatDuration(event.endedAt - event.startedAt)}
                  {/if}
                </td>
                <td class="number">{worst(event)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  {/if}
</section>

<style>
  section {
    display: grid;
    gap: 0.5rem;
  }

  h2 {
    margin: 0;
    font-size: 1rem;
  }

  .note,
  .muted {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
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

  /* 色だけに頼らず、言葉を必ず出す。黄と赤は、文字と枠に色を付ける（Backlogs の状態と同じ色） */
  .badge {
    display: inline-block;
    padding: 0 0.375rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-small);
    font-size: 0.75rem;
    line-height: 1.5;
  }

  .badge.warning {
    border-color: var(--warning);
    color: var(--warning);
  }

  .badge.danger {
    border-color: var(--danger);
    color: var(--danger);
  }

  /* 続いている記録は、最後の状態の色で Ongoing を出す */
  .ongoing.warning {
    color: var(--warning);
  }

  .ongoing.danger {
    color: var(--danger);
  }
</style>
