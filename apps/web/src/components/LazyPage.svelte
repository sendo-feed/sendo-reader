<script lang="ts">
  import type { Component } from "svelte";
  import LoadFailed from "./LoadFailed.svelte";

  /**
   * 開いたときに読み込む画面（docs/decisions/performance.md の 1。最初の画面に要らない画面を、画面の
   * スレッドの JS の予算から外す）。読み込めなかったとき（新しい版に替わったあとの古い版のタブなど）は、
   * その文と Reload を出す（docs/decisions/ui.md の 5）
   */
  let { load }: { load: () => Promise<{ default: Component }> } = $props();
</script>

{#await load() then { default: Page }}
  <Page />
{:catch}
  <LoadFailed />
{/await}
