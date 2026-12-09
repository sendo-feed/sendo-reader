import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/e2e-test-list.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）。
// 一覧から CI と同じ道で組の一覧を作り、Playwright 自身に --test-list を当てさせて、どのテストもちょうど
// 1 つの組で動くことを、組の数を変えて確かめる。本物の e2e の一覧と、かたまりになるテストを入れた小さな
// 一式（一時ディレクトリに作る）の両方で確かめる。配り方と境界は、作った一覧の JSON で確かめる
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const app = join(repository, "apps/web");
const script = join(repository, "scripts/e2e-test-list.mjs");
const playwright = join(app, "node_modules/.bin/playwright");

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), "e2e-test-list-"));
  directories.push(directory);
  return directory;
}

function run(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

type Report = { suites: Suite[] };
type Suite = { title: string; specs?: Spec[]; suites?: Suite[] };
type Spec = { title: string; id: string; file: string; tests: { projectName: string }[] };

/**
 * CI と同じく、apps/web で一覧を JSON に書き出す。config を渡せばその設定で（小さな一式）、testList を
 * 渡せばその一覧に当たるテストだけ
 */
function listTests(
  output: string,
  options: { config?: string | undefined; testList?: string } = {},
): Report {
  const args = ["test", "--list", "--reporter=json"];
  if (options.config) args.push(`--config=${options.config}`);
  if (options.testList) args.push(`--test-list=${options.testList}`);
  execFileSync(playwright, args, {
    cwd: app,
    // 一時ディレクトリの小さな一式からも @playwright/test を読めるようにする
    env: {
      ...process.env,
      PLAYWRIGHT_JSON_OUTPUT_FILE: output,
      NODE_PATH: join(app, "node_modules"),
    },
    stdio: "ignore",
  });
  return JSON.parse(readFileSync(output, "utf8"));
}

function ids(report: Report): string[] {
  const result: string[] = [];
  const visit = (suite: Suite) => {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests) result.push(`${test.projectName} ${spec.id}`);
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of report.suites) visit(suite);
  return result;
}

/**
 * 一覧を作り、total の組に配って、組ごとに Playwright が当てたテストを返す。組を合わせると全部のテストで、
 * 重なりがないことを確かめる
 */
function splitWithPlaywright(
  total: number,
  config?: string,
): { all: string[]; shards: string[][] } {
  const directory = temporary();
  const list = join(directory, "all.json");
  const all = ids(listTests(list, { config }));
  expect(all.length).toBeGreaterThan(0);
  const shards = Array.from({ length: total }, (_, index) => {
    const result = run([list, `${index + 1}/${total}`]);
    expect(result.status, result.stderr).toBe(0);
    const testList = join(directory, `shard-${index + 1}.txt`);
    writeFileSync(testList, result.stdout);
    return ids(listTests(join(directory, `shard-${index + 1}.json`), { config, testList }));
  });
  const union = shards.flat();
  expect(new Set(union).size).toBe(union.length);
  expect([...union].sort()).toEqual([...all].sort());
  return { all, shards };
}

const spec = (file: string, title: string, id = `${file}-${title}`): Spec => ({
  title,
  id,
  file,
  tests: [{ projectName: "chromium" }],
});

/** 作った一覧の JSON を書き、組ごとの行を返す */
function split(report: Report, total: number): string[][] {
  const file = join(temporary(), "list.json");
  writeFileSync(file, JSON.stringify(report));
  return Array.from({ length: total }, (_, index) => {
    const result = run([file, `${index + 1}/${total}`]);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.split("\n").filter(Boolean);
  });
}

/** CI の e2e の仕事の組の一覧（.github/workflows/ci.yml の matrix の shard） */
function ciShards(): number[] {
  const workflow = readFileSync(join(repository, ".github/workflows/ci.yml"), "utf8");
  const match = /^ {8}shard: \[([\d, ]+)\]$/m.exec(workflow);
  if (!match?.[1]) throw new Error("ci.yml に e2e の組の一覧（shard: [...]）がない");
  return match[1].split(",").map((value) => Number(value.trim()));
}

describe("本物の e2e の一覧", () => {
  it("CI の組の一覧は、1 から組の数まで重ならずに並ぶ（組の数は strategy.job-total で読むため）", () => {
    const shards = ciShards();
    expect(shards).toEqual(shards.map((_, index) => index + 1));
  });

  it("CI の組の数に配ると、合わせて全部のテストで、どのテストもちょうど 1 つの組で動き、組の数はそろう", () => {
    const { all, shards } = splitWithPlaywright(ciShards().length);
    // 1 本ずつ流す project（playwright.config.ts の serial）のテストも、組に配る
    expect(all.some((id) => id.startsWith("serial "))).toBe(true);
    expect(all.some((id) => id.startsWith("chromium "))).toBe(true);
    const sizes = shards.map((tests) => tests.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  }, 120_000);
});

describe("かたまりになるテストを入れた一式", () => {
  // テスト「A」と、describe「A」の中のテスト（1 行が両方に当たる）、名前のない describe、別のファイルの
  // 同じタイトル、入れ子の describe
  const SPECS: Record<string, string> = {
    "a.spec.js": `const { test } = require("@playwright/test");
test("A", () => {});
test.describe("A", () => { test("B", () => {}); });
test.describe(() => { test("名前のない describe の中", () => {}); });
test("C", () => {});
`,
    "b.spec.js": `const { test } = require("@playwright/test");
test("C", () => {});
test.describe("外", () => { test.describe("中", () => { test("D", () => {}); }); });
`,
  };

  function project(config = 'module.exports = { testDir: "." };\n'): string {
    const directory = temporary();
    for (const [file, source] of Object.entries(SPECS))
      writeFileSync(join(directory, file), source);
    const path = join(directory, "playwright.config.js");
    writeFileSync(path, config);
    return path;
  }

  // 1 組、ふだんの 4 組、テストの数（6 本）より多い組
  it.each([1, 4, 8])(
    "%i 組に配っても、どのテストもちょうど 1 つの組で動く",
    (total) => {
      const { all, shards } = splitWithPlaywright(total, project());
      expect(all).toHaveLength(6);
      // テストより多い組は、空の組ができる
      if (total > all.length)
        expect(shards.filter((tests) => tests.length === 0).length).toBeGreaterThan(0);
    },
    120_000,
  );

  // playwright.config.ts と同じく、ファイルで project を分ける（1 本ずつ流す project の行は [serial] で書く）
  it.each([1, 4])(
    "ファイルで project を分けても、%i 組に配ってどのテストもちょうど 1 つの組で動く",
    (total) => {
      const config = `module.exports = {
  testDir: ".",
  projects: [
    { name: "chromium", testIgnore: "**/b.spec.js" },
    { name: "serial", testMatch: "**/b.spec.js", workers: 1 },
  ],
};
`;
      const { all, shards } = splitWithPlaywright(total, project(config));
      expect(all).toHaveLength(6);
      expect(all.filter((id) => id.startsWith("serial "))).toHaveLength(2);
      if (total === 4) expect(shards.every((tests) => tests.length > 0)).toBe(true);
    },
    120_000,
  );
});

describe("組への配り方", () => {
  it("一覧の順に 1 本ずつ配るので、1 つのファイルのテストが組に散る", () => {
    const report: Report = {
      suites: [
        { title: "a.spec.ts", specs: ["1", "2", "3", "4"].map((t) => spec("a.spec.ts", t)) },
        { title: "b.spec.ts", specs: ["1", "2"].map((t) => spec("b.spec.ts", t)) },
      ],
    };
    expect(split(report, 2)).toEqual([
      ["[chromium] › a.spec.ts › 1", "[chromium] › a.spec.ts › 3", "[chromium] › b.spec.ts › 1"],
      ["[chromium] › a.spec.ts › 2", "[chromium] › a.spec.ts › 4", "[chromium] › b.spec.ts › 2"],
    ]);
  });

  it("describe の中のテストは、describe のタイトルも並べる", () => {
    const report: Report = {
      suites: [
        {
          title: "a.spec.ts",
          suites: [{ title: "外", suites: [{ title: "中", specs: [spec("a.spec.ts", "t")] }] }],
        },
      ],
    };
    expect(split(report, 1)).toEqual([["[chromium] › a.spec.ts › 外 › 中 › t"]]);
  });

  it("同じファイルの同じタイトルのテストは、1 行が両方に当たるので、同じ組に 1 行だけ入れる", () => {
    const report: Report = {
      suites: [
        {
          title: "a.spec.ts",
          specs: [
            spec("a.spec.ts", "同じ", "x1"),
            spec("a.spec.ts", "同じ", "x2"),
            spec("a.spec.ts", "別"),
          ],
        },
      ],
    };
    expect(split(report, 2)).toEqual([
      ["[chromium] › a.spec.ts › 同じ"],
      ["[chromium] › a.spec.ts › 別"],
    ]);
  });

  it("あるテストのタイトルの並びが、ほかのテストの並びの先頭と一致したら、同じ組に入れる", () => {
    const report: Report = {
      suites: [
        {
          title: "a.spec.ts",
          specs: [spec("a.spec.ts", "A")],
          suites: [{ title: "A", specs: [spec("a.spec.ts", "B")] }],
        },
        { title: "b.spec.ts", specs: [spec("b.spec.ts", "C")] },
      ],
    };
    expect(split(report, 2)).toEqual([
      ["[chromium] › a.spec.ts › A", "[chromium] › a.spec.ts › A › B"],
      ["[chromium] › b.spec.ts › C"],
    ]);
  });

  it("名前のない describe は、タイトルの並びに入れない（Playwright と同じ）", () => {
    const report: Report = {
      suites: [{ title: "a.spec.ts", suites: [{ title: "", specs: [spec("a.spec.ts", "t")] }] }],
    };
    expect(split(report, 1)).toEqual([["[chromium] › a.spec.ts › t"]]);
  });

  it("別のファイルの同じタイトルは、別の組に配ってよい", () => {
    const report: Report = {
      suites: [
        { title: "a.spec.ts", specs: [spec("a.spec.ts", "同じ")] },
        { title: "b.spec.ts", specs: [spec("b.spec.ts", "同じ")] },
      ],
    };
    expect(split(report, 2)).toEqual([
      ["[chromium] › a.spec.ts › 同じ"],
      ["[chromium] › b.spec.ts › 同じ"],
    ]);
  });

  it("組の数がテストより多ければ、余った組は空にする", () => {
    const report: Report = { suites: [{ title: "a.spec.ts", specs: [spec("a.spec.ts", "1")] }] };
    expect(split(report, 2)).toEqual([["[chromium] › a.spec.ts › 1"], []]);
  });
});

describe("落とすとき", () => {
  function write(report: unknown): string {
    const file = join(temporary(), "list.json");
    writeFileSync(file, JSON.stringify(report));
    return file;
  }

  it.each([
    ["空", ""],
    ["区切りの文字", "a › b"],
    ["改行", "a\nb"],
    ["前の空白", " a"],
    ["後ろの空白", "a "],
  ])("--test-list で当てられないタイトル（%s）は、書き出さずに落とす", (_, title) => {
    const file = write({ suites: [{ title: "a.spec.ts", specs: [spec("a.spec.ts", title)] }] });
    const result = run([file, "1/1"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("当てられないタイトル");
  });

  it("テストがなければ落とす", () => {
    const result = run([write({ suites: [] }), "1/4"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  it.each([["0/4"], ["5/4"], ["4/4/4"], ["1/0"], ["x/4"], [""]])(
    "組の書き方が違えば（%s）、使い方を出して落とす",
    (shard) => {
      const result = run([write({ suites: [] }), shard]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("使い方");
    },
  );

  it("組の境界（4/4）は受ける", () => {
    const file = write({ suites: [{ title: "a.spec.ts", specs: [spec("a.spec.ts", "1")] }] });
    expect(run([file, "4/4"]).status).toBe(0);
  });
});
