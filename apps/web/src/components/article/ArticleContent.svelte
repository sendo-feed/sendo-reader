<script lang="ts">
  import type { ArticleContentController } from "../../lib/article/article-content.svelte";
  import type { ArticleTranslation } from "../../lib/article/article-translation.svelte";
  import ArticleBody from "../ArticleBody.svelte";
  import type PdfView from "../PdfView.svelte";

  /**
   * 記事の画面（../ArticleView.svelte）の本文：訳した本文、原文の本文と全文、PDF、要約と、取っている間の
   * 知らせ。見出しと同じ入れ物（.content）の直下に出す（どこまで読んだかは、入れ物の直下の本文のかたまり、
   * 要約の段落、PDF のページで測る。../../lib/article/article-viewing.svelte.ts）
   */
  let {
    translation,
    original,
    link,
    hasContent,
    paragraphs,
    translatedParagraphs,
    pdfView = $bindable(),
  }: {
    translation: ArticleTranslation;
    original: ArticleContentController<typeof PdfView>;
    /** 元の記事の URL（http ／ https のものだけ） */
    link: string | null;
    /** 記事に本文がある（sendo が本文を持っている） */
    hasContent: boolean;
    /** 要約の段落 */
    paragraphs: string[];
    /** 訳した本文を待つ間に出す、訳した要約の段落（なければ原文の要約） */
    translatedParagraphs: string[];
    /** 出している PDF（読書位置を測る・戻す） */
    pdfView?: ReturnType<typeof PdfView> | undefined;
  } = $props();

  /**
   * 要約を出すか。本文が出せる間は出さない。本文のある記事で、手元を確かめている間（すぐ終わる）も
   * 出さない（要約が一瞬出て、本文に替わらないように）
   */
  const showSummary = $derived(
    original.state !== "ready" && !(original.state === "checking" && hasContent),
  );
</script>

{#if translation.body}
  <!-- 訳した本文。取っている間と手元にないときは、訳した要約を出す（docs/decisions/translation.md の 3） -->
  {#if translation.content.content !== null}
    <ArticleBody nodes={translation.content.content.nodes} />
  {:else if translation.content.state !== "checking"}
    {#each translatedParagraphs as text, index (index)}
      <p class="summary">{text}</p>
    {/each}
    {#if translation.content.state === "unavailable"}
      <p class="content-note" role="status">訳した本文は、sendo につながったら読めます。</p>
    {/if}
  {/if}
{:else}
  {#if original.pageLoading}
    <p class="content-note" role="status">全文を取得しています…</p>
  {:else if original.pageNote !== null}
    <p class="content-note" role="status">{original.pageNote}</p>
  {:else if original.pdfShown && !original.pdf.ready}
    <p class="content-note" role="status">PDF を読み込んでいます…</p>
  {/if}
  {#if original.pdf.linkNote && link !== null}
    <p class="content-note" role="status">
      PDF を表示できませんでした。<a
        class="original-link"
        href={link}
        target="_blank"
        rel="noopener noreferrer"
        >元の記事</a
      >で読めます。
    </p>
  {/if}
  {#if original.pdfShown}
    {#if original.pdf.view !== null && original.pdf.bytes !== null}
      <original.pdf.view
        bind:this={pdfView}
        data={original.pdf.bytes}
        onready={() => (original.pdf.ready = true)}
        onfail={() => original.pdf.viewFailed()}
      />
    {/if}
  {:else if original.content !== null}
    <ArticleBody nodes={original.content.nodes} />
  {:else if showSummary}
    {#each paragraphs as text, index (index)}
      <p class="summary">{text}</p>
    {/each}
    {#if original.state === "unavailable" && !original.pageLoading && original.pageNote === null}
      <p class="content-note" role="status">
        この記事には本文があります。sendo につながったら読めます。
      </p>
    {/if}
  {/if}
{/if}

<style>
  .summary {
    margin: 0 0 1.25em;
    font-size: 1.0625rem;
    line-height: 1.9;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .content-note {
    margin: 0 0 1.25em;
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
