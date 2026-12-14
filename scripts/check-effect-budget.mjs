// 画面の部品の $effect が、決めた数より多くならないかを確かめる（$effect の数のラチェット）。
//
//   node scripts/check-effect-budget.mjs [--base <コミット>] [--allow-raise] [--root <ディレクトリ>]
//
// 部品は、出すもの（テンプレートと CSS）と、コントローラー（apps/web/src/lib/）をつなぐ $effect だけを
// 持つ（#600 の「分けたあとの形」）。$effect が多い部品は、処理が部品に残っているので、コントローラーに
// 分けて減らす。
//
// 決めた数（limit）と、それを超えた部品の今の数（files）は、一覧（scripts/effect-budget.json）に書く。
// 対象は、git が追っているか、追っていない（無視していない）ファイルのうち、apps/web/src の Svelte の
// 部品（.svelte）。コントローラー（.svelte.ts）は数えない。数えるのは `$effect(` と `$effect.pre(`
// （間の空白とコメントも許す。`$effect.root` などは数えない）。コメントの中に書いたものも数える。
// 決まりと出し方は、行数のラチェット（scripts/check-size-budget.mjs）とそろえる。
//
// 次のとき落とす。
// - 一覧の部品の $effect が、一覧の値より多くなった
// - 一覧の部品の $effect が、一覧の値より少なくなったのに、値を下げていない（下げた分を戻せないようにする）
// - 一覧にない部品の $effect が、決めた数を超えた
// - 一覧の部品がなくなった（名前を変えた、消した）のに、一覧に残っている
// - 比べる相手（--base）の一覧と比べて、決めた数か一覧の値を上げたか、一覧に項目を足した。
//   --allow-raise を渡せば通す。CI は、PR に size-budget-raise のラベル（行数のラチェットと同じ）が
//   あるときに渡す。ラベルは人間だけが付ける（apps/web/AGENTS.md の「守る規約」）
//
// --base を渡さないとき（手元の pnpm check）は、origin/main との分岐点の一覧と比べ、上げたことは
// 知らせるだけで落とさない（ラベルは PR にしかないため）。分岐点が求まらなければ比べない。
// 比べる相手に一覧がなければ（一覧を入れる PR）、比べない。
//
// CI（.github/workflows/size-budget.yml）は、pnpm と依存を入れずにこれを動かす。そのため、読み込むのは
// Node の組み込みだけにし、外のコマンドは git だけを使う。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BUDGET = "scripts/effect-budget.json";
const TARGET_DIRS = ["apps/web/src"];
const TARGET = /\.svelte$/;
// `$effect` と `.`、`pre`、`(` の間には、Svelte が通す空白とコメントを許す
// （ブロックのコメントは、区切り方が 1 通りしかない書き方にする。コメントが続いても、試す組み合わせが
// 増えないように。行のコメントの終わりは、JS の行の終わりの文字のどれか）
const GAP = String.raw`(?:\s|\/\*[^*]*\*+(?:[^*/][^*]*\*+)*\/|\/\/[^\n\r\u2028\u2029]*)*`;
const EFFECT = new RegExp(String.raw`\$effect${GAP}(?:\.${GAP}pre${GAP})?\(`, "g");

function parseArgs(argv) {
  const options = {
    root: fileURLToPath(new URL("../", import.meta.url)),
    base: null,
    allowRaise: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else if (argv[i] === "--base") options.base = argv[++i] ?? "";
    else if (argv[i] === "--allow-raise") options.allowRaise = true;
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

function git(root, args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// 一覧を読み、形を確かめる。形が違えば、理由を投げる
function parseBudget(text) {
  const budget = JSON.parse(text);
  const isCount = (value) => Number.isInteger(value) && value > 0;
  if (!budget || typeof budget !== "object" || !isCount(budget.limit)) {
    throw new Error("limit は正の整数にする");
  }
  if (!budget.files || typeof budget.files !== "object" || Array.isArray(budget.files)) {
    throw new Error("files は、部品の名前から $effect の数への対応にする");
  }
  for (const [file, effects] of Object.entries(budget.files)) {
    if (!isCount(effects)) throw new Error(`files の ${file} の値は正の整数にする`);
    // 決めた数以下の部品は一覧に載せない（載せると、一覧にない部品より厳しく固定される）
    if (effects <= budget.limit) {
      throw new Error(
        `files の ${file} の値（${effects}）は、limit（${budget.limit}）より大きくする`,
      );
    }
  }
  return budget;
}

function countEffects(text) {
  return text.match(EFFECT)?.length ?? 0;
}

// 対象の部品と、その $effect の数。消したのにまだ追っているファイル（作業ツリーにないもの）は除く
function targetFiles(root) {
  const output = git(root, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...TARGET_DIRS,
  ]);
  const result = new Map();
  for (const file of new Set(output.split("\0"))) {
    if (!TARGET.test(file)) continue;
    const path = join(root, file);
    if (!existsSync(path)) continue;
    result.set(file, countEffects(readFileSync(path, "utf8")));
  }
  return result;
}

// 比べる相手のコミット。渡されなければ origin/main との分岐点、求まらなければ null（比べない）
function resolveBase(root, base) {
  if (base !== null) return git(root, ["rev-parse", "--verify", `${base}^{commit}`]).trim();
  try {
    return git(root, ["merge-base", "HEAD", "origin/main"]).trim();
  } catch {
    console.warn("origin/main との分岐点が求まらないので、一覧を上げたかは確かめない");
    return null;
  }
}

// 比べる相手の一覧。なければ null
function baseBudget(root, base) {
  let text;
  try {
    text = git(root, ["show", `${base}:${BUDGET}`]);
  } catch {
    return null;
  }
  return parseBudget(text);
}

function checkFiles(budget, files, errors) {
  for (const [file, allowed] of Object.entries(budget.files)) {
    const effects = files.get(file);
    if (effects === undefined) {
      errors.push(
        `${file}: 部品がない（名前を変えたか消した）。${BUDGET} から消す（新しい名前で足すには size-budget-raise のラベルが要る）`,
      );
    } else if (effects > allowed) {
      errors.push(
        `${file}: $effect が ${effects} 個で、一覧の値（${allowed} 個）を超えた。コントローラーに分けて減らす`,
      );
    } else if (effects <= budget.limit) {
      errors.push(
        `${file}: $effect が ${effects} 個で、決めた数（${budget.limit} 個）以下になったので、${BUDGET} から消す`,
      );
    } else if (effects < allowed) {
      errors.push(
        `${file}: $effect が ${effects} 個に減ったので、${BUDGET} の値を ${allowed} から ${effects} に下げる`,
      );
    }
  }
  for (const [file, effects] of files) {
    if (Object.hasOwn(budget.files, file)) continue;
    if (effects > budget.limit) {
      errors.push(
        `${file}: $effect が ${effects} 個で、決めた数（${budget.limit} 個）を超えた。コントローラーに分けて減らす`,
      );
    }
  }
}

// 比べる相手の一覧より上げたこと
function raises(before, after) {
  const result = [];
  if (after.limit > before.limit) {
    result.push(`決めた数を ${before.limit} から ${after.limit} に上げた`);
  }
  for (const [file, effects] of Object.entries(after.files)) {
    const previous = before.files[file];
    if (previous === undefined) result.push(`${file}: 一覧に足した（${effects} 個）`);
    else if (effects > previous)
      result.push(`${file}: 一覧の値を ${previous} から ${effects} に上げた`);
  }
  return result;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const errors = [];

  let budget;
  try {
    budget = parseBudget(readFileSync(join(options.root, BUDGET), "utf8"));
  } catch (error) {
    console.error(`${BUDGET}: 読めない（${error.message}）`);
    process.exitCode = 1;
    return;
  }
  checkFiles(budget, targetFiles(options.root), errors);

  let base;
  try {
    base = resolveBase(options.root, options.base);
  } catch {
    // CI で落ちたら、比べる相手のコミットまで取ってきているか（checkout の fetch-depth）を見る
    for (const error of errors) console.error(error);
    console.error(`比べる相手のコミット（${options.base}）が見つからない`);
    process.exitCode = 1;
    return;
  }
  let before = null;
  if (base !== null) {
    try {
      before = baseBudget(options.root, base);
    } catch (error) {
      // 比べる相手の一覧が壊れていれば、上げたかを確かめられないので落とす
      errors.push(`比べる相手の ${BUDGET} が読めない（${error.message}）`);
    }
  }
  const raised = before ? raises(before, budget) : [];
  if (raised.length > 0) {
    if (options.allowRaise) {
      for (const line of raised) console.log(`${line}（size-budget-raise のラベルで通す）`);
    } else if (options.base === null) {
      for (const line of raised) console.warn(line);
      console.warn(
        "一覧を上げた。PR では、人間が size-budget-raise のラベルを付けないと CI で落ちる",
      );
    } else {
      for (const line of raised) errors.push(line);
      errors.push("一覧を上げるには、人間が PR に size-budget-raise のラベルを付ける");
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    const compared = base ? `（比べる相手: ${base.slice(0, 12)}）` : "";
    console.log(`部品の $effect の数を確認した${compared}`);
  }
}

main();
