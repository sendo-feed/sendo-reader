<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import {
    openPdf,
    type PdfDocument,
    type PdfLink,
    type PdfPageSize,
    type PdfRendering,
  } from "../lib/pdf-document";

  /**
   * PDF の記事の PDF を、記事の画面に描く（docs/decisions/pdf.md の 5）。記事の画面（ArticleView.svelte）が、
   * PDF を出すときだけ読み込む（PDF.js と同じ遅延チャンク。pdf-document.ts）。
   *
   * - ページの枠は、開いたら全部作る（スクロールの長さと読書位置を、描く前から決めるため）。作ったら onready
   * - 描くのは、見えているページとその前後 1 ページだけ。離れたページの canvas は捨て、メモリーを返す
   * - 幅は本文の列に合わせる。拡大はブラウザーのピンチに任せる
   * - 文字の層は重ねない。リンクは、http ／ https のものだけを、ページの上に自前で重ねる（押したときの記録は、
   *   記事の画面が .pdf-pages の中のリンクとして拾う）
   * - 開けない、描けないときは onfail（記事の画面が、抜いた文字の全文に落とす。決定の 1）
   *
   * 持っている PDF は、記事の画面が渡したもの。この部品を外すと、PDF.js が持つものとワーカーを捨てる
   */
  let {
    data,
    onready,
    onfail,
  }: {
    data: Uint8Array;
    onready: () => void;
    onfail: () => void;
  } = $props();

  /** iPhone の Safari の、canvas 1 枚の画素の数の上限 */
  const MAX_CANVAS_AREA = 16_777_216;

  let pages = $state.raw<readonly PdfPageSize[]>([]);
  /** 見えているページ（0 から） */
  let visible = $state.raw<ReadonlySet<number>>(new Set());
  /** ページごとのリンク（読んだページだけ） */
  let links = $state.raw<ReadonlyMap<number, PdfLink[]>>(new Map());
  /** ページの枠の幅（CSS の px） */
  let width = $state(0);
  let root = $state<HTMLElement>();

  let document: PdfDocument | null = null;
  const controller = new AbortController();
  let failed = false;

  function fail() {
    if (failed || controller.signal.aborted) return;
    failed = true;
    onfail();
  }

  onMount(() => {
    openPdf(data, controller.signal).then(
      async (opened) => {
        if (controller.signal.aborted) {
          opened.destroy();
          return;
        }
        document = opened;
        pages = opened.pages;
        await tick();
        if (!controller.signal.aborted) onready();
      },
      () => fail(),
    );
  });

  onDestroy(() => {
    controller.abort();
    document?.destroy();
    document = null;
  });

  /** 描くページ：見えているページと、その前後 1 ページ */
  const near = $derived.by(() => {
    const shown = new Set<number>();
    for (const index of visible) {
      for (const page of [index - 1, index, index + 1]) {
        if (page >= 0 && page < pages.length) shown.add(page);
      }
    }
    return shown;
  });

  // 描くページのリンクを読む（一度読んだら覚えておく。小さいので捨てない）
  $effect(() => {
    for (const index of near) {
      if (links.has(index) || document === null) continue;
      const current = document;
      links = new Map([...links, [index, []]]);
      current.links(index).then(
        (found) => {
          if (document === current) links = new Map([...links, [index, found]]);
        },
        () => {
          // リンクを読めなくても、ページは描く
        },
      );
    }
  });

  /** ページが見えているかを見張る */
  function observe(frame: HTMLElement, index: number) {
    observer.observe(frame);
    frame.dataset.page = String(index);
    return { destroy: () => observer.unobserve(frame) };
  }

  const observer = new IntersectionObserver((entries) => {
    const next = new Set(visible);
    for (const entry of entries) {
      const index = Number((entry.target as HTMLElement).dataset.page);
      if (entry.isIntersecting) next.add(index);
      else next.delete(index);
    }
    visible = next;
  });
  onDestroy(() => observer.disconnect());

  /** canvas の幅（画素）。画面の画素の細かさに合わせ、上限を超える大きさにはしない */
  function canvasWidth(size: PdfPageSize): number {
    const wanted = Math.max(1, Math.round(width * (window.devicePixelRatio || 1)));
    const area = wanted * ((wanted * size.height) / size.width);
    return area > MAX_CANVAS_AREA
      ? Math.floor(Math.sqrt((MAX_CANVAS_AREA * size.width) / size.height))
      : wanted;
  }

  /** ページを canvas に描く。幅が変わったら描き直し、外したら描くのをやめて canvas を空にする */
  function draw(canvas: HTMLCanvasElement, target: { index: number; width: number }) {
    let rendering: PdfRendering | null = null;
    const start = (index: number, pixels: number) => {
      rendering?.cancel();
      if (document === null) return;
      const current = document.render(index, canvas, pixels);
      rendering = current;
      current.done.then(
        () => {
          if (rendering === current) canvas.classList.add("drawn");
        },
        (error: unknown) => {
          // 描くのをやめた（離れた、幅が変わった）のは失敗ではない
          if (
            rendering !== current ||
            (error as { name?: unknown })?.name === "RenderingCancelledException"
          )
            return;
          fail();
        },
      );
    };
    start(target.index, target.width);
    return {
      update(next: { index: number; width: number }) {
        if (next.width !== target.width || next.index !== target.index) {
          target = next;
          start(next.index, next.width);
        }
      },
      destroy() {
        rendering?.cancel();
        rendering = null;
        // canvas のメモリーを返す（iPhone の Safari は、canvas に使えるメモリーの合計に上限がある）
        canvas.width = 0;
        canvas.height = 0;
      },
    };
  }

  /**
   * 読書位置（docs/decisions/pdf.md の 8）。referenceTop（画面の上で、見ている位置とする線の y）にかかる
   * ページと、そのページの中の割合。線が最初のページより上（見出しのあたり）なら null
   */
  export function position(referenceTop: number): { page: number; offset: number } | null {
    const frames = frameElements();
    const first = frames[0];
    if (first === undefined || first.getBoundingClientRect().top > referenceTop) return null;
    for (const [page, frame] of frames.entries()) {
      const rect = frame.getBoundingClientRect();
      if (rect.bottom <= referenceTop || rect.height <= 0) continue;
      return { page, offset: Math.min(1, Math.max(0, (referenceTop - rect.top) / rect.height)) };
    }
    return null;
  }

  /** 読書位置を referenceTop に合わせるには、どれだけ動かすか（px）。そのページがなければ null */
  export function distanceTo(
    target: { page: number; offset: number },
    referenceTop: number,
  ): number | null {
    const frame = frameElements()[target.page];
    if (frame === undefined) return null;
    const rect = frame.getBoundingClientRect();
    return rect.top + target.offset * rect.height - referenceTop;
  }

  function frameElements(): HTMLElement[] {
    return [...(root?.querySelectorAll<HTMLElement>(":scope > .pdf-page") ?? [])];
  }
</script>

<div class="pdf-pages" bind:this={root} bind:clientWidth={width}>
  {#each pages as size, index (index)}
    <div class="pdf-page" style:aspect-ratio={`${size.width} / ${size.height}`} use:observe={index}>
      {#if near.has(index) && width > 0}
        <canvas use:draw={{ index, width: canvasWidth(size) }}></canvas>
        {#each links.get(index) ?? [] as link, linkIndex (linkIndex)}
          <a
            class="pdf-link"
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            title={link.href}
            style:left={`${link.left * 100}%`}
            style:top={`${link.top * 100}%`}
            style:width={`${link.width * 100}%`}
            style:height={`${link.height * 100}%`}
            ><span class="visually-hidden">{link.href}</span></a
          >
        {/each}
      {/if}
    </div>
  {/each}
</div>

<style>
  .pdf-pages {
    display: grid;
    gap: 0.75rem;
    margin-bottom: 1.25em;
  }

  .pdf-page {
    position: relative;
    width: 100%;
    overflow: hidden;
    background: var(--surface);
    box-shadow: 0 0 0 1px var(--border);
  }

  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }

  .pdf-link {
    position: absolute;
  }

  .pdf-link:focus-visible {
    outline: 2px solid var(--accent);
  }
</style>
