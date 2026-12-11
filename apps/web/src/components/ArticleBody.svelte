<script lang="ts">
  import type { ContentNode } from "@sendo-reader/core";
  import {
    type EmbedLink,
    elementsWithEmbeds,
    isEmbedLink,
    needsEmbedSplit,
    splitAtEmbeds,
  } from "../lib/embeds/embed-split";
  import EmbedFrame, { SPEAKERDECK, YOUTUBE } from "./EmbedFrame.svelte";
  import RemoteImage from "./RemoteImage.svelte";
  import XPost from "./XPost.svelte";

  /**
   * 記事の本文を出す（sendo の docs/decisions/content.md の 6）。本文を出すところは、この部品だけ。
   *
   * 本文は信頼できない HTML なので、HTML の文字列は受け取らない。受け取るのは、core が通すと
   * 決めたタグと属性だけにした木（packages/core の content/parse.ts）で、ここで要素を 1 つずつ
   * 組み立てる（{@html} や innerHTML は使わない）。文字は、文字として出す。
   *
   * - リンクは、新しいタブで開く（同じタブで開くと、読んでいた場所を失う）。target と rel は
   *   ここで付ける
   * - 画像は RemoteImage で出す（見えた分だけ取る。読めなければ出さない）
   * - X の投稿の印のある引用は、XPost で出す（docs/decisions/embeds.md）
   * - YouTube の動画と Speaker Deck のスライドの印のあるリンクは、EmbedFrame で出す（embeds.md の 8、
   *   13）。段落など、文だけを持てる要素の中にあれば、そこで要素を分けて、リンクの前の文、動画か
   *   スライド、あとの文の順に出す（lib/embeds/embed-split.ts。core の木は変えない）。分けたものは 1 つの div に
   *   入れ、閲覧の記録の 1 つのかたまりにする（activity.md の 3）
   * - 見た目は、ここの CSS だけで決まる（本文は class も style も持たない）。表とコードは、
   *   横にあふれたら、その中で動かす
   */
  let { nodes }: { nodes: readonly ContentNode[] } = $props();

  /** 埋め込みの印のリンクを中に持つ要素（分けて出すかを、要素ごとに木をたどり直さずに決める） */
  const withEmbeds = $derived(elementsWithEmbeds(nodes));
</script>

{#snippet embed(link: EmbedLink)}
  <!-- 本文が替わったら（フィードの本文から全文へ、など）、同じ位置のものでも作り直す（プレイヤーも外れる） -->
  {#key link}
    {#if link.youtube !== undefined}
      <EmbedFrame {link} id={link.youtube} service={YOUTUBE} />
    {:else if link.speakerdeck !== undefined}
      <EmbedFrame {link} id={link.speakerdeck} service={SPEAKERDECK} />
    {/if}
  {/key}
{/snippet}

{#snippet render(children: readonly ContentNode[])}
  {#each children as node, index (index)}
    {#if typeof node === "string"}
      {node}
    {:else if node.tag === "br"}
      <br>
    {:else if node.tag === "hr"}
      <hr>
    {:else if node.tag === "img"}
      <RemoteImage
        src={node.src ?? null}
        alt={node.alt ?? ""}
        width={node.width}
        height={node.height}
        inline
      />
    {:else if isEmbedLink(node)}
      {@render embed(node)}
    {:else if needsEmbedSplit(node, withEmbeds)}
      <div class="embed-split">
        {#each splitAtEmbeds(node) as piece, pieceIndex (pieceIndex)}
          {#if piece.kind === "embed"}
            {@render embed(piece.node)}
          {:else}
            {@render render([piece.node])}
          {/if}
        {/each}
      </div>
    {:else if node.tag === "a"}
      <a href={node.href} target="_blank" rel="noopener noreferrer nofollow"
        >{@render render(node.children)}</a
      >
    {:else if node.tag === "blockquote" && node.xPost !== undefined}
      <!-- 本文が替わったら（フィードの本文から全文へ、など）、同じ位置の投稿でも作り直す -->
      {#key node}
        <XPost id={node.xPost}>{@render render(node.children)}</XPost>
      {/key}
    {:else if node.tag === "table"}
      <div class="table-scroll">
        <table>
          {@render render(node.children)}
        </table>
      </div>
    {:else if node.tag === "td"}
      <td colspan={node.colspan} rowspan={node.rowspan}>{@render render(node.children)}</td>
    {:else if node.tag === "th"}
      <th colspan={node.colspan} rowspan={node.rowspan}>{@render render(node.children)}</th>
    {:else if node.tag === "ol"}
      <ol start={node.start}>
        {@render render(node.children)}
      </ol>
    {:else}
      <svelte:element this={node.tag}>{@render render(node.children)}</svelte:element>
    {/if}
  {/each}
{/snippet}

<!--
  根と div は入れ物にし、その子をかたまりにする（どこまで読んだかを、かたまりごとに数えるため。
  docs/decisions/activity.md の 3）。入れ物の中の文字は span で包み、ほかのかたまりと同じく要素にする。
  空白だけの文字は包まない（:first-child の余白を変えず、高さのないかたまりを数えないため）。入れ物の
  div には data-depth-group を付け、測る側（ArticleView.svelte の depthBlocks）はその中に降りる。
  表の横スクロールの入れ物や X の投稿の div は、本文の div ではないので付けない
-->
{#snippet group(children: readonly ContentNode[])}
  {#each children as node, index (index)}
    {#if typeof node === "string"}
      {#if node.trim() === ""}
        {node}
      {:else}
        <span>{node}</span>
      {/if}
    {:else if node.tag === "div"}
      <div data-depth-group>{@render group(node.children)}</div>
    {:else}
      {@render render([node])}
    {/if}
  {/each}
{/snippet}

<div class="body">
  {@render group(nodes)}
</div>

<style>
  .body {
    font-size: 1.0625rem;
    line-height: 1.9;
    overflow-wrap: anywhere;
  }

  .body :global(:is(p, ul, ol, dl, blockquote, pre, figure, hr, .table-scroll)) {
    margin: 0 0 1.25em;
  }

  .body :global(:is(h1, h2, h3, h4, h5, h6)) {
    margin: 1.75em 0 0.5em;
    font-size: 1.0625rem;
    line-height: 1.5;
  }

  .body :global(:is(h1, h2)) {
    font-size: 1.375rem;
  }

  .body :global(h3) {
    font-size: 1.1875rem;
  }

  .body > :global(:first-child) {
    margin-top: 0;
  }

  .body :global(a) {
    color: var(--accent);
    text-underline-offset: 0.15em;
  }

  .body :global(:is(ul, ol)) {
    padding-inline-start: 1.5em;
  }

  .body :global(li > :is(p, ul, ol):last-child) {
    margin-bottom: 0;
  }

  .body :global(dt) {
    font-weight: 600;
  }

  .body :global(dd) {
    margin-inline-start: 1.5em;
  }

  .body :global(blockquote) {
    padding-inline-start: 1em;
    border-inline-start: 3px solid var(--border-strong);
    color: var(--muted);
  }

  .body :global(blockquote > :last-child) {
    margin-bottom: 0;
  }

  .body :global(hr) {
    border: 0;
    border-top: 1px solid var(--border);
  }

  .body :global(:is(code, kbd, pre)) {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.875em;
  }

  .body :global(code) {
    padding: 0.1em 0.3em;
    border-radius: 0.25rem;
    background: var(--surface);
  }

  /* 長い行は折り返さず、コードの中で横に動かす */
  .body :global(pre) {
    padding: 0.875em 1em;
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
    background: var(--surface);
    line-height: 1.6;
    overflow-wrap: normal;
    white-space: pre;
  }

  .body :global(pre code) {
    padding: 0;
    background: none;
    font-size: inherit;
  }

  /* 幅の広い表は、表の中で横に動かす */
  .table-scroll {
    overflow-x: auto;
  }

  .body :global(table) {
    border-collapse: collapse;
    font-size: 0.9375em;
    line-height: 1.6;
    overflow-wrap: normal;
  }

  .body :global(:is(th, td)) {
    padding: 0.375em 0.625em;
    border: 1px solid var(--border);
    text-align: start;
    vertical-align: top;
  }

  .body :global(th) {
    background: var(--surface);
  }

  .body :global(caption) {
    padding-bottom: 0.375em;
    color: var(--muted);
    font-size: 0.875em;
  }

  .body :global(figure) {
    margin-inline: 0;
  }

  .body :global(figcaption) {
    color: var(--muted);
    font-size: 0.875em;
    line-height: 1.6;
  }
</style>
