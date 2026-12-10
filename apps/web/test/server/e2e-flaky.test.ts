import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 画面を通したテストの、やり直しの扱い（playwright.config.ts の retries と failOnFlakyTests）を確かめる。
// 1 回目だけ落ちるテストを、本番の設定（ふだんの設定と速さの予算の設定）をそのまま使って Playwright で流す。
// 設定の testDir・project・webServer だけを、ブラウザも preview も使わないものに差し替える（設定の
// いちばん上の retries と failOnFlakyTests は、本番の設定のものを使う。project ごとの retries は確かめない。
// 本番の設定の project には retries を書かない）。CI では、1 回目に落ちてやり直しで通ったら仕事が落ち、
// 手元ではやり直さずに落ちる
const app = fileURLToPath(new URL("../../", import.meta.url));
const playwright = join(app, "node_modules/.bin/playwright");

type Stats = { expected: number; unexpected: number; flaky: number; skipped: number };

/** 1 回目だけ落ちるテストを、configFile の設定で流す。終了コードと、Playwright の集計を返す */
function runFlaky(configFile: string, ci: boolean): { status: number | null; stats: Stats } {
  // @playwright/test を apps/web の node_modules から読めるように、apps/web の下に置く
  const directory = mkdtempSync(join(app, ".e2e-flaky-"));
  try {
    writeFileSync(
      join(directory, "flaky.spec.ts"),
      [
        'import { expect, test } from "@playwright/test";',
        'test("1 回目だけ落ちる", () => {',
        "  expect(test.info().retry).toBeGreaterThan(0);",
        "});",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(directory, "playwright.config.ts"),
      [
        `import base from ${JSON.stringify(join(app, configFile))};`,
        "export default {",
        "  ...base,",
        `  testDir: ${JSON.stringify(directory)},`,
        '  projects: [{ name: "flaky" }],',
        "  webServer: undefined,",
        '  reporter: [["json"]],',
        "};",
        "",
      ].join("\n"),
    );
    const output = join(directory, "report.json");
    const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: output };
    delete env.CI;
    if (ci) env.CI = "true";
    const result = spawnSync(
      playwright,
      ["test", `--config=${join(directory, "playwright.config.ts")}`],
      // 止まったときに vitest ごと塞がないよう、時間を区切る
      { cwd: app, env, encoding: "utf8", timeout: 50_000 },
    );
    if (!existsSync(output)) {
      throw new Error(
        `Playwright が結果を書かなかった（${result.status}）\n${result.stderr}${result.stdout}`,
      );
    }
    const report = JSON.parse(readFileSync(output, "utf8")) as { stats: Stats };
    return { status: result.status, stats: report.stats };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe.each(["playwright.config.ts", "playwright.performance.config.ts"])("%s", (configFile) => {
  it("CI では、やり直しで通ったテストがあると落ちる", () => {
    const { status, stats } = runFlaky(configFile, true);
    expect(stats).toMatchObject({ expected: 0, unexpected: 0, flaky: 1 });
    expect(status).not.toBe(0);
  }, 60_000);

  it("手元では、やり直さずに落ちる", () => {
    const { status, stats } = runFlaky(configFile, false);
    expect(stats).toMatchObject({ expected: 0, unexpected: 1, flaky: 0 });
    expect(status).not.toBe(0);
  }, 60_000);
});
