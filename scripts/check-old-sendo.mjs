// 本番のコードに、古い sendo のための分岐が戻っていないかを確かめる。
//
//   node scripts/check-old-sendo.mjs [--root <ディレクトリ>]
//
// 決まり（docs/decisions/container.md の 10）：
// - sendo-reader は、同じかそれより新しい sendo とだけ組み合わせる。古い sendo との互換は持たない。決定にも
//   コードにも、古い sendo に合わせて動かす決まりと分岐（古い形で送る、古い形の応答を読む）を持たない。今の
//   sendo が必ず返す項目がなければ、形の違う応答として失敗にする
// - 持つのは、版が合わないと断られたときに止めて知らせる決まり（docs/decisions/local-first.md の 7）だけで、
//   これは相手の sendo の版によらず同じに動く。その処理（server_outdated ／ client_outdated の扱いなど）は、
//   古い sendo に合わせて動かす分岐ではないので、この検査に当たらない。説明は「sendo の版が古い」
//   「版が合わない」のように書き、下の言い回しを使わない
// - 次のものは、この決まりに当たらず、残してよい
//   - 逆の向き：古い版の sendo-reader（ブラウザに残った古い画面、前のイメージに戻した reader のコンテナ）。
//     「sendo-reader」は sendo と見なさない
//   - 手元の DB に残った、前の版の sendo から受けた行（値が null の列など）の読み方。そのための処理と説明は
//     これからも読むので残す
//   - 設定によって有無が分かれる機能の扱い（sendo の版ではなく、設定の違い）
//
// 確かめ方：
// - 対象のディレクトリ（TARGET_DIRECTORIES）の中の本番のコード（.ts、.svelte、.js、.mjs）の行に、古い sendo を
//   指す言い回し（PATTERNS。「古い sendo」「前の版の sendo」「対応する前の sendo」「以前のサーバー」「互換のため」
//   「sendo v41 より前」「Sendo がまだ返さないとき」「legacy server」など。sendo の大文字と小文字は問わない。
//   すぐあとに「-reader」が続く sendo-reader は除く）があれば落とす。「互換のため」は相手を書かなくても拾う。
//   reader 自身やブラウザーとの互換は、「前の版の reader との互換」のように相手を書けば拾わない。分岐には、その理由を書いたコメントが付くので、言い回しで見つける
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
  /古い(?:版の)?\s*sendo(?!-reader)/i,
  /前の版の\s*sendo(?!-reader)/i,
  /旧(?:版の?)?\s*sendo(?!-reader)/i,
  /未対応の\s*sendo(?!-reader)/i,
  /対応(?:する|した)?前の(?:版の)?\s*sendo(?!-reader)/i,
  /対応していない\s*sendo(?!-reader)/i,
  /(?:配る|返す|付ける|足す|受ける)前の(?:版の)?\s*sendo(?!-reader)/i,
  // 対応しているかで分ける書き方（「接続先の Sendo は…に対応していません」「…に対応した Sendo と同期して」）
  /sendo(?!-reader)\s*は[^。]*に対応していない/i,
  /sendo(?!-reader)\s*は[^。]*に対応していません/i,
  /に対応した\s*sendo(?!-reader)/i,
  /対応した版に替わ/,
  // sendo の版を戻した・前の版が返さない、という書き方（相手が sendo と書かれていなくても、sendo の版のことが多い。
  // reader の版のことなら、言い回しを変える）
  /旧版/,
  /版を戻/,
  /(?:配る|返す|付ける|足す)前の版/,
  // 「以前の」「互換のため」の書き方（sendo を「サーバー」と書いても拾う）
  /以前の(?:版の|バージョンの)?\s*(?:sendo(?!-reader)|サーバー)/i,
  /(?:古い|前の|旧)(?:版の|バージョンの)\s*sendo(?!-reader)/i,
  /(?:古い|前の版の|旧)\s*サーバー/,
  /旧\s*API|\bold(?:er)?\s+API\s+versions?\b/i,
  // 「互換のため」は相手を書かなくても拾う。reader 自身やブラウザーとの互換は、相手を「<相手>との互換」
  // 「compatible with <相手>」と書けば拾わない（「前の版の reader との互換のため」「Safari 15 との互換のため」）。
  // 行のどこかに reader とあるだけ（reader.feeds など）では外さない
  /^(?!.*(?:(?:reader|ブラウザー?|browsers?|safari|chrome|firefox|webkit)\s*(?:v?\d+(?:\.\d+)*\s*)?との互換|compat\w*\s+with\s+(?:\w+\s+){0,2}(?:reader|browsers?|safari|chrome|firefox|webkit)\b)).*(?:互換のため|後方互換|下位互換|\bbackwards?[-\s]compat)/i,
  // 版の番号で分ける書き方（「sendo v41 より前」「sendo が v41 より前なら」「Sendo before v41」）
  /sendo(?!-reader)\s*(?:が|は)?\s*v?\d+(?:\.\d+)*\s*(?:より前|より古い|未満|以前)/i,
  /\bbefore\s+sendo\s*v?\d|\bsendo\s+(?:before|older\s+than|<)\s*v?\d/i,
  // まだ返さない sendo を待つ書き方（「Sendo がまだ返さないとき」）。その時の状態（「サーバーがまだ返していない
  // 応答」「sendo がまだ知らない操作」）は拾わない
  /(?:sendo(?!-reader)|サーバー)\s*が\s*まだ\s*(?:(?:返さ|送ら|配ら)(?:れ)?な|対応し(?:てい)?な|対応し(?:てい)?ませ|(?:返し|送り|配り)ませ)/i,
  // 英語の書き方。legacy は、相手が sendo かサーバーか API の応答のときだけ拾う（reader 自身の前の版の
  // 設定（prefs の LEGACY_KEY など）は拾わない）
  /\b(?:old|older|legacy|outdated|previous)\s+(?:versions?\s+of\s+)?(?:sendo|servers?)\b(?!-reader)/i,
  /\blegacy\s+(?:api|responses?|shapes?|payloads?)\b/i,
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
