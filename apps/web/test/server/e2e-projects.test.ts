import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config, { PERFORMANCE_FILE, SERIAL_FILES } from "../../playwright.config";
import performance from "../../playwright.performance.config";

// 画面を通したテストの project の分け方（playwright.config.ts の先頭のコメント）を確かめる。決まった番号の
// ポートを使う e2e のファイルを、1 本ずつ流す一覧（SERIAL_FILES）に入れずに足すと、ここで落ちる
const app = fileURLToPath(new URL("../../", import.meta.url));
const e2e = join(app, "e2e");
const playwright = join(app, "node_modules/.bin/playwright");

type Suite = {
  file?: string;
  specs?: { file: string; tests: { projectName: string }[] }[];
  suites?: Suite[];
};

/** Playwright が一覧（--list）で、ファイルごとにどの project に入れたか */
function projectsByFile(configFile?: string): Map<string, Set<string>> {
  const directory = mkdtempSync(join(tmpdir(), "e2e-projects-"));
  try {
    const output = join(directory, "list.json");
    const args = ["test", "--list", "--reporter=json"];
    if (configFile) args.push(`--config=${configFile}`);
    execFileSync(playwright, args, {
      cwd: app,
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: output },
      stdio: "ignore",
    });
    const result = new Map<string, Set<string>>();
    const visit = (suite: Suite) => {
      for (const spec of suite.specs ?? []) {
        const projects = result.get(spec.file) ?? new Set();
        for (const test of spec.tests) projects.add(test.projectName);
        result.set(spec.file, projects);
      }
      for (const child of suite.suites ?? []) visit(child);
    };
    for (const suite of (JSON.parse(readFileSync(output, "utf8")) as { suites: Suite[] }).suites)
      visit(suite);
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * 決まった番号のポートを使う書き方。ポートの番号を定数に置く、preview か偽の通知のサーバーを起こす、
 * 0 でない番号で待ち受ける
 */
const FIXED_PORT_PATTERNS = [
  /\bconst\s+\w*PORT\s*=\s*\d+/,
  /\bstartPreview\(/,
  /\bstartFakeUpdates\(/,
  /\.listen\(\s*[1-9]/,
];

function usesFixedPort(source: string): boolean {
  return FIXED_PORT_PATTERNS.some((pattern) => pattern.test(source));
}

const specFiles = () => readdirSync(e2e).filter((file) => file.endsWith(".spec.ts"));

describe("1 本ずつ流すファイル", () => {
  it("決まった番号のポートを使うファイルは、どれも SERIAL_FILES にある", () => {
    const fixed = specFiles().filter((file) =>
      usesFixedPort(readFileSync(join(e2e, file), "utf8")),
    );
    expect(fixed.length).toBeGreaterThan(0);
    expect(fixed.filter((file) => !SERIAL_FILES.includes(file))).toEqual([]);
  });

  it("SERIAL_FILES のファイルは、どれもある", () => {
    expect(SERIAL_FILES.filter((file) => !specFiles().includes(file))).toEqual([]);
  });

  it.each([
    ["ポートの定数", "const PORT = 4199;"],
    ["名前の付いたポートの定数", "const UPDATES_PORT = 8799;"],
    ["preview を起こす", "preview = await startPreview(PORT, {});"],
    ["偽の通知のサーバーを起こす", "updates = await startFakeUpdates(UPDATES_PORT);"],
    ["決まった番号で待ち受ける", 'server.listen(4199, "127.0.0.1");'],
  ])("%s書き方を見つける", (_, source) => {
    expect(usesFixedPort(source)).toBe(true);
  });

  it.each([
    ["空いているポートで待ち受ける", 'sendo.listen(0, "127.0.0.1", resolve);'],
    ["共有の preview を開く", 'await page.goto("http://localhost:4173/");'],
  ])("%sのは、1 本ずつ流さなくてよい", (_, source) => {
    expect(usesFixedPort(source)).toBe(false);
  });
});

describe("project", () => {
  it("ふだんの設定は 2 本ずつ並べ、serial の project だけ 1 本ずつ流す", () => {
    expect(config.workers).toBe(2);
    expect(config.fullyParallel).toBe(true);
    expect(config.projects?.map((project) => [project.name, project.workers])).toEqual([
      ["serial", 1],
      ["chromium", undefined],
    ]);
  });

  it("一覧では、SERIAL_FILES は serial に、ほかは chromium に入り、速さの予算のテストは入らない", () => {
    const listed = projectsByFile();
    const expected = specFiles()
      .filter((file) => file !== PERFORMANCE_FILE)
      .map((file) => [file, [SERIAL_FILES.includes(file) ? "serial" : "chromium"]]);
    expect([...listed].map(([file, projects]) => [file, [...projects]]).sort()).toEqual(
      expected.sort(),
    );
  }, 60_000);

  it("速さの予算のテストは、別の設定で、ほかのテストと並べずに 1 本ずつ流す", () => {
    expect(performance.workers).toBe(1);
    expect([...projectsByFile("playwright.performance.config.ts")]).toEqual([
      [PERFORMANCE_FILE, new Set(["performance"])],
    ]);
  }, 60_000);
});
