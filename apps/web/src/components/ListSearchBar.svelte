<script lang="ts">
  import type { ListSearch } from "../lib/list/list-search.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 一覧の見出しに出す、検索の入力と、探す言葉のベルのボタン（ArticleList.svelte の検索の画面）。
   * 探すのを待つことと、ベルの付け外しは lib/list/list-search.svelte.ts
   */
  let { search, controller }: { search: string; controller: ListSearch } = $props();

  /** Enter か Esc で、入力から抜ける（そのあと j / k で結果を移れる。スマホではキーボードを閉じる） */
  function onKeydown(event: KeyboardEvent & { currentTarget: HTMLInputElement }) {
    if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
    event.preventDefault();
    event.currentTarget.blur();
  }

  /** 検索の画面を開いたら、すぐ打てるようにする */
  function focusOnOpen(node: HTMLInputElement) {
    node.focus();
  }
</script>

<input
  class="search"
  type="search"
  enterkeyhint="search"
  autocomplete="off"
  placeholder="Search articles"
  aria-label="Search articles"
  value={search}
  oninput={(event) => controller.input(event.currentTarget.value)}
  onkeydown={onKeydown}
  use:focusOnOpen
>
{#if controller.bell !== null}
  <button
    type="button"
    class="icon-button"
    aria-label="Bell: {controller.bell.label}"
    aria-pressed={controller.bell.on}
    title={controller.bell.on ? "Turn off bell" : "Turn on bell"}
    onclick={() => controller.toggleBell()}
  >
    <Icon name="bell" filled={controller.bell.on} />
  </button>
{/if}

<style>
  .search {
    flex: 1;
    min-width: 0;
    margin-right: 0.25rem;
    padding: 0.4rem 0.75rem;
    border-radius: 999px;
    background: var(--surface);
  }
</style>
