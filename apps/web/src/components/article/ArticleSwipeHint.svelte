<script lang="ts">
  import { articleSwipeArmed, articleSwipeProgress } from "../../lib/gestures";
  import Icon from "../Icon.svelte";

  /**
   * 記事を開いたまま行う操作（保存の切り替え、元のサイトを開く）を、スワイプで空いたところに出す印
   * （../ArticleView.svelte。動きは ../../lib/article/article-swipe.svelte.ts）。ずらした量は、記事の画面の --drag
   */
  let {
    hint,
    dragX,
    starred,
  }: {
    hint: "star" | "open";
    /** 記事をずらした量（px） */
    dragX: number;
    /** 記事を保存している（離すと外す） */
    starred: boolean;
  } = $props();
</script>

<div
  class="swipe-hint"
  class:armed={articleSwipeArmed(dragX)}
  class:end={dragX < 0}
  style:opacity={articleSwipeProgress(dragX)}
  aria-hidden="true"
>
  <span>
    {#if hint === "open"}
      <Icon name="external" />
      Open original
    {:else}
      <Icon name="bookmark" filled={!starred} />
      {starred ? "Unsave" : "Save"}
    {/if}
  </span>
</div>

<style>
  /*
   * 動かない場所（欄の縦の真ん中あたり）に置き、記事が動いて空いたところの真ん中に出す
   */
  .swipe-hint {
    position: sticky;
    top: 0;
    flex: none;
    height: 0;
  }

  .swipe-hint > span {
    position: absolute;
    top: 35vh;
    left: calc(var(--drag) / 2);
    display: grid;
    justify-items: center;
    gap: 0.25rem;
    color: var(--muted);
    font-size: 0.8125rem;
    font-weight: 600;
    white-space: nowrap;
    transform: translateX(-50%);
  }

  .swipe-hint.end > span {
    left: auto;
    right: calc(var(--drag) / -2);
    transform: translateX(50%);
  }

  .swipe-hint.armed > span {
    color: var(--accent);
  }
</style>
