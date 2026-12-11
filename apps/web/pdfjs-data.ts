/**
 * PDF.js の付属のデータ（CMap、標準フォント、wasm、ICC。docs/decisions/pdf.md の 2）を、画面のビルドに
 * 入れて同じオリジンから配る Vite のプラグイン。
 *
 * - ビルド：pdfjs-dist に付くファイルのうち、配るもの（src/lib/article/pdf-data.ts の isPdfDataFile）だけを、
 *   dist/pdfjs/<PDF.js の版>/ に写す。Service Worker の precache には入れない（vite.config.ts の globIgnores）。
 *   大きさは `pnpm size` が見る（scripts/check-size.mjs）
 * - 手元の dev サーバー：同じパスを pdfjs-dist から返す。ないパスは次（Vite）に回す（本番と同じく
 *   index.html が返る）
 *
 * 画面の PDF.js は、開いた PDF に要るファイルだけを、要るときに取る（src/lib/article/pdf-document.ts）
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin } from "vite";
import { isPdfDataFile, PDF_DATA_DIRS, pdfDataBase } from "./src/lib/article/pdf-data.ts";

const require = createRequire(import.meta.url);
const PACKAGE_JSON = require.resolve("pdfjs-dist/package.json");
const PDFJS_DIR = path.dirname(PACKAGE_JSON);

/** ビルドに入れる PDF.js の版（画面の pdfjs-dist の version と同じ） */
export const PDFJS_VERSION: string = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")).version;

/** 配る付属のデータ（dist の中のパスと、pdfjs-dist の中のファイル） */
export function pdfDataFiles(): { fileName: string; source: string }[] {
  const base = pdfDataBase(PDFJS_VERSION).slice(1);
  return Object.values(PDF_DATA_DIRS).flatMap((dir) =>
    readdirSync(path.join(PDFJS_DIR, dir))
      .filter((name) => isPdfDataFile(dir, name))
      .sort()
      .map((name) => ({
        fileName: `${base}${dir}/${name}`,
        source: path.join(PDFJS_DIR, dir, name),
      })),
  );
}

export function pdfjsDataPlugin(): Plugin {
  return {
    name: "sendo-reader:pdfjs-data",
    configureServer(server) {
      const files = new Map(pdfDataFiles().map((file) => [`/${file.fileName}`, file.source]));
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const pathname = new URL(req.url ?? "/", "http://dev.invalid").pathname;
        const source = files.get(pathname);
        if (source === undefined) return next();
        res.setHeader(
          "content-type",
          source.endsWith(".wasm") ? "application/wasm" : "application/octet-stream",
        );
        res.end(req.method === "HEAD" ? undefined : readFileSync(source));
      });
    },
    generateBundle() {
      for (const file of pdfDataFiles()) {
        this.emitFile({
          type: "asset",
          fileName: file.fileName,
          source: readFileSync(file.source),
        });
      }
    },
  };
}
