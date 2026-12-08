// 本番のコードに、古い sendo のための分岐が戻っていないかを確かめる。
//
//   node scripts/check-old-sendo.mjs [--root <ディレクトリ>]
//
// 決まり（docs/decisions/container.md の 10）：
// - sendo-reader は、同じかそれより新しい sendo とだけ組み合わせる。古い sendo（前の版の sendo）が相手の
//   ときの分岐を持たない。今の sendo が必ず返す項目がなければ、形の違う応答として失敗にする
// - 手元の DB に残った、前の版の sendo から受けた行（値が null の列など）は、これからも読む。そのための
//   処理と説明は残してよい
//
// 確かめ方：
// - 対象のディレクトリ（TARGET_DIRECTORIES）の中の本番のコード（.ts、.svelte、.js、.mjs）の行に、古い sendo を
//   指す言い回し（PATTERNS。「古い sendo」「前の版の sendo」「対応する前の sendo」など。sendo の大文字と小文字は
//   問わない）があれば落とす。分岐には、その理由を書いたコメントが付くので、言い回しで見つける
// - sendo の OpenAPI から生成したファイル（*.gen.ts）は見ない。手で直さず、中の説明は sendo の決まり（sendo が
//   前の版で取った標本の値など）なので
// - 手元に残った行を読むための記述は、その行か、すぐ前の行に、印のコメント「check-old-sendo: 手元に残った行」
//   を付けると通す。印のない行だけを挙げる
// - 対象のディレクトリがなければ落とす（名前を変えたら、一覧も直す）
//
// 読み込むのは Node の組み込みだけにする。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_DIRECTORIES = ["packages/core/src", "apps/web/src", "apps/web/sw", "apps/web/server"];

const EXTENSIONS = [".ts", ".svelte", ".js", ".mjs"];
const GENERATED = ".gen.ts";

const PATTERNS = [
  /古い(?:版の)?\s*sendo/i,
  /前の版の\s*sendo/i,
  /旧(?:版の?)?\s*sendo/i,
  /未対応の\s*sendo/i,
  /対応(?:する|した)?前の(?:版の)?\s*sendo/i,
  /対応していない\s*sendo/i,
  /(?:配る|返す|付ける|足す|受ける)前の(?:版の)?\s*sendo/i,
  /\b(?:old|older|legacy|outdated)\s+sendo\b/i,
  // 対応しているかで分ける書き方（「接続先の Sendo は…に対応していません」「…に対応した Sendo と同期して」）
  /sendo\s*は[^。]*に対応していない/i,
  /sendo\s*は[^。]*に対応していません/i,
  /に対応した\s*sendo/i,
  /対応した版に替わ/,
  // sendo の版を戻した・前の版が返さない、という書き方（相手が sendo と書かれていなくても、sendo の版のことが多い。
  // reader の版のことなら、言い回しを変える）
  /旧版/,
  /版を戻/,
  /(?:配る|返す|付ける|足す)前の版/,
];

const MARKER = "check-old-sendo: 手元に残った行";

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/** ディレクトリの中の、対象の拡張子のファイル（生成したファイルを除く。名前の順） */
function sourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (
      entry.isFile() &&
      EXTENSIONS.some((extension) => entry.name.endsWith(extension)) &&
      !entry.name.endsWith(GENERATED)
    ) {
      files.push(path);
    }
  }
  return files.sort();
}

function check(root) {
  const problems = [];
  for (const directory of TARGET_DIRECTORIES) {
    const path = join(root, directory);
    if (!existsSync(path)) {
      problems.push(
        `${directory}: 対象のディレクトリがない（名前を変えたら、TARGET_DIRECTORIES も直す）`,
      );
      continue;
    }
    for (const source of sourceFiles(path)) {
      const file = relative(root, source).split("\\").join("/");
      const lines = readFileSync(source, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!PATTERNS.some((pattern) => pattern.test(line))) return;
        if (line.includes(MARKER) || (lines[i - 1] ?? "").includes(MARKER)) return;
        problems.push(`${file}:${i + 1}: 古い sendo のための言い回し：${line.trim()}`);
      });
    }
  }
  return problems;
}

const { root } = parseArgs(process.argv.slice(2));
const problems = check(root);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(
    "\n古い sendo のための分岐は持たない（docs/decisions/container.md の 10）。手元の DB に残った行を読むための" +
      `記述なら、その行かすぐ前の行に「${MARKER}」のコメントを付ける`,
  );
  process.exit(1);
}
