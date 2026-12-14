// 画面の lib/（apps/web/src/lib/）が、関心ごとのディレクトリに分けたままかを確かめる。
//
//   node scripts/check-lib-layout.mjs [--root <ディレクトリ>]
//
// 決まり（#600 の「分けたあとの形」、#609）：
// - lib/ のコントローラーと処理は、関心ごとのディレクトリ（DIRECTORIES）に置く。直下に置くのは、画面のどこからでも
//   使う土台（ROOT_FILES）だけにする。直下にファイルが平らに並ぶと、どの関心のものかが名前でしか分からなくなるため
// - ディレクトリごとに、apps/web/AGENTS.md の地図に 1 行を書く（`apps/web/src/lib/<ディレクトリ>/` を挙げる）
//
// 確かめ方（ファイルシステムを読む。git が追っていない、足したばかりのファイルも落とす）：
// - lib/ の直下のファイルのうち、ROOT_FILES にないものがあれば落とす（拡張子によらない）。名前が「.」で始まる
//   ファイルで、コードの拡張子（CODE）で終わらないもの（.DS_Store など、OS や道具が置く隠しファイル）は見ない。
//   隠しディレクトリと、「.」で始まるコードのファイルは、ほかと同じに確かめる
// - lib/ の直下のディレクトリのうち、DIRECTORIES にないものがあれば落とす（足すなら、apps/web/AGENTS.md の地図に 1 行足し、
//   ここにも足す）
// - ROOT_FILES のファイルか DIRECTORIES のディレクトリがなければ落とす（名前を変えたり消したりしたら、ここも直す）
// - apps/web/AGENTS.md の「## ディレクトリ」の節に、DIRECTORIES のどれかの `apps/web/src/lib/<ディレクトリ>/` がなければ落とす
//
// 読み込むのは Node の組み込みだけにする（CI の、依存を入れないジョブで動かす）。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LIB = "apps/web/src/lib";
const AGENTS = "apps/web/AGENTS.md";
const SECTION = "## ディレクトリ";

/**
 * 直下に置いてよいファイル（画面のどこからでも使う土台）。errors.ts、reload-paths.ts、system-status.svelte.ts は、
 * 決定（docs/decisions/）がこの場所のパスで指しているので、動かすなら先に決定を直す
 */
const ROOT_FILES = new Set([
  "context.ts",
  "errors.ts",
  "format.ts",
  "gestures.ts",
  "layout.svelte.ts",
  "prefs.svelte.ts",
  "reader.ts",
  "reload-paths.ts",
  "router.svelte.ts",
  "state.svelte.ts",
  "sync.ts",
  "system-status.svelte.ts",
]);

/** 関心ごとのディレクトリ（apps/web/AGENTS.md の地図に 1 行ずつ書く） */
const DIRECTORIES = new Set([
  "app",
  "article",
  "dashboard",
  "embeds",
  "list",
  "manage",
  "notifications",
  "reader",
  "settings",
  "system",
]);

/** コードの拡張子（「.」で始まる名前でも、これで終われば確かめる） */
const CODE = /\.(ts|js|mjs|cjs|svelte)$/;

/** OS や道具が置く隠しファイル（.DS_Store など）。隠しディレクトリとコードのファイルは含めない */
function isHiddenNonCode(entry) {
  return entry.name.startsWith(".") && !entry.isDirectory() && !CODE.test(entry.name);
}

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") {
      const value = argv[++i];
      if (value === undefined || value === "") throw new Error("--root にディレクトリを渡す");
      options.root = resolve(value);
    } else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/** apps/web/AGENTS.md の「## ディレクトリ」の節（次の見出しの手前まで）。なければ null */
function directorySection(root) {
  const path = join(root, AGENTS);
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, "utf8").split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === SECTION);
  if (start === -1) return null;
  const end = lines.findIndex((line, i) => i > start && /^#{1,2} /.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

function check(root) {
  const lib = join(root, LIB);
  if (!existsSync(lib)) return [`${LIB}: ディレクトリがない（場所を変えたら、LIB も直す）`];
  const problems = [];
  const entries = readdirSync(lib, { withFileTypes: true })
    .filter((entry) => !isHiddenNonCode(entry))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const names = new Set(entries.map((entry) => entry.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!DIRECTORIES.has(entry.name)) {
        problems.push(
          `${LIB}/${entry.name}/: 決めていないディレクトリ。足すなら ${AGENTS} の地図に 1 行足し、scripts/check-lib-layout.mjs の DIRECTORIES にも足す`,
        );
      }
    } else if (!ROOT_FILES.has(entry.name)) {
      problems.push(
        `${LIB}/${entry.name}: 直下に置いてよいファイルではない。関心ごとのディレクトリ（${[...DIRECTORIES].join("、")}）のどれかに置く`,
      );
    }
  }
  for (const name of ROOT_FILES) {
    if (!names.has(name)) {
      problems.push(`${LIB}/${name}: ない（名前を変えたり消したりしたら、ROOT_FILES も直す）`);
    }
  }
  const section = directorySection(root);
  for (const name of DIRECTORIES) {
    if (!names.has(name)) {
      problems.push(`${LIB}/${name}/: ない（名前を変えたり消したりしたら、DIRECTORIES も直す）`);
    }
    if (section !== null && !section.includes(`\`${LIB}/${name}/\``)) {
      problems.push(`${AGENTS}: 地図（${SECTION}）に \`${LIB}/${name}/\` の行がない`);
    }
  }
  if (section === null) problems.push(`${AGENTS}: 「${SECTION}」の節がない`);
  return problems;
}

const { root } = parseArgs(process.argv.slice(2));
const problems = check(root);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(
    `\n画面の lib/ は、関心ごとのディレクトリに分けて置く（scripts/check-lib-layout.mjs の先頭のコメント）`,
  );
  process.exit(1);
}
