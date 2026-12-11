<script lang="ts">
  import { pullProgress, pullReady } from "../lib/gestures";
  import type { ListRefresh } from "../lib/list/list-refresh.svelte";

  /**
   * 一覧の先頭で下に引いたときの、すき間（ArticleList.svelte）。引いた分だけ一覧を下に押し、まんなかに、
   * 回る印だけを出す（文字は出さない）。離すと、更新している間は小さなすき間を残し、終わったら閉じる。
   * 引いた長さと更新している間は lib/list/list-refresh.svelte.ts
   */
  let { refresh }: { refresh: ListRefresh } = $props();
</script>

<div
  class="pull"
  class:dragging={refresh.dragging}
  class:pull-busy={refresh.refreshing}
  style:height={refresh.refreshing ? undefined : `${refresh.pull}px`}
>
  {#if refresh.pull > 0 || refresh.refreshing}
    <svg
      class="spinner"
      class:ready={pullReady(refresh.pull)}
      viewBox="0 0 24 24"
      aria-hidden="true"
      style:opacity={refresh.refreshing ? undefined : String(pullProgress(refresh.pull))}
      style:transform={refresh.refreshing
        ? undefined
        : `rotate(${Math.round(refresh.pull * 3)}deg)`}
    >
      <path d="M12 3a9 9 0 1 0 9 9" />
    </svg>
  {/if}
  {#if refresh.refreshing}
    <span class="visually-hidden" role="status">Refreshing…</span>
  {/if}
</div>

<style>
  /* 先頭で下に引いたときの、すき間。引いた分だけ、一覧を下に押す */
  .pull {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    height: 0;
    overflow: hidden;
    transition: height 0.2s ease-out;
  }

  /* 引いている最中は、指の動きにそのまま付いていく */
  .pull.dragging {
    transition: none;
  }

  .pull-busy {
    height: 3.25rem;
  }

  .spinner {
    flex: none;
    width: 1.25rem;
    height: 1.25rem;
    fill: none;
    stroke: var(--faint);
    stroke-width: 2;
    stroke-linecap: round;
  }

  /* 離せば更新する、ところまで引いた */
  .spinner.ready {
    stroke: var(--accent);
  }

  .pull-busy .spinner {
    stroke: var(--muted);
    animation: pull-spin 0.8s linear infinite;
  }

  @keyframes pull-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .pull {
      transition: none;
    }

    .pull-busy .spinner {
      animation: none;
    }
  }
</style>
