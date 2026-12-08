// sendo の応答の形を確かめる関数と ShapeError が、packages/core/src/api/shape.ts の外で定義されていないかを
// 確かめる。
//
//   node scripts/check-shape.mjs [--root <ディレクトリ>]
//
// 決まり（packages/core/src/api/shape.ts の先頭のコメント）：
// - 応答の形を確かめる関数（record、list、text など）と、形が違うときの失敗（ShapeError）は、api/shape.ts に
//   1 つだけ置く。ほかのファイルは、shapeChecks が返すものを使う
//
// 確かめ方：
// - 確かめの関数の名前は、api/shape.ts の ShapeChecks の項目の名前と、api/shape.ts が export する関数の名前
//   （shapeChecks と unchecked を除く）から読む。前に各ファイルが使っていた名前（LEGACY_NAMES）も加える
// - packages/core/src の .ts（api/shape.ts と、OpenAPI から作った *.gen.ts を除く）で、その名前の関数の宣言
//   （function record( など）か、最初の引数の型がないか unknown か Unchecked の関数を代入する宣言
//   （const record = (value: unknown) =>、const record = <T,>(value) => など）があれば落とす。
//   コメントの行は見ない。名前で見るので、応答と関係のない同じ名前の関数も落ちる（名前を変える）
// - 名前の末尾が ShapeError のクラス、関数、変数の宣言（class ShapeError、function previewShapeError など）が
//   あれば落とす
// - api/shape.ts から名前を読めなければ落とす（ShapeChecks の名前を変えたら、ここも直す）
//
// 読み込むのは Node の組み込みだけにする。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_DIRECTORY = "packages/core/src";
const SHAPE = "packages/core/src/api/shape.ts";
const GENERATED = ".gen.ts";

/** 前に各ファイルが自分で定義していた確かめの関数の名前（api/sync-contract.ts など） */
const LEGACY_NAMES = ["array", "string", "nullableString"];

/** api/shape.ts が export するが、確かめの関数ではないもの */
const NOT_CHECKS = new Set(["shapeChecks", "unchecked"]);

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/** api/shape.ts の、確かめの関数の名前 */
function checkNames(source) {
  const names = new Set(LEGACY_NAMES);
  const block = /export interface ShapeChecks \{([\s\S]*?)\n\}/.exec(source)?.[1];
  if (block === undefined) return null;
  for (const match of block.matchAll(/^ {2}(\w+)\s*[<(]/gm)) names.add(match[1]);
  for (const match of source.matchAll(/^export (?:async )?function (\w+)\s*[<(]/gm)) {
    if (!NOT_CHECKS.has(match[1])) names.add(match[1]);
  }
  return names;
}

/** ディレクトリの中の .ts（生成したファイルを除く。名前の順） */
function sourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(GENERATED)) {
      files.push(path);
    }
  }
  return files.sort();
}

function check(root) {
  const shapePath = join(root, SHAPE);
  if (!existsSync(shapePath)) return [`${SHAPE}: ない（名前を変えたら、SHAPE も直す）`];
  const names = checkNames(readFileSync(shapePath, "utf8"));
  if (names === null) {
    return [`${SHAPE}: ShapeChecks が見つからない（名前を変えたら、checkNames も直す）`];
  }
  const alternatives = [...names].join("|");
  const patterns = [
    new RegExp(`\\bfunction\\s+(${alternatives})\\s*[<(]`),
    // 関数を代入する宣言のうち、最初の引数の型がないか、unknown か Unchecked のもの（型引数があってもよい）。
    // 引数を次の行に折り返したもの（行が ( で終わる）も落とす
    new RegExp(
      `\\b(?:const|let|var)\\s+(${alternatives})\\s*=\\s*(?:async\\s*)?(?:function\\b[^(]*)?(?:<.*>\\s*)?\\(\\s*(?:$|\\w+\\s*(?:[,)]|:\\s*(?:unknown|Unchecked<)))`,
    ),
    /\b(?:class|function|const|let|var)\s+(\w*ShapeError)\b/,
  ];
  const problems = [];
  for (const source of sourceFiles(join(root, TARGET_DIRECTORY))) {
    const file = relative(root, source).split("\\").join("/");
    if (file === SHAPE) continue;
    readFileSync(source, "utf8")
      .split("\n")
      .forEach((line, i) => {
        // コメントの行（前の名前に触れた説明など）は見ない
        if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return;
        for (const pattern of patterns) {
          const match = pattern.exec(line);
          if (match === null) continue;
          problems.push(`${file}:${i + 1}: ${match[1]} を定義している：${line.trim()}`);
          break;
        }
      });
  }
  return problems;
}

const { root } = parseArgs(process.argv.slice(2));
const problems = check(root);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(
    `\n応答の形を確かめる関数と ShapeError は、${SHAPE} にだけ置く。shapeChecks が返すものを使い、` +
      "足りない確かめは api/shape.ts に足す",
  );
  process.exit(1);
}
