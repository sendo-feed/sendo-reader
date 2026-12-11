<script lang="ts">
  import { endPull } from "../lib/list/list-end-pull";
  import { type EndSpaceOptions, endSpace } from "../lib/list/list-end-space";
  import Icon from "./Icon.svelte";

  /**
   * 一覧の終わり（ArticleList.svelte）。最後の行も見出しを通過できるだけの余白（lib/list/list-end-space.ts）と、
   * 読み切ったことの表示、次へ進むボタンを出す。読み切ったあと末尾で指を上に動かすと、新しい記事を
   * 読み込む（lib/list/list-end-pull.ts）
   */
  let {
    completed,
    showNew,
    space,
    opened,
    next,
    loadNew,
  }: {
    /** 表示中の記事を読み切った */
    completed: boolean;
    /** 読み切って、新しい記事を読み込める */
    showNew: boolean;
    /** 一覧の終わりの余白 */
    space: EndSpaceOptions;
    /** 一覧を替えるたびに替わる値 */
    opened: number;
    /** 一覧の終わりに出す、次へ進むボタン（出さないなら null） */
    next: { label: string; go: () => void } | null;
    loadNew: () => void;
  } = $props();
</script>

<div
  class="end"
  class:completed
  style:padding-top={space.extra > 0 ? `calc(1.5rem + ${space.extra}px)` : undefined}
  use:endSpace={space}
>
  <div
    class="end-content"
    use:endPull={{ opened, showNew: () => showNew, extra: () => space.extra, loadNew }}
  >
    {#if completed}
      <Icon name="checkAll" />
      <p role="status">{showNew ? "表示中の記事を読み終えました。" : "すべて読み終えました。"}</p>
    {:else}
      <p>End of list</p>
    {/if}
    {#if showNew}
      <button type="button" class="primary" onclick={loadNew}>Load new articles</button>
    {:else if next !== null}
      <button type="button" class="primary" onclick={next.go}>{next.label}</button>
    {/if}
  </div>
</div>

<style>
  .end {
    display: grid;
    flex: none;
    align-content: start;
    justify-items: center;
    padding: 1.5rem 1rem calc(2rem + env(safe-area-inset-bottom, 0px));
    color: var(--faint);
    font-size: 0.8125rem;
    text-align: center;
  }

  .end-content {
    display: grid;
    justify-items: center;
    gap: 0.75rem;
    min-width: 0;
    transform: translateY(var(--end-pull, 0px));
    transition: transform 280ms ease-out;
  }

  .end-content:global([data-end-dragging]) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .end-content {
      transform: none;
      transition: none;
    }
  }

  .end p {
    margin: 0;
  }

  .end.completed {
    color: var(--accent);
  }

  .end button {
    max-width: 100%;
    padding: 0.6rem 1rem;
    font-size: 0.9375rem;
    overflow-wrap: anywhere;
  }
</style>
