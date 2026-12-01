<script lang="ts">
  import type { AdminCurrentHealth } from "@sendo-reader/core";
  import { formatDateTime, fromNow } from "../../lib/format";
  import { formatWorst, metricLabel } from "../../lib/health-events";
  import {
    healthConclusion,
    healthDestination,
    healthStateBadge,
    healthTargets,
    showJudgedAt,
  } from "../../lib/health-summary";
  import Icon from "../Icon.svelte";

  /**
   * 健全性の指標ごとの今の判定（docs/decisions/system.md の 8）。sendo が今の状態の応答に入れて返したものを、
   * sendo の順のまま出す。全体の結論は、指標の状態を数えて書くだけで、判定し直さない。区画のある指標は、押すと
   * その区画まで画面を送り、焦点を移す（URL は変えない）
   */
  let {
    health,
    collectedAt,
    onMove,
  }: {
    health: AdminCurrentHealth[];
    /** 今の状態を集めた時刻。判定した時刻がこれと違う指標だけ、時刻を出す */
    collectedAt: number;
    /** 押したときに、移り先の要素の id を渡す */
    onMove: (id: string) => void;
  } = $props();

  const conclusion = $derived(healthConclusion(health));
</script>

{#snippet card(item: AdminCurrentHealth)}
  {@const badge = healthStateBadge(item.state)}
  {@const targets = healthTargets(item.targets)}
  <span class="head">
    <span class="name">{metricLabel(item.metric)}</span>
    <span class="badge {badge.tone}">{badge.label}</span>
  </span>
  <span class="value">{formatWorst(item.value, item.unit)}</span>
  {#if targets !== null}
    <span class="detail">{targets}</span>
  {/if}
  {#if showJudgedAt(item.judgedAt, collectedAt)}
    <span class="detail">
      Judged
      <time datetime={new Date(item.judgedAt).toISOString()} title={formatDateTime(item.judgedAt)}
        >{fromNow(item.judgedAt)}</time
      >
    </span>
  {/if}
{/snippet}

<section aria-labelledby="system-health">
  <h2 id="system-health">Health</h2>
  <!-- 15 秒ごとの読み直しで読み上げないよう、ライブリージョンにしない -->
  <p class="conclusion {conclusion.tone}">{conclusion.text}</p>
  <ul class="metrics">
    {#each health as item, index (index)}
      {@const destination = healthDestination(item.metric)}
      <li>
        {#if destination !== null}
          <button type="button" class="metric" onclick={() => onMove(destination)}>
            {@render card(item)}
            <span class="arrow"><Icon name="chevronRight" /></span>
          </button>
        {:else}
          <div class="metric">{@render card(item)}</div>
        {/if}
      </li>
    {/each}
  </ul>
  <p class="note">
    健全性の指標ごとの今の判定です。sendo
    が今の状態を集めたときに決めます（外のサービスは最後の標本、標本の止まりは見張りの最後の判定）。Unknown
    は、値が足りないか、sendo
    を起動し直した直後で決めなかったことで、問題には数えません。押すと、詳しい区画へ移ります。
  </p>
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

  .conclusion {
    margin: 0;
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

  /* 1 つの最小の幅で、入る数だけ並べて折り返す。スマートフォンの幅（390px）では 2 列 */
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
    }
  }

  li {
    display: grid;
    min-width: 0;
  }

  .metric {
    position: relative;
    display: grid;
    gap: 0.25rem;
    align-content: start;
    min-width: 0;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    overflow-wrap: anywhere;
  }

  button.metric {
    padding-right: 1.75rem;
    cursor: pointer;
  }

  button.metric:hover {
    background: var(--hover);
  }

  .arrow {
    position: absolute;
    top: 0.625rem;
    right: 0.375rem;
    color: var(--muted);
  }

  .head {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.5rem;
    align-items: center;
  }

  .name {
    font-size: 0.875rem;
  }

  .value {
    font-variant-numeric: tabular-nums;
  }

  .detail,
  .note {
    margin: 0;
    color: var(--muted);
    font-size: 0.75rem;
  }

  .note {
    font-size: 0.875rem;
  }

  /* 色だけに頼らず、言葉を必ず出す。緑・黄・赤は、文字と枠に色を付ける（緑・黄・赤は Backlogs と、黄と赤は Recent issues の State と同じ色） */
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
</style>
