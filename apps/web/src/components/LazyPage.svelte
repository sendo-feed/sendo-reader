<script lang="ts">
  import type { Component } from "svelte";

  /**
   * 開いたときに読み込む画面（docs/decisions/performance.md の 1。最初の画面に要らない画面を、画面の
   * スレッドの JS の予算から外す）。読み込めなかったとき（新しい版に替わって古い版のファイルがない、
   * など）は、その文と Reload を出す
   */
  let { load }: { load: () => Promise<{ default: Component }> } = $props();
</script>

{#await load() then { default: Page }}
  <Page />
{:catch}
  <div class="load-failed" role="alert">
    <p>この画面を読み込めませんでした。読み込み直してください。</p>
    <button type="button" onclick={() => location.reload()}>Reload</button>
  </div>
{/await}

<style>
  .load-failed {
    display: grid;
    gap: 0.75rem;
    justify-items: start;
    padding: 2rem 2.5rem;
  }

  .load-failed p {
    margin: 0;
  }

  @media (max-width: 56rem) {
    .load-failed {
      padding: 1.5rem 1rem;
    }
  }
</style>
