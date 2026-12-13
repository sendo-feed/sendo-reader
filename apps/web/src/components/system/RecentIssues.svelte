<script lang="ts">
  import type { AdminHealthEvent } from "@sendo-reader/core";
  import { formatDateTime, fromNow, truncate } from "../../lib/format";
  import { formatDuration } from "../../lib/system/duration";
  import { formatWorst, metricLabel } from "../../lib/system/health-events";
  import type { StatusPoller } from "../../lib/system-status.svelte";
  import Problem from "../settings/Problem.svelte";

  /**
   * 健全性の指標の直近の記録（docs/decisions/system.md の 7）。sendo が 10 分ごとの標本で見つけた、悪い状態 1 回
   * ごとの行を、sendo が返した順（始めた時刻の新しい順）のまま出す。指標の名前、対象、状態、単位は sendo から
   * 来た文字なので、知らない値もプレーンテキストのまま出す。読み直しは、今の状態と同じく見えている間だけ、
   * 状態の通知で変わったと知らされたときと 15 秒ごと（poller）
   */
  let { poller }: { poller: StatusPoller<AdminHealthEvent[]> } = $props();

  const events = $derived(poller.status);

  /** 状態の言葉と色のクラス。知らない値は、そのままの文字で色を付けずに出す */
  const STATES: Record<string, { label: string; tone: string }> = {
    critical: { label: "Critical", tone: "danger" },
    warning: { label: "Warning", tone: "warning" },
  };

  function stateBadge(state: string) {
    return Object.hasOwn(STATES, state)
      ? (STATES[state] as { label: string; tone: string })
      : { label: truncate(state, 64), tone: "plain" };
  }

  function tone(state: string): string {
    return Object.hasOwn(STATES, state) ? (STATES[state] as { tone: string }).tone : "plain";
  }

  /** いちばん悪かった値（書き方は lib/system/health-events.ts） */
  function worst(event: AdminHealthEvent): string {
    return formatWorst(event.worstValue, event.unit);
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
              <tr class:described={event.description !== null}>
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
              <!--
                sendo の説明の文（決定の 7）。6 列をまたぐ 1 つのセルに、文字のまま出す。表は横に流れるが、文は表の
                囲みの見えている幅で折り返す
              -->
              {#if event.description !== null}
                <tr class="description">
                  <td colspan="6"><p>{event.description}</p></td>
                </tr>
              {/if}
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

  /* 説明の文の幅を、囲みの見えている幅に合わせるため、囲みの幅を cqw で測れるようにする */
  .scroll {
    overflow-x: auto;
    container-type: inline-size;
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

  /* 記録の行と説明の文の行を 1 つに見せる */
  tr.described > * {
    border-bottom: none;
  }

  /*
   * 6 列をまたぐセルの幅は表の幅になるので、中身を囲みの見えている幅（セルの左右の余白を除く）にそろえ、横に
   * 送っても左に留める。文は切らずに折り返す
   */
  tr.description td {
    padding-top: 0;
    white-space: normal;
  }

  tr.description p {
    position: sticky;
    left: 0.5rem;
    box-sizing: border-box;
    width: calc(100cqw - 1rem);
    margin: 0;
    color: var(--muted);
    overflow-wrap: anywhere;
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
