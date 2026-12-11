<script lang="ts">
  import { untrack } from "svelte";
  import type { ArticleContentController } from "../../lib/article/article-content.svelte";
  import type { ArticleExport, ExportFormat } from "../../lib/article/article-export.svelte";
  import type { ArticleTranslation } from "../../lib/article/article-translation.svelte";
  import Dialog from "../Dialog.svelte";

  /**
   * 記事の画面の補助操作の窓（More actions。本文が読みづらいときなどに使う）。訳文と原文の切り替え、
   * 訳し直し、PDF と抜いた文字の切り替え、フィード本文と全文の切り替え、書き出し、サイドバーを開く。
   * 状態と処理は、記事の画面が持つコントローラー（../../lib/）にあり、ここは出すことと、押されたことを
   * 渡すことだけをする
   */
  let {
    open = $bindable(false),
    translation,
    original,
    exporter,
    link,
    canDownload,
    online,
    sidebar,
    ontoggletranslation,
    onretranslate,
    ontogglepdf,
    onshowcontent,
    ondownload,
    onmenu,
  }: {
    open?: boolean;
    translation: ArticleTranslation;
    original: ArticleContentController<unknown>;
    exporter: ArticleExport;
    /** 元の記事へのリンクにできる URL（全文は元のページから抜くので、なければ Show full text を出さない） */
    link: string | null;
    /** 書き出せる（出している方の本文が手元にある） */
    canDownload: boolean;
    online: boolean;
    /** サイドバーを開く操作を出す */
    sidebar: boolean;
    ontoggletranslation: () => void;
    /** Retranslate (High quality) を押した（確かめの窓を開く） */
    onretranslate: () => void;
    ontogglepdf: () => void;
    onshowcontent: (source: "feed" | "page") => void;
    ondownload: (format: ExportFormat) => void;
    onmenu: () => void;
  } = $props();

  // 窓を閉じたら、次に開いたときは最初の操作から出す
  $effect(() => {
    if (!open) exporter.choosing = false;
  });

  // 形式を選んでいる途中で書き出せなくなったら（頼んだ訳文が届いて、訳した本文を待っている、など）、
  // 最初の操作に戻す。書き出している最中は、押したときの本文で書き出し終えるまで待つ
  $effect(() => {
    if (!canDownload && exporter.exporting === null) untrack(() => (exporter.choosing = false));
  });

  /** 形式を選ぶ段に替わったら、最初の形式にフォーカスを移す（押したボタンは消える） */
  function focusFirst(node: HTMLElement) {
    node.focus();
  }

  const choosing = $derived(exporter.choosing);
</script>

<Dialog bind:open title="Article actions">
  <div class="content-actions">
    {#if translation.opened !== null && !choosing}
      <!-- 何語で読むかの切り替え。原文の中のどの本文を出すか（全文、フィード本文）とは別 -->
      <button type="button" onclick={ontoggletranslation}>
        {translation.showOriginal ? "Show translation" : "Show original text"}
      </button>
    {/if}
    {#if translation.canRetranslate && !choosing}
      <!-- まれで費用のかかる操作なので、More actions に置き、確かめてから頼む（docs/decisions/translation.md の 5） -->
      <button
        type="button"
        disabled={translation.translating || !online}
        title={online ? undefined : "オフラインのときは訳し直してもらえません"}
        onclick={onretranslate}
      >
        Retranslate (High quality)
      </button>
    {/if}
    {#if !translation.body &&
      !choosing &&
      original.content?.pdf === true &&
      original.content.nodes.length > 0 &&
      original.pdf.failed === null}
      <!-- PDF と、sendo が PDF から抜いた文字の切り替え（文字を選んでコピーするとき。docs/decisions/pdf.md の 1） -->
      <button type="button" onclick={ontogglepdf}>
        {original.pdf.text ? "Show PDF" : "Show text"}
      </button>
    {/if}
    {#if choosing}
      <!-- Download を押したあと、書き出す形式を選ぶ（やり方の違いは、押したあとに選ぶ。ui.md の 8） -->
      <button
        type="button"
        disabled={exporter.exporting !== null}
        onclick={() => ondownload("html")}
        use:focusFirst
      >
        {exporter.exporting === "html" ? "Downloading…" : "HTML"}
      </button>
      <button
        type="button"
        disabled={exporter.exporting !== null}
        onclick={() => ondownload("markdown")}
      >
        {exporter.exporting === "markdown" ? "Downloading…" : "Markdown"}
      </button>
      <button
        type="button"
        class="link"
        disabled={exporter.exporting !== null}
        onclick={() => exporter.back()}
      >
        Back
      </button>
    {:else if translation.body}
      <!-- 訳文を出している間は、原文の中のどの本文を出すかを選ばせない（docs/decisions/translation.md の 3） -->
    {:else if original.content?.source === "page" || original.pageLoading}
      <button type="button" onclick={() => onshowcontent("feed")}>Show feed content</button>
    {:else if link !== null}
      <!-- 全文は元のページから抜くので、リンクにできる URL のない記事では出さない -->
      <button
        type="button"
        disabled={original.state === "checking" || original.state === "loading"}
        onclick={() => onshowcontent("page")}
      >
        {original.pageNote === null ? "Show full text" : "Retry full text"}
      </button>
    {/if}
    {#if canDownload && !choosing}
      <button type="button" onclick={() => (exporter.choosing = true)}>Download</button>
    {/if}
    {#if sidebar && !choosing}
      <button type="button" onclick={onmenu}>Open sidebar</button>
    {/if}
    {#if exporter.error !== null}
      <p class="error" role="alert">{exporter.error}</p>
    {/if}
  </div>
</Dialog>

<style>
  .content-actions {
    display: grid;
  }

  .content-actions button {
    padding-block: 0.6rem;
  }

  .content-actions .link {
    justify-self: center;
    padding-block: 0.25rem;
  }

  .error {
    color: var(--danger);
    font-size: 0.875rem;
  }
</style>
