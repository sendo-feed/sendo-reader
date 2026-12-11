<script lang="ts">
  import type { Article } from "@sendo-reader/core";
  import type { TranslationChip } from "../lib/article/translation";
  import { type RowField, rowSwipe } from "../lib/list/list-row-swipe";
  import ArticleListItem from "./ArticleListItem.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 一覧（ArticleList.svelte）の 1 行。記事の見出しと、行の操作（既読、保存）、指で横にスワイプする動き
   * （lib/list/list-row-swipe.ts）を出す。行の上の端の印（.pass-mark）は、通り過ぎた行を既読にするために
   * 一覧が見る（lib/list/list-pass.svelte.ts）。一覧は .row[data-article] で行を探すので、形を変えたら直す
   */
  let {
    article,
    title,
    translationLabel,
    feedTitle,
    feedIconUrl,
    time,
    href,
    selected,
    current,
    watch,
    onopen,
    toggle,
  }: {
    article: Article;
    title: string;
    translationLabel: TranslationChip[] | null;
    feedTitle: string;
    feedIconUrl: string | null;
    time: string;
    href: string;
    /** 開いているか、キーボードで選んでいる */
    selected: boolean;
    /** 開いている */
    current: boolean;
    /** 行の上の端の印を見る（ListPass の watch） */
    watch: (node: HTMLElement) => { destroy: () => void };
    onopen: (event: MouseEvent) => void;
    toggle: (article: Article, field: RowField) => void;
  } = $props();
</script>

<div
  class="row"
  class:unread={article.readAt === null}
  class:current={selected}
  data-article={article.id}
  use:rowSwipe={{ article, toggle }}
>
  <span class="pass-mark" aria-hidden="true" use:watch></span>
  <ArticleListItem
    {title}
    {translationLabel}
    {feedTitle}
    {time}
    unread={article.readAt === null}
    saved={article.starredAt !== null}
    {feedIconUrl}
    thumbnailUrl={article.thumbnailUrl}
    {href}
    {current}
    {onopen}
  />
  <span class="actions">
    <button
      type="button"
      class="icon-button"
      aria-label={article.readAt === null ? "Mark as read" : "Mark as unread"}
      title={article.readAt === null ? "Mark as read" : "Mark as unread"}
      onclick={() => toggle(article, "readAt")}
    >
      <Icon name={article.readAt === null ? "check" : "circle"} />
    </button>
    <button
      type="button"
      class="icon-button save"
      aria-pressed={article.starredAt !== null}
      aria-label={article.starredAt === null ? "Save" : "Unsave"}
      title={article.starredAt === null ? "Save" : "Unsave"}
      onclick={() => toggle(article, "starredAt")}
    >
      <Icon name="bookmark" filled={article.starredAt !== null} />
    </button>
  </span>
</div>

<style>
  .row {
    position: relative;
    overflow: hidden;
    border-bottom: 1px solid var(--border);
    touch-action: pan-y;
  }

  /* 行の上の端が見出しを通り過ぎたかを見る印（IntersectionObserver で見る。見た目はない） */
  .pass-mark {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    pointer-events: none;
    visibility: hidden;
  }

  /*
   * 行に色を付けるのは、マウスで指しているとき ／ 押しているときだけ。指で触る画面では付けない
   * （一覧を動かそうと触っただけで :active になり、触っている行が選んだように見えるため。
   * 押して開いた行は、開いた記事の画面に替わるので、押した手ごたえの色は要らない）
   */
  @media (hover: hover) {
    .row:hover,
    .row:active {
      background: var(--hover);
    }
  }

  .row.current {
    background: var(--selected);
  }

  /* 行の操作（既読、保存）。マウスでは、行に乗せたときと、キーボードで入ったときだけ出す */
  .actions {
    position: absolute;
    top: 0.125rem;
    right: 0.375rem;
    display: flex;
    border-radius: var(--radius-small);
    background: var(--raised);
    box-shadow: 0 1px 4px rgb(0 0 0 / 18%);
  }

  .actions .icon-button {
    width: 1.875rem;
    height: 1.875rem;
  }

  .save[aria-pressed="true"] {
    color: var(--accent);
  }

  @media (hover: hover) {
    .actions {
      opacity: 0;
      pointer-events: none;
    }

    .row:hover .actions,
    .actions:focus-within {
      opacity: 1;
      pointer-events: auto;
    }
  }

  /* 指で使う画面では、操作は記事の画面とスワイプに任せる */
  @media (hover: none) {
    .actions {
      display: none;
    }
  }

  /* 指で横にはじいている間。行を指に合わせて動かし、下に何をするかを出す */
  .row:global([data-swiping]) {
    background: var(--hover);
  }

  .row:global([data-swiping][data-armed][data-swipe="read"]) {
    background: var(--accent);
    color: var(--on-accent);
  }

  .row:global([data-swiping][data-armed][data-swipe="star"]) {
    background: var(--accent);
    color: var(--on-accent);
  }

  .row:global([data-swiping])::after {
    content: attr(data-swipe-label);
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    font-size: 0.8125rem;
    font-weight: 600;
  }

  .row:global([data-swiping][data-swipe-side="start"])::after {
    left: 1rem;
  }

  .row:global([data-swiping][data-swipe-side="end"])::after {
    right: 1rem;
  }

  .row:global([data-swiping]) > :global(.item) {
    position: relative;
    z-index: 1;
    background: var(--background);
    transform: translateX(var(--swipe, 0));
  }

  .row:global([data-swiping]) .actions {
    display: none;
  }

  /* 指を離したあと、元の位置へなめらかに戻す */
  .row:global([data-settling]) > :global(.item) {
    transition: transform 0.2s ease-out;
  }

  @media (prefers-reduced-motion: reduce) {
    .row:global([data-settling]) > :global(.item) {
      transition: none;
    }
  }
</style>
