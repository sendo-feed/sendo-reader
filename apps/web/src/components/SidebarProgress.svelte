<script lang="ts">
  import type { ListProgress } from "../lib/list/list.svelte";
  import Icon from "./Icon.svelte";

  /**
   * サイドバーの上の、未読の数と、開いている一覧の進み具合の輪（components/Sidebar.svelte から分けた）。
   * 押すと、進み具合の窓を開く（一覧を開いていなければ押せない）
   */
  let {
    progress,
    total,
    compact,
    onprogress,
  }: {
    /** 開いている一覧の進み具合（一覧を開いていなければ null） */
    progress: ListProgress | null;
    /** 未読の数 */
    total: number;
    /** サイドバーをアイコンだけに畳んでいる（広い画面だけで効く） */
    compact: boolean;
    onprogress: () => void;
  } = $props();
</script>

<button
  type="button"
  class="today"
  class:compact
  disabled={progress === null}
  aria-label={progress === null
    ? `${total} unread`
    : `${total} unread. Progress ${progress.percent}%`}
  title="Progress"
  onclick={onprogress}
>
  {#if progress !== null}
    <svg class="gauge" viewBox="0 0 36 36" aria-hidden="true">
      <circle class="track" cx="18" cy="18" r="15.9155" />
      {#if progress.percent > 0}
        <circle
          class="bar"
          cx="18"
          cy="18"
          r="15.9155"
          stroke-dasharray={`${progress.percent} 100`}
        />
      {/if}
    </svg>
    <span class="percent">{progress.percent}<small>%</small></span>
  {:else}
    <span class="progress-icon"><Icon name="inbox" /></span>
  {/if}
  <span class="numbers">
    <strong>{total}</strong>
    <span>unread</span>
    {#if progress !== null}
      <span class="done">
        {progress.remaining === 0 && progress.done === 0
          ? "この一覧に未読はありません"
          : `この一覧で ${progress.done} 件読みました`}
      </span>
    {/if}
  </span>
</button>

<style>
  .today {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0 0.5rem 0.75rem;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--raised);
    text-align: start;
  }

  .today:disabled {
    opacity: 1;
  }

  .progress-icon {
    display: none;
  }

  .gauge {
    flex: none;
    width: 3rem;
    height: 3rem;
    transform: rotate(-90deg);
    fill: none;
    stroke-width: 3.5;
  }

  .track {
    stroke: var(--hover);
  }

  .bar {
    stroke: var(--accent);
    stroke-linecap: round;
    transition: stroke-dasharray 0.3s ease-out;
  }

  .percent {
    position: absolute;
    left: 0.75rem;
    width: 3rem;
    font-size: 0.75rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }

  .percent small {
    font-size: 0.5625rem;
  }

  .numbers {
    min-width: 0;
    color: var(--muted);
    font-size: 0.8125rem;
    line-height: 1.35;
  }

  .numbers strong {
    color: var(--text);
    font-size: 1.375rem;
    font-variant-numeric: tabular-nums;
    line-height: 1.1;
  }

  .done {
    display: block;
    font-size: 0.75rem;
  }

  /* アイコンだけに畳んだサイドバー（Sidebar.svelte の .compact と同じ広さで効かせる） */
  @media (width > 56rem) {
    .compact {
      justify-content: center;
      height: 3rem;
      padding: 0;
    }

    .compact .progress-icon {
      display: flex;
    }

    .compact .gauge {
      width: 2.25rem;
      height: 2.25rem;
    }

    .compact .percent {
      left: 0;
      width: 100%;
    }

    /* 数は、アイコンだけのときも読み上げられるように残す */
    .compact .numbers {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
  }
</style>
