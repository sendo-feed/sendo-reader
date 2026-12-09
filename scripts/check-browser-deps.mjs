// CI のワークフローに、ブラウザが使う OS のライブラリを apt で入れる書き方が戻っていないかを確かめる。
//
//   node scripts/check-browser-deps.mjs [--root <ディレクトリ>]
//
// 決まり：
// - CI はブラウザ（Chromium）を Playwright で落として入れるだけにし、OS のライブラリを apt で入れない。
//   GitHub の ubuntu-latest には Chromium が使うライブラリがそろっている。apt で入れると、Ubuntu のミラーが
//   遅い日に 13〜19 分かかり、仕事が上限の時間で取り消される（Issue #572）
// - 落としたブラウザは、Playwright の版を鍵にして CI のキャッシュに残す（.github/workflows/ci.yml）。
//   ライブラリが足りなくなったら、ブラウザを起こせず最初のテストで落ちるので、そこで分かる
//
// 確かめ方：
// - .github/workflows/ の中のワークフロー（.yml、.yaml）のどの行にも、Playwright がライブラリを apt で入れる
//   指定（PATTERNS）があれば、ファイルと行を挙げて落とす。コメントの行も見る（説明に書くときは、言い回しを変える）
// - ワークフローのディレクトリがないか、ワークフローが 1 つもなければ落とす（場所を変えたら、ここも直す）
//
// 読み込むのは Node の組み込みだけにする。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WORKFLOWS = ".github/workflows";
const EXTENSIONS = [".yml", ".yaml"];

// playwright install の --with-deps と、playwright install-deps（どちらも apt でライブラリを入れる）
const PATTERNS = [/--with-deps\b/, /\binstall-deps\b/];

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

function check(root) {
  const directory = join(root, WORKFLOWS);
  if (!existsSync(directory)) {
    return [`${WORKFLOWS}: ワークフローのディレクトリがない（場所を変えたら、WORKFLOWS も直す）`];
  }
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && EXTENSIONS.some((extension) => entry.name.endsWith(extension)),
    )
    .map((entry) => join(directory, entry.name))
    .sort();
  if (files.length === 0) return [`${WORKFLOWS}: ワークフローが 1 つもない`];
  const problems = [];
  for (const path of files) {
    const file = relative(root, path).split("\\").join("/");
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (PATTERNS.some((pattern) => pattern.test(line))) {
          problems.push(
            `${file}:${i + 1}: ブラウザのライブラリを apt で入れる指定：${line.trim()}`,
          );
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
    "\nCI では、ブラウザのライブラリを apt で入れない（ubuntu-latest にそろっている）。" +
      "playwright install chromium だけにし、落としたブラウザは CI のキャッシュから戻す（scripts/check-browser-deps.mjs）",
  );
  process.exit(1);
}
