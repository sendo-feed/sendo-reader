// 決定への参照（決定ファイルと、その「## 決定」の節の番号付きの項）が実在するかを確かめる。
//
//   node scripts/check-decision-refs.mjs                 sendo-reader の決定への参照を確かめる
//   node scripts/check-decision-refs.mjs --sendo <dir>   sendo の決定への参照を、<dir> に取った
//                                                        sendo の決定で確かめる
//
// 確かめるのは、git が追っているテキストのファイル（lockfile を除く）の中の、次の書き方。
// - 決定のディレクトリのファイルへのパスと、その直後の「の <番号の並び>」（バッククォートや
//   リンクで囲んでいてもよい）。リンクのときは「（<番号の並び>）」も
// - 決定ファイルの中のリンク「[…](<ファイル>.md)の <番号の並び>」と「[…](<ファイル>.md)（<番号の並び>）」
// 番号の並びは、数、「〜」の範囲、「、」か「・」の区切り。範囲は、間の番号もすべて確かめる。
// 次の参照は、sendo の決定への参照として扱う。sendo の決定は、同じ行のすぐ前に「sendo の 」を書くか、URL で
// 書く（行をまたがない。リンクで書くときは URL にする）。
// - 同じ行で直前に「sendo の 」があるか、sendo の main の blob の URL から始まる参照
// - sendo の OpenAPI から作ったファイル（openapi.json と schema.gen.ts）の中の参照
// ディレクトリを付けずに書いた「<ファイル>.md の N」、決定ファイルの外の文書の相対リンク
// （`decisions/<ファイル>.md` など）、ファイル名を書かない参照（「決定の 5」）は確かめない。
// 書き方と出し方は、sendo の scripts/check-decision-refs.mjs とそろえる。
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const decisionsDir = "docs/decisions";
const sendoUrl = "https://github.com/sendo-feed/sendo/blob/main/";
const lockfiles = new Set(["pnpm-lock.yaml"]);
// sendo の OpenAPI から作ったファイル。中の参照は、すべて sendo の決定への参照
const sendoFiles = new Set([
  "packages/core/src/api/openapi.json",
  "packages/core/src/api/schema.gen.ts",
]);

const numbers = String.raw`\d+(?:\s*〜\s*\d+)?(?:\s*[、・]\s*\d+(?:\s*〜\s*\d+)?)*`;
const suffix = String.raw`(?:\s*の\s*(${numbers})|（(${numbers})）)`;
// パスで書いた参照。リンクの括弧の閉じ（`)`）のあとだけ「（<番号の並び>）」も読む
const pathReference = new RegExp(
  String.raw`(${escapeRegExp(sendoUrl)})?${escapeRegExp(decisionsDir)}/([A-Za-z0-9_-]+)\.md(?:#[^\s)\x60]*)?` +
    String.raw`(?:\x60\s*の\s*(${numbers})|\)${suffix}|\s*の\s*(${numbers}))?`,
  "g",
);
// 決定ファイルの中の、同じディレクトリの決定へのリンク
const linkReference = new RegExp(
  String.raw`\]\((?:\./)?([A-Za-z0-9_-]+)\.md(?:#[^\s)]*)?\)${suffix}`,
  "g",
);

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)), sendo: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else if (argv[i] === "--sendo") options.sendo = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

// 番号の並びを、確かめる番号に開く。範囲の間は、項の最大の番号の次までだけ開く
// （打ち間違えた大きな範囲で止まらないように。端は必ず確かめる）
function parseNumbers(text, max) {
  const result = [];
  for (const part of text.split(/[、・]/)) {
    const [from, to = from] = part.split("〜").map((value) => Number.parseInt(value.trim(), 10));
    result.push(from, to);
    // 逆向きの範囲（5〜3 など）は、端の両方だけを確かめる
    for (let n = from + 1; n < Math.min(to, max + 2); n += 1) result.push(n);
  }
  return [...new Set(result)].sort((a, b) => a - b);
}

// 決定ファイルの「## 決定」の節にある、行頭の番号付きの項の番号を集める。
// 書式の例として置いたコードブロックは除く（scripts/check-decisions.mjs と同じ）
function decisionItems(path) {
  const text = readFileSync(path, "utf8").replace(
    /^ {0,3}(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[\x60~]*[ \t]*$/gm,
    "",
  );
  const section = /^## 決定[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1] ?? "";
  return new Set([...section.matchAll(/^(\d+)\.[ \t]/gm)].map(([, n]) => Number(n)));
}

// label は、出すメッセージでファイル名の前に付ける語（sendo の決定のときだけ）
function createRepository(label, root) {
  const cache = new Map();
  return {
    label,
    lookup(name) {
      if (!cache.has(name)) {
        const path = join(root, decisionsDir, `${name}.md`);
        cache.set(
          name,
          statSync(path, { throwIfNoEntry: false })?.isFile() ? decisionItems(path) : null,
        );
      }
      return cache.get(name);
    },
  };
}

function trackedTextFiles(root) {
  const files = [];
  const output = execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  for (const file of output.split("\0")) {
    if (!file || lockfiles.has(file.split("/").at(-1))) continue;
    const path = join(root, file);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const content = readFileSync(path);
    if (content.includes(0)) continue;
    files.push({ file, text: content.toString("utf8") });
  }
  return files;
}

// 1 行の中の参照を、出てきた順に返す。sendoFile は、中の参照がすべて sendo の決定への参照のファイル
function referencesInLine(line, inDecisionFile, sendoFile) {
  const references = [];
  for (const match of line.matchAll(pathReference)) {
    const [, url, name, ...groups] = match;
    const before = line.slice(0, match.index);
    references.push({
      index: match.index,
      sendo: sendoFile || url !== undefined || /(?<![\w-])sendo の \x60?$/.test(before),
      name,
      numbers: groups.find((group) => group !== undefined),
      text: match[0],
    });
  }
  if (inDecisionFile) {
    for (const match of line.matchAll(linkReference)) {
      const [, name, ...groups] = match;
      references.push({
        index: match.index,
        sendo: false,
        name,
        numbers: groups.find((group) => group !== undefined),
        text: match[0],
      });
    }
  }
  return references.sort((a, b) => a.index - b.index);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  let target;
  if (options.sendo === undefined) {
    target = createRepository("", options.root);
  } else {
    if (!statSync(join(options.sendo, decisionsDir), { throwIfNoEntry: false })?.isDirectory()) {
      console.error(`sendo の決定のディレクトリがない: ${join(options.sendo, decisionsDir)}`);
      process.exitCode = 1;
      return;
    }
    target = createRepository("sendo の ", options.sendo);
  }

  const errors = [];
  let checked = 0;
  let skipped = 0;
  for (const { file, text } of trackedTextFiles(options.root)) {
    const inDecisionFile = /^docs\/decisions\/[^/]+\.md$/.test(file);
    const sendoFile = sendoFiles.has(file);
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      for (const reference of referencesInLine(lines[i], inDecisionFile, sendoFile)) {
        if (reference.sendo !== (options.sendo !== undefined)) {
          skipped += 1;
          continue;
        }
        checked += 1;
        const where = `${file}:${i + 1}`;
        const items = target.lookup(reference.name);
        if (items === null) {
          errors.push(
            `${where}: ${target.label}${decisionsDir}/${reference.name}.md がない（${reference.text}）`,
          );
          continue;
        }
        if (reference.numbers === undefined) continue;
        const missing = parseNumbers(reference.numbers, Math.max(0, ...items)).filter(
          (n) => !items.has(n),
        );
        if (missing.length > 0) {
          errors.push(
            `${where}: ${target.label}${reference.name}.md に ${missing.join("、")} はない（${reference.text}）`,
          );
        }
      }
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    // 生成したファイルは手で直さない。sendo の今の OpenAPI から作り直す
    if (errors.some((error) => [...sendoFiles].some((file) => error.startsWith(`${file}:`)))) {
      console.error(
        "sendo の OpenAPI から作ったファイルは、pnpm --filter @sendo-reader/core api:fetch と api:generate で作り直す（SENDO_OPENAPI で sendo の spec/openapi.json を指せる）",
      );
    }
    process.exitCode = 1;
  } else {
    const other = options.sendo === undefined ? "sendo" : "sendo-reader";
    const self = options.sendo === undefined ? "sendo-reader" : "sendo";
    console.log(
      `${self} の決定への参照を確認した（${checked} 件。${other} の決定への ${skipped} 件は対象外）`,
    );
  }
}

main();
