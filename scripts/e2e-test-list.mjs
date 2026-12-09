// 画面を通したテスト（apps/web/e2e）を、1 本ずつ順に組へ配り、1 つの組で流すテストの一覧
// （playwright test --test-list の書式）を書き出す。
//
//   node scripts/e2e-test-list.mjs <一覧の JSON> <組>/<組の数>
//
// <一覧の JSON> は、apps/web で `playwright test --list --reporter=json` が書き出したもの
// （PLAYWRIGHT_JSON_OUTPUT_FILE で場所を決める）。書き出した一覧は標準出力に出す。CI の e2e の仕事が、
// 仕事ごとにこれを作って `pnpm e2e --test-list=<一覧>` で流す（.github/workflows/ci.yml）。組の数は CI の
// e2e の仕事の matrix の一覧だけで決め、ここには持たない。
//
// --shard を使わないのは、--shard がテストをファイル名の順のまま数で前から区切り、重いファイル
// （app-update.spec.ts など）が 1 つの組にまとまって、組の長さがそろわないため。ここでは、一覧の順に
// i 番目のテストを i mod <組の数> の組に配るので、1 つのファイルのテストが組に散る。一覧は毎回作るので、
// テストを足しても手で直さずに、どれかの組で動く。
//
// Playwright は --test-list の 1 行を、プロジェクトとファイルが同じで、行のタイトルの並びがテストの
// タイトルの並びの先頭と一致するテストすべてに当てる（Playwright 1.65 の loadTestList）。同じタイトルの
// テストや、あるテストのタイトルの並びがほかのテストの並びの先頭と一致するテストは、1 行が 2 本に当たる。
// それらを別の組に配ると 2 つの組で動くので、同じ組に入るように 1 つのかたまりにしてから配る。
// 配ったあとに、同じ当て方で、どのテストもちょうど 1 つの組に当たることを確かめ、外れたら落とす。
//
// 1 行は「›」で区切り、前後の空白を落として読まれるので、タイトルに「›」や改行を含むテストと、前後に
// 空白のあるタイトル、空のタイトルは、正しく当てられない。そのときは書き出さずに落とす（タイトルを直す）。
//
// CI では依存を入れたあとに動かすが、読み込むのは Node の組み込みだけにする。
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SEPARATOR = "›";

/** 一覧の JSON から、テストを一覧の順に取り出す（{ project, file, titles }） */
export function collectTests(report) {
  const tests = [];
  const visit = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        tests.push({ project: test.projectName, file: spec.file, titles: [...titles, spec.title] });
      }
    }
    // 名前のない describe は、Playwright のタイトルの並びに入らない（Suite.titlePath が飛ばす）
    for (const child of suite.suites ?? [])
      visit(child, child.title === "" ? titles : [...titles, child.title]);
  };
  // いちばん外の suite はファイル（タイトルはファイルの名前）なので、タイトルの並びに入れない
  for (const file of report.suites ?? []) visit(file, []);
  return tests;
}

function checkTitles(test) {
  for (const title of test.titles) {
    if (
      title === "" ||
      title.includes(SEPARATOR) ||
      /[\r\n]/.test(title) ||
      title !== title.trim()
    ) {
      throw new Error(
        `--test-list で当てられないタイトル（空、「${SEPARATOR}」、改行、前後の空白を含む）: ${test.file} › ${test.titles.join(" › ")}`,
      );
    }
  }
}

export const lineOf = (test) =>
  [`[${test.project}]`, test.file, ...test.titles].join(` ${SEPARATOR} `);

/** Playwright と同じ当て方：行（line のテスト）が test に当たるか */
function matches(line, test) {
  return (
    line.project === test.project &&
    line.file === test.file &&
    line.titles.length <= test.titles.length &&
    line.titles.every((title, index) => test.titles[index] === title)
  );
}

/** 組ごとに流すテストの行。組は 1 から数える */
export function splitTests(tests, total) {
  for (const test of tests) checkTitles(test);
  // 1 行が 2 本以上に当たるテストを、1 つのかたまりにする（union-find）
  const parent = tests.map((_, index) => index);
  const root = (index) => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const byFile = new Map();
  tests.forEach((test, index) => {
    const key = `${test.project}\n${test.file}`;
    byFile.set(key, [...(byFile.get(key) ?? []), index]);
  });
  for (const indexes of byFile.values()) {
    for (const a of indexes) {
      for (const b of indexes) {
        if (a !== b && matches(tests[a], tests[b])) parent[root(b)] = root(a);
      }
    }
  }
  // かたまりを、一覧で最初に出た順に、組へ順に配る
  const shardOf = new Map();
  const shards = Array.from({ length: total }, () => []);
  tests.forEach((test, index) => {
    const group = root(index);
    if (!shardOf.has(group)) shardOf.set(group, shardOf.size % total);
    const lines = shards[shardOf.get(group)];
    const line = lineOf(test);
    if (!lines.includes(line)) lines.push(line);
  });
  verify(tests, shards, byFile, (index) => shardOf.get(root(index)));
  return shards;
}

/**
 * どのテストも、ちょうど 1 つの組（配った組）の行に当たることを確かめる。行が当たりうるのは同じファイルの
 * テストだけなので、ファイルの中で比べる（組の数によらない）
 */
function verify(tests, shards, byFile, expectedShard) {
  const shardsOfLine = new Map();
  shards.forEach((lines, shard) => {
    for (const line of lines) shardsOfLine.set(line, [...(shardsOfLine.get(line) ?? []), shard]);
  });
  for (const indexes of byFile.values()) {
    for (const index of indexes) {
      const hit = new Set();
      for (const other of indexes) {
        if (!matches(tests[other], tests[index])) continue;
        for (const shard of shardsOfLine.get(lineOf(tests[other])) ?? []) hit.add(shard);
      }
      if (hit.size !== 1 || !hit.has(expectedShard(index))) {
        throw new Error(`テストが 1 つの組に当たらない（${hit.size} 組）: ${lineOf(tests[index])}`);
      }
    }
  }
}

function parseShard(value) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? "");
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  return current <= total ? { current, total } : null;
}

function main(argv) {
  const [file, shardArg, ...rest] = argv;
  const shard = parseShard(shardArg);
  if (!file || !shard || rest.length > 0) {
    console.error("使い方: node scripts/e2e-test-list.mjs <一覧の JSON> <組>/<組の数>");
    process.exit(2);
  }
  const tests = collectTests(JSON.parse(readFileSync(file, "utf8")));
  if (tests.length === 0) {
    console.error(`テストがない: ${file}`);
    process.exit(1);
  }
  const lines = splitTests(tests, shard.total)[shard.current - 1];
  process.stdout.write(lines.length > 0 ? `${lines.join("\n")}\n` : "");
  console.error(
    `e2e: ${tests.length} 本のうち、組 ${shard.current}/${shard.total} に ${lines.length} 行`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
