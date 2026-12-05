/**
 * 記事の PDF を PDF.js で開いて描く（docs/decisions/pdf.md）。PdfView.svelte だけが使い、PDF の記事を
 * 開いたときだけ読み込む（PdfView.svelte と同じ遅延チャンクに入る。最初の画面の予算と Service Worker の
 * precache には入らない。大きさは `pnpm size` が別の予算で見る）。
 *
 * 守っていること（決定の 4、5。PDF は相手が作った信頼できないデータ）：
 * - ワーカーは、画面の側で sendo-worker のポリシー（自分のオリジンの URL だけを許す）を通して作り、
 *   PDF.js に渡す。PDF.js に URL の文字列からワーカーを作らせない。描くのは画面のスレッド
 *   （PDF.js の描画用のワーカーは使わない）
 * - XFA は使わない。scripting（PDF の中のスクリプト）は、PDF.js の表示の部品にしかなく、使わない。文字の層と
 *   注釈の層も使わない。リンクは、注釈から http ／ https の URL（toSafeHttpUrl を通るもの）だけを取り出し、
 *   PdfView.svelte が自分で重ねる
 * - 付属のデータ（CMap、標準フォント、wasm、ICC）は、同じオリジンの pdfDataBase から、PDF.js が要るときに
 *   要るファイルだけを取る。読めなかったとき（オフライン、ない、古い版のタブで index.html が返った）は、
 *   PDF.js がその文字や画像を出せないだけにして、描き続ける（stopAtErrors を付けない。決定の 1）
 */
import { toSafeHttpUrl } from "@sendo-reader/core";
import {
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  PDFWorker,
  type RenderTask,
  version,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { PDF_DATA_DIRS, pdfDataBase } from "./pdf-data";
import { trustedScriptUrl } from "./trusted";

/** ページの大きさ（PDF の単位。回転を当てたあと） */
export interface PdfPageSize {
  width: number;
  height: number;
}

/** ページの上に重ねるリンク。位置と大きさは、ページの幅と高さに対する割合（0〜1） */
export interface PdfLink {
  href: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 開いた PDF */
export interface PdfDocument {
  readonly pages: readonly PdfPageSize[];
  /** index（0 から）のページを、canvas の幅 width（画素）で描く。描き終えたら返る */
  render(index: number, canvas: HTMLCanvasElement, width: number): PdfRendering;
  /** index のページのリンク（http ／ https のものだけ） */
  links(index: number): Promise<PdfLink[]>;
  /** PDF.js が持つものとワーカーを捨てる */
  destroy(): void;
}

export interface PdfRendering {
  readonly done: Promise<void>;
  cancel(): void;
}

type DataKind = "cMapUrl" | "standardFontDataUrl" | "wasmUrl";

/**
 * 付属のデータを、画面のスレッドから同じオリジンで取る（PDF.js の BinaryDataFactory の代わり）。
 * 応答が成功でないとき、HTML（ないパスに返る index.html）のときは、読めなかったことにする
 */
class SameOriginDataFactory {
  readonly #urls: Partial<Record<DataKind, string | null>>;

  constructor(urls: Partial<Record<DataKind, string | null>>) {
    this.#urls = urls;
  }

  async fetch({ kind, filename }: { kind: DataKind; filename: string }): Promise<Uint8Array> {
    const base = this.#urls[kind];
    if (typeof base !== "string") throw new Error(`PDF.js の付属のデータの場所がない：${kind}`);
    const url = new URL(`${base}${filename}`, location.href);
    if (url.origin !== location.origin) throw new Error("ほかのオリジンの付属のデータは読まない");
    const response = await fetch(url, { credentials: "same-origin" });
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || type.startsWith("text/html")) {
      throw new Error(`PDF.js の付属のデータを読めなかった：${url.pathname}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** PDF を開き、ページの大きさを読む。開けない（壊れている、PDF でない、PDF.js が動かない）なら投げる */
export async function openPdf(data: Uint8Array, signal: AbortSignal): Promise<PdfDocument> {
  signal.throwIfAborted();
  const base = pdfDataBase(version);
  const worker = new Worker(trustedScriptUrl(workerUrl), { type: "module", name: "pdfjs" });
  const pdfWorker = new PDFWorker({ port: worker as never });
  let task: PDFDocumentLoadingTask | null = null;
  const destroy = () => {
    void task?.destroy();
    pdfWorker.destroy();
    worker.terminate();
  };
  signal.addEventListener("abort", destroy, { once: true });
  try {
    // PDF.js はバイト列を手放させる（ワーカーに移す）。画面が持つ PDF は残す
    task = getDocument({
      data: data.slice(),
      worker: pdfWorker,
      cMapUrl: `${base}${PDF_DATA_DIRS.cMapUrl}/`,
      cMapPacked: true,
      standardFontDataUrl: `${base}${PDF_DATA_DIRS.standardFontDataUrl}/`,
      wasmUrl: `${base}${PDF_DATA_DIRS.wasmUrl}/`,
      iccUrl: `${base}${PDF_DATA_DIRS.iccUrl}/`,
      useWorkerFetch: false,
      BinaryDataFactory: SameOriginDataFactory,
      // 埋め込んでいない標準の 14 のフォントは、付属の標準フォントをバイト列で読む。端末のフォントに任せると、
      // PDF.js は付属の標準フォントを URL（CSS の url()）で読もうとし、CSP の font-src（未設定）で止まる
      useSystemFonts: false,
      stopAtErrors: false,
      enableXfa: false,
      disableWorkerRendering: true,
    });
    const opened = await task.promise;
    signal.throwIfAborted();
    const pages: PdfPageSize[] = [];
    for (let number = 1; number <= opened.numPages; number++) {
      const page = await opened.getPage(number);
      signal.throwIfAborted();
      const viewport = page.getViewport({ scale: 1 });
      pages.push({ width: viewport.width, height: viewport.height });
      page.cleanup();
    }
    signal.removeEventListener("abort", destroy);
    return {
      pages,
      render: (index, canvas, width) => renderPage(opened, index, canvas, width),
      links: (index) => pageLinks(opened, index),
      destroy,
    };
  } catch (error) {
    signal.removeEventListener("abort", destroy);
    destroy();
    throw error;
  }
}

function renderPage(
  document: PDFDocumentProxy,
  index: number,
  canvas: HTMLCanvasElement,
  width: number,
): PdfRendering {
  let task: RenderTask | null = null;
  let cancelled = false;
  let page: PDFPageProxy | null = null;
  const done = (async () => {
    page = await document.getPage(index + 1);
    if (cancelled) return;
    const unscaled = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: width / unscaled.width });
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    task = page.render({ canvas, viewport });
    await task.promise;
  })().finally(() => {
    // 描き終えたら、ページの描くための中間のデータを返す（文字のフォントは残す）
    page?.cleanup();
  });
  return {
    done,
    cancel: () => {
      cancelled = true;
      task?.cancel();
    },
  };
}

async function pageLinks(document: PDFDocumentProxy, index: number): Promise<PdfLink[]> {
  const page = await document.getPage(index + 1);
  const viewport = page.getViewport({ scale: 1 });
  const annotations: unknown[] = await page.getAnnotations({ intent: "display" });
  const links: PdfLink[] = [];
  for (const annotation of annotations) {
    if (typeof annotation !== "object" || annotation === null) continue;
    const { subtype, url, rect } = annotation as {
      subtype?: unknown;
      url?: unknown;
      rect?: unknown;
    };
    if (subtype !== "Link" || typeof url !== "string" || !isRect(rect)) continue;
    // http ／ https のものだけ（javascript: や、文書の中への移動、添付は出さない。決定の 5）
    const href = toSafeHttpUrl(url);
    if (href === null) continue;
    const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]) as [number, number];
    const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]) as [number, number];
    const left = Math.min(x1, x2) / viewport.width;
    const top = Math.min(y1, y2) / viewport.height;
    const width = Math.abs(x2 - x1) / viewport.width;
    const height = Math.abs(y2 - y1) / viewport.height;
    if (!(width > 0 && height > 0)) continue;
    links.push({ href, left, top, width, height });
  }
  return links;
}

function isRect(value: unknown): value is [number, number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
  );
}
