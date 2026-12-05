/**
 * PDF.js の付属のデータ（docs/decisions/pdf.md の 2）を配るパス。画面（pdf-document.ts）と、ビルドに入れる
 * vite.config.ts（pdfjs-data.ts）が同じものを使う。
 *
 * パスに PDF.js の版を入れる。新しい版に替わったあとの古い版のタブは、古い版のパスを取りにいき、コンテナの
 * サーバーは、ないパスに index.html を 200 で返す（SPA）。画面は、それを「読めなかった」として扱う
 * （pdf-document.ts）。版の違う付属のデータを読ませないため
 */

/** 付属のデータの入れ物（ビルドの中のディレクトリと、PDF.js に渡す引数） */
export const PDF_DATA_DIRS = {
  cMapUrl: "cmaps",
  standardFontDataUrl: "standard_fonts",
  wasmUrl: "wasm",
  iccUrl: "iccs",
} as const;

/** 付属のデータを置く、同じオリジンのパス（末尾は /） */
export function pdfDataBase(version: string): string {
  return `/pdfjs/${version}/`;
}

/**
 * 配る付属のデータのファイルか（ディレクトリの中の名前で決める）。CMap（bcmap）、標準フォント、
 * 画像と色の管理の wasm（openjpeg、jbig2、qcms）、qcms が使う ICC プロファイルだけ。PDF の中のスクリプトの
 * ための wasm（quickjs）、wasm を使えないときの代わりの JS、ライセンスの文書は配らない
 */
export function isPdfDataFile(dir: string, name: string): boolean {
  switch (dir) {
    case PDF_DATA_DIRS.cMapUrl:
      return name.endsWith(".bcmap");
    case PDF_DATA_DIRS.standardFontDataUrl:
      return name.endsWith(".pfb") || name.endsWith(".ttf");
    case PDF_DATA_DIRS.wasmUrl:
      return ["openjpeg.wasm", "jbig2.wasm", "qcms_bg.wasm"].includes(name);
    case PDF_DATA_DIRS.iccUrl:
      return name.endsWith(".icc");
    default:
      return false;
  }
}
