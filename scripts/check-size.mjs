// ビルドした画面の大きさ（gzip 後）を数え、予算を超えたら失敗する
// （docs/decisions/performance.md）。apps/web をビルドしてから実行する。
//
// - 画面のスレッド：dist/index.html が読む <script type="module"> と <link rel="modulepreload">
// - DB のワーカー：assets/db.worker-*.js と、そこから静的に import する JS、そこから読む wasm
//   （sqlite-wasm が一緒に出力する、使わないワーカーの JS は数えない）
// - PDF.js（docs/decisions/pdf.md の 2。PDF の記事を開いたときだけ読み込む。最初の画面の予算には数えない）：
//   - 画面のスレッドのチャンク：assets/PdfView-*.js と、そこから静的に import する JS のうち、最初の画面で
//     読まないもの
//   - ワーカー：assets/pdf.worker.min-*.mjs
//   - 付属のデータ：pdfjs/ の中のファイル（1 つずつ gzip した大きさの和）
//   どれも Service Worker の precache（sw.js）に入っていないことも確かめる

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const MAIN_THREAD_BUDGET = 100 * 1024;
const WORKER_BUDGET = 550 * 1024;
const PDF_MAIN_THREAD_BUDGET = 160 * 1024;
const PDF_WORKER_BUDGET = 400 * 1024;
const PDF_DATA_BUDGET = 1700 * 1024;

const dist = join(import.meta.dirname, "..", "apps", "web", "dist");
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const gzipped = (path) => gzipSync(readFileSync(join(dist, path)), { level: 9 }).length;

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** 画面のスレッドで最初に読む JS */
function mainThreadFiles() {
  const html = readFileSync(join(dist, "index.html"), "utf8");
  const paths = new Set();
  for (const tag of html.match(/<script\b[^>]*>|<link\b[^>]*>/g) ?? []) {
    const isModuleScript = tag.startsWith("<script") && /\btype="module"/.test(tag);
    const isModulePreload = tag.startsWith("<link") && /\brel="modulepreload"/.test(tag);
    if (!isModuleScript && !isModulePreload) continue;
    const url = /\b(?:src|href)="([^"]+)"/.exec(tag)?.[1];
    if (url === undefined) continue;
    if (!url.startsWith("/")) fail(`同じオリジンの絶対パスでない JS がある：${url}`);
    paths.add(url.slice(1));
  }
  if (paths.size === 0)
    fail("dist/index.html から JS が見つからない。apps/web をビルドしたか確かめる");
  return [...paths];
}

/** 静的に import する JS をたどる（assets の中の名前） */
function withStaticImports(entry) {
  const files = new Set();
  const visit = (name) => {
    if (files.has(`assets/${name}`)) return;
    files.add(`assets/${name}`);
    const code = readFileSync(join(dist, "assets", name), "utf8");
    for (const match of code.matchAll(/(?:from|import)\s*["']\.\/([\w.-]+\.js)["']/g)) {
      visit(match[1]);
    }
  };
  visit(entry);
  return files;
}

/** 名前の形に合う assets の中のファイル（ちょうど 1 つ） */
function findAsset(pattern, label) {
  const found = readdirSync(join(dist, "assets")).filter((name) => pattern.test(name));
  if (found.length !== 1) fail(`${label}が 1 つに決まらない：${found.join(", ") || "なし"}`);
  return found[0];
}

/** PDF.js の、画面のスレッドのチャンク（最初の画面で読むものは除く） */
function pdfMainThreadFiles(initial) {
  const files = withStaticImports(findAsset(/^PdfView-[\w-]+\.js$/, "PDF.js のチャンク"));
  return [...files].filter((path) => !initial.includes(path));
}

/** PDF.js の付属のデータ */
function pdfDataFiles() {
  const files = readdirSync(join(dist, "pdfjs"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dist.length + 1));
  if (files.length === 0) fail("pdfjs/ に PDF.js の付属のデータがない");
  return files;
}

/** DB のワーカーが読む JS と wasm */
function workerFiles() {
  const assets = readdirSync(join(dist, "assets"));
  const entry = assets.find((name) => /^db\.worker-[\w-]+\.js$/.test(name));
  if (entry === undefined) fail("assets/db.worker-*.js が見つからない");
  const files = new Set();
  const visit = (name) => {
    if (files.has(`assets/${name}`)) return;
    files.add(`assets/${name}`);
    const code = readFileSync(join(dist, "assets", name), "utf8");
    for (const match of code.matchAll(/(?:from|import)\s*["']\.\/([\w.-]+\.js)["']/g)) {
      visit(match[1]);
    }
    for (const match of code.matchAll(/([\w.-]+\.wasm)/g)) {
      if (assets.includes(match[1])) files.add(`assets/${match[1]}`);
    }
  };
  visit(entry);
  if (![...files].some((path) => path.endsWith(".wasm"))) {
    fail("DB のワーカーが読む wasm が見つからない");
  }
  return [...files];
}

const initial = mainThreadFiles();
const pdfMain = pdfMainThreadFiles(initial);
const pdfWorker = [`assets/${findAsset(/^pdf\.worker\.min-[\w-]+\.mjs$/, "PDF.js のワーカー")}`];
const pdfData = pdfDataFiles();

let failed = false;
// PDF.js は、最初の画面で読まない。precache にも入れない（docs/decisions/pdf.md の 2）
for (const path of pdfMain.concat(pdfWorker)) {
  if (initial.includes(path)) {
    console.error(`PDF.js が最初の画面で読まれる：${path}`);
    failed = true;
  }
}
const sw = readFileSync(join(dist, "sw.js"), "utf8");
for (const path of [...pdfMain, ...pdfWorker, ...pdfData]) {
  if (sw.includes(`"${path}"`) || sw.includes(`"/${path}"`)) {
    console.error(`PDF.js が Service Worker の precache に入っている：${path}`);
    failed = true;
  }
}

for (const [label, files, budget, quiet] of [
  ["画面のスレッドの JS", initial, MAIN_THREAD_BUDGET],
  ["DB のワーカーの JS と wasm", workerFiles(), WORKER_BUDGET],
  ["PDF.js の画面のスレッドのチャンク", pdfMain, PDF_MAIN_THREAD_BUDGET],
  ["PDF.js のワーカー", pdfWorker, PDF_WORKER_BUDGET],
  // ファイルが多い（CMap だけで 160 ほど）ので、1 つずつは出さない
  ["PDF.js の付属のデータ", pdfData, PDF_DATA_BUDGET, true],
]) {
  let total = 0;
  for (const path of files.sort()) {
    const size = gzipped(path);
    total += size;
    if (!quiet) console.log(`${kb(size).padStart(10)}  ${path}`);
  }
  console.log(`${label}（gzip 後）：${kb(total)} ／ 予算 ${kb(budget)}\n`);
  if (total > budget) {
    console.error(`${label}が予算を超えた（docs/decisions/performance.md）`);
    failed = true;
  }
}
if (failed) process.exit(1);
