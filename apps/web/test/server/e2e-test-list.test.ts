import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/e2e-test-list.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）。
// 本物の e2e の一覧から CI と同じ道で組の一覧を作り、Playwright 自身に --test-list を当てさせて、
// どのテストもちょうど 1 つの組で動くことを確かめる。かたまりにする場合と境界は、作った一覧の JSON で確かめる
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

/** CI と同じく、apps/web で一覧を JSON に書き出す。testList を渡せば、その一覧に当たるテストだけ */
function listTests(directory: string, name: string, testList?: string): Report {
  const output = join(directory, name);
  execFileSync(
    playwright,
    ["test", "--list", "--reporter=json", ...(testList ? [`--test-list=${testList}`] : [])],
    { cwd: app, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: output }, stdio: "ignore" },
  );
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

describe("本物の e2e の一覧", () => {
  it("4 つの組を合わせると全部のテストで、どのテストもちょうど 1 つの組で動き、組の数はそろう", () => {
    const directory = temporary();
    const all = ids(listTests(directory, "all.json"));
    expect(all.length).toBeGreaterThan(0);
    const shards = [1, 2, 3, 4].map((shard) => {
      const result = run([join(directory, "all.json"), `${shard}/4`]);
      expect(result.status, result.stderr).toBe(0);
      const testList = join(directory, `shard-${shard}.txt`);
      writeFileSync(testList, result.stdout);
      return ids(listTests(directory, `shard-${shard}.json`, testList));
    });
    const union = shards.flat();
    expect(new Set(union).size).toBe(union.length);
    expect([...union].sort()).toEqual([...all].sort());
    const sizes = shards.map((tests) => tests.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  }, 120_000);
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
