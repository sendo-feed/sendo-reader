<script lang="ts">
  import { router } from "../../lib/router.svelte";
  import Icon from "../Icon.svelte";

  /**
   * 記事の画面（../ArticleView.svelte）のツールバー。広い画面では上、狭い画面では親指の届く下に置く。
   * 書き込みに失敗したときの知らせと、少しの間出す知らせ（共有したとき、スワイプで保存したとき）もここに出す
   */
  let {
    starred,
    standalone,
    canShare,
    canOpenActions,
    actionsOpen,
    saveError,
    notice,
    height = $bindable(0),
    onstep,
    ontogglestar,
    onshare,
    onactions,
  }: {
    /** 記事を保存している */
    starred: boolean;
    /** 一覧を持たない記事の画面。前後の記事への移動を出さない */
    standalone: boolean;
    /** 共有できる（リンクにできる URL がある） */
    canShare: boolean;
    /** More actions を出す（リンクや全文がなくても、翻訳の切り替えやサイドバーを開く操作があれば出す） */
    canOpenActions: boolean;
    /** 補助操作の窓を開いている */
    actionsOpen: boolean;
    saveError: string | null;
    notice: string | null;
    /** ツールバーの高さ（px。X の投稿の表示範囲から除く） */
    height?: number;
    onstep: (delta: 1 | -1) => void;
    ontogglestar: () => void;
    onshare: () => void;
    onactions: () => void;
  } = $props();
</script>

<div class="toolbar" bind:offsetHeight={height}>
  <button
    type="button"
    class="icon-button back"
    aria-label="Back"
    title="Back (Esc)"
    onclick={() => router.openArticle(null)}
  >
    <Icon name="arrowLeft" />
  </button>
  <button
    type="button"
    class="icon-button close"
    aria-label="Close"
    title="Close (Esc)"
    onclick={() => router.openArticle(null)}
  >
    <Icon name="close" />
  </button>
  {#if !standalone}
    <button
      type="button"
      class="icon-button"
      aria-label="Previous"
      title="Previous (k)"
      onclick={() => onstep(-1)}
    >
      <Icon name="arrowUp" />
    </button>
    <button
      type="button"
      class="icon-button"
      aria-label="Next"
      title="Next (j)"
      onclick={() => onstep(1)}
    >
      <Icon name="arrowDown" />
    </button>
  {/if}
  <span class="spacer"
    >{#if saveError !== null}
      <span class="error" role="alert">{saveError}</span>
    {:else if notice !== null}
      <span class="notice" role="status">{notice}</span>
    {/if}</span
  >
  <button
    type="button"
    class="icon-button save"
    aria-pressed={starred}
    aria-label={starred ? "Unsave" : "Save"}
    title={starred ? "Unsave (s)" : "Save (s)"}
    onclick={ontogglestar}
  >
    <Icon name="bookmark" filled={starred} />
  </button>
  {#if canShare}
    <button type="button" class="icon-button" aria-label="Share" title="Share" onclick={onshare}>
      <Icon name="share" />
    </button>
  {/if}
  {#if canOpenActions}
    <button
      type="button"
      class="icon-button"
      aria-label="More actions"
      title="More actions"
      aria-haspopup="dialog"
      aria-expanded={actionsOpen}
      onclick={onactions}
    >
      <Icon name="more" />
    </button>
  {/if}
</div>

<style>
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 0.125rem;
    min-height: 3.25rem;
    padding: 0.5rem;
    border-bottom: 1px solid var(--border);
    background: var(--background);
  }

  /* 記事の欄が狭いとき（3 カラムで文字を大きくした、など）は、ボタンが縮んで収まる */
  .toolbar > :global(.icon-button) {
    flex: 0 1 auto;
    min-width: 0;
  }

  .spacer {
    flex: 1;
    min-width: 0;
    padding: 0 0.5rem;
    text-align: end;
  }

  .save[aria-pressed="true"] {
    color: var(--accent);
  }

  .notice {
    color: var(--muted);
    font-size: 0.875rem;
  }

  .error {
    color: var(--danger);
    font-size: 0.875rem;
  }

  .back {
    display: none;
  }

  @media (max-width: 56rem) {
    .back {
      display: inline-grid;
    }

    /* 狭い画面では、操作を親指の届く下に置く */
    .toolbar {
      order: 2;
      top: auto;
      bottom: 0;
      justify-content: space-between;
      margin-top: auto;
      padding: 0.375rem 0.75rem calc(0.375rem + env(safe-area-inset-bottom, 0px));
      border-top: 1px solid var(--border);
      border-bottom: 0;
    }

    .spacer:empty {
      display: none;
    }

    /* ボタンは幅を分け合う。文字を大きくしても、狭い画面からはみ出さない */
    .toolbar {
      gap: 0;
    }

    .toolbar > :global(.icon-button) {
      flex: 1 1 0;
      width: auto;
      min-width: 0;
      max-width: 3.5rem;
    }

    .close {
      display: none;
    }

    /* 知らせは、下のバーの上に浮かせる */
    .spacer {
      position: absolute;
      right: 0;
      bottom: 100%;
      left: 0;
      padding: 0.375rem 1rem;
      background: var(--background);
      text-align: center;
    }
  }
</style>
