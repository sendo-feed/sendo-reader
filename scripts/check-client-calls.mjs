// 画面の部品が core の窓口（reader.client）を直に呼ぶ箇所が、増えないかを確かめる（窓口の呼び出しのラチェット）。
//
//   node scripts/check-client-calls.mjs [--base <コミット>] [--allow-raise] [--root <ディレクトリ>]
//
// 部品（apps/web/src/components、apps/web/src/routes）は、core の窓口を直に呼ばず、コントローラー
// （apps/web/src/lib/）を通す（#600 の「分けたあとの形」）。部品に処理を置くと、ブラウザーを通さない
// テスト（apps/web/test）で確かめにくいため。今も直に呼んでいる部品は、一覧（scripts/client-call-budget.json）
// に、その部品の今の箇所の数を書く。一覧にない部品は、1 か所も呼ばない。
//
// 対象は、git が追っているか、追っていない（無視していない）ファイルのうち、TARGET_DIRS の中の Svelte の
// 部品（.svelte）と TypeScript（.ts、.tsx、.mts、.cts。.svelte.ts も含む）。数えるのは、窓口に届く書き方：
// `reader.client`、`reader?.client`、`reader!.client`、`(reader as T).client`、`reader["client"]`、
// `useReader().client`、`{ client } = reader`（型の注釈、`$derived(...)` で包むもの、1 段の入れ子も）、
// `const|let|var 名前 (: 型)? = ($derived()? useReader(` の形で `useReader()` の答えを `reader` 以外の名前に
// 入れること（間の空白とコメントも許す）。窓口をコントローラーに渡すだけの箇所も数える（部品が窓口を
// 持たないようにする）。コメントの中に書いたものも数える。`view.reader.client` のように、reader という名前の
// ほかのものも数える（落とす向きなので、名前を変える）。
// 数えないもの（レビューで止める）：`reader.client` を別の名前に入れてから呼ぶこと（入れた 1 か所だけを
// 数える）、部品から部品へ `client={reader.client}` で渡して子で呼ぶこと（親の 1 か所だけを数える）、`reader`
// そのものを別の名前に入れること、上の形でない入れ方（`$derived.by`、あとから代入、import の別名）。
// 決まりと出し方は、$effect の数のラチェット
// （scripts/check-effect-budget.mjs）とそろえる。
//
// 次のとき落とす。
// - 一覧の部品の箇所が、一覧の値より多くなった
// - 一覧の部品の箇所が、一覧の値より少なくなったのに、値を下げていない（下げた分を戻せないようにする）。
//   0 になったら、一覧から消す
// - 一覧にない部品が、窓口を直に呼んでいる
// - 一覧の部品がなくなった（名前を変えた、消した）のに、一覧に残っている
// - 比べる相手（--base）の一覧と比べて、一覧の値を上げたか、一覧に項目を足した。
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

const BUDGET = "scripts/client-call-budget.json";
const TARGET_DIRS = ["apps/web/src/components", "apps/web/src/routes"];
const TARGET = /\.(?:svelte|[cm]?tsx?)$/;
// 名前の間には、JS が通す空白とコメントを許す。コメントは、区切り方が 1 通りしかない書き方にする（ブロックの
// コメントは check-effect-budget.mjs の GAP と同じ。行のコメントは、行の終わりまで読み切る。`////` を途中で
// 区切り直せると、試す組み合わせが指数で増えるため）。省いてよいものを挟んで GAP を 2 つ続けない
const GAP = String.raw`(?:\s|\/\*[^*]*\*+(?:[^*/][^*]*\*+)*\/|\/\/[^\n\r\u2028\u2029]*(?![^\n\r\u2028\u2029]))*`;
// 窓口を持つもの：useReader() が返す reader と、useReader() そのもの（useReader?.() も）
const READER = String.raw`(?:(?<![\w$])reader|(?<![\w$])useReader${GAP}(?:\?\.${GAP})?\(${GAP}\))`;
// 括弧で包んだもの：(reader)、(reader as ReaderState)、(reader!)
const BASE = String.raw`(?:${READER}|\(${GAP}${READER}[^()]*\))(?![\w$])`;
// 後ろに付く ! （reader!.client）
const BANG = `${GAP}(?:!${GAP})?`;
const CLIENT_CALL = new RegExp(
  [
    // reader.client、reader?.client、reader!.client、(reader as T).client、useReader().client
    String.raw`${BASE}${BANG}\??\.${GAP}client(?![\w$])`,
    // reader["client"]、reader?.["client"]
    String.raw`${BASE}${BANG}(?:\?\.${GAP})?\[${GAP}(["'\x60])client\1${GAP}\]`,
    // useReader() の答えを reader 以外の名前に入れる（const state = useReader()）。入れた名前からの
    // 呼び出しは数えられないので、入れたところを数える
    String.raw`(?<![\w$.])(?:const|let|var)(?![\w$])${GAP}(?!reader(?![\w$]))[\w$]+${GAP}(?::[^=;]*)?=${GAP}(?:\$derived${GAP}\(${GAP})?useReader${GAP}(?:\?\.${GAP})?\(`,
  ].join("|"),
  "g",
);
// 分割代入：const { client } = reader、const { client: c, a: { b } }: T = $derived(useReader())。
// 中括弧の中は 1 段の入れ子まで見て、外側の段に client の項目があるものだけを数える
const DESTRUCTURE = new RegExp(
  String.raw`\{((?:[^{}]|\{[^{}]*\})*)\}${GAP}(?::[^=;{}]*)?=${GAP}(?:\$derived${GAP}\(${GAP})?${BASE}`,
  "g",
);
const CLIENT_KEY = /(?:^|,)\s*client\s*(?:[:,=]|$)/;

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
  if (!budget || typeof budget !== "object") throw new Error("一覧は、files を持つ対応にする");
  if (!budget.files || typeof budget.files !== "object" || Array.isArray(budget.files)) {
    throw new Error("files は、部品の名前から、窓口を直に呼ぶ箇所の数への対応にする");
  }
  for (const [file, calls] of Object.entries(budget.files)) {
    // 呼ばない部品は一覧に載せない（載せると、あとで呼び始めても落ちない）
    if (!Number.isInteger(calls) || calls <= 0) {
      throw new Error(`files の ${file} の値は正の整数にする`);
    }
  }
  return budget;
}

function countClientCalls(text) {
  let count = text.match(CLIENT_CALL)?.length ?? 0;
  for (const match of text.matchAll(DESTRUCTURE)) {
    // 入れ子の中括弧の中身は、外側の項目ではないので除く
    const keys = (match[1] ?? "").replace(/\{[^{}]*\}/g, "{}");
    if (CLIENT_KEY.test(keys)) count += 1;
  }
  return count;
}

// 対象の部品と、窓口を直に呼ぶ箇所の数。消したのにまだ追っているファイル（作業ツリーにないもの）は除く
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
    result.set(file, countClientCalls(readFileSync(path, "utf8")));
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
    const calls = files.get(file);
    if (calls === undefined) {
      errors.push(
        `${file}: 部品がない（名前を変えたか消した）。${BUDGET} から消す（新しい名前で足すには size-budget-raise のラベルが要る）`,
      );
    } else if (calls > allowed) {
      errors.push(
        `${file}: core の窓口（reader.client）を直に呼ぶ箇所が ${calls} か所で、一覧の値（${allowed} か所）を超えた。コントローラー（apps/web/src/lib/）を通す`,
      );
    } else if (calls === 0) {
      errors.push(
        `${file}: core の窓口（reader.client）を直に呼ばなくなったので、${BUDGET} から消す`,
      );
    } else if (calls < allowed) {
      errors.push(
        `${file}: core の窓口（reader.client）を直に呼ぶ箇所が ${calls} か所に減ったので、${BUDGET} の値を ${allowed} から ${calls} に下げる`,
      );
    }
  }
  for (const [file, calls] of files) {
    if (Object.hasOwn(budget.files, file)) continue;
    if (calls > 0) {
      errors.push(
        `${file}: core の窓口（reader.client）を直に呼んでいる（${calls} か所）。コントローラー（apps/web/src/lib/）を通す`,
      );
    }
  }
}

// 比べる相手の一覧より上げたこと
function raises(before, after) {
  const result = [];
  for (const [file, calls] of Object.entries(after.files)) {
    const previous = before.files[file];
    if (previous === undefined) result.push(`${file}: 一覧に足した（${calls} か所）`);
    else if (calls > previous)
      result.push(`${file}: 一覧の値を ${previous} から ${calls} に上げた`);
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
    console.log(`部品から core の窓口を直に呼ぶ箇所を確認した${compared}`);
  }
}

main();
