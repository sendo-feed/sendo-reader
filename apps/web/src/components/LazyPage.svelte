<script lang="ts">
  import type { Component } from "svelte";
  import LoadFailed from "./LoadFailed.svelte";

  /**
   * 開いたときに読み込む画面（docs/decisions/performance.md の 1。最初の画面に要らない画面を、画面の
   * スレッドの JS の予算から外す）。読み込めなかったとき（新しい版に替わったあとの古い版のタブなど）は、
   * その文と Reload を出す（docs/decisions/ui.md の 5）
   *
   * これで読み込むのは、最初の画面に要らない画面（購読の管理、設定、Manage semantic tags、Dashboard、System）。
   * PDF の記事を開いたときに読み込む PDF.js（PdfView.svelte。記事の画面が読み込む）は、これと分け、Service Worker
   * の precache に入れず、読み込めなければ抜いた文字の全文に落とす（docs/decisions/pdf.md の 2）。開いたときや操作したときに
   * 読み込むもの（操作したときに読み込むのは、今は記事の書き出しだけ）を足すなら、先に決定を直す
   */
  let { load }: { load: () => Promise<{ default: Component }> } = $props();
</script>

{#await load() then { default: Page }}
  <Page />
{:catch}
  <LoadFailed />
{/await}
