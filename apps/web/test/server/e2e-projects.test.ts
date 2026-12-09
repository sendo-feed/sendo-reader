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
 * 決まった番号のポートを使う書き方。ポートの番号を定数か設定の表（port: 4201）に置く、preview か偽の
 * 通知のサーバーかコンテナのサーバー（container-server.ts）を起こす、0 でない番号で待ち受ける
 */
const FIXED_PORT_PATTERNS = [
  /\bconst\s+\w*PORT\s*=\s*\d+/,
  /\bport:\s*[1-9]\d*/,
  /\bstartPreview\(/,
  /\bstartFakeUpdates\(/,
  /\b(?:startServer|spawnServer)\(/,
  /\bnew\s+(?:FrontDoor|ServerPool)\b/,
  /\.listen\(\s*[1-9]/,
];

/** 定数か設定の表に書いた、決まった番号のポート */
function fixedPorts(source: string): number[] {
  return [...source.matchAll(/\b(?:const\s+\w*PORT\s*=|port:)\s*(\d{2,5})\b/g)].map((match) =>
    Number(match[1]),
  );
}

/** 共有の preview（playwright.config.ts の webServer）の番号 */
const SHARED_PREVIEW_PORT = (() => {
  const server = config.webServer;
  if (server === undefined || Array.isArray(server) || server.port === undefined)
    throw new Error("playwright.config.ts の webServer に port がない");
  return server.port;
})();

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

  it("決まった番号のポートは、ファイルの間で重ならず、共有の preview とも重ならない", () => {
    // 1 本ずつ流すのはファイルの中だけで、ほかのファイルとは並ぶ（serial の project の中でも、組が違えば
    // 別の機械）。同じ機械で並ぶ chromium のテストが使う共有の preview とも重ねない
    const owner = new Map<number, string>();
    const clashes: string[] = [];
    for (const file of readdirSync(e2e).filter((name) => name.endsWith(".ts"))) {
      for (const port of new Set(fixedPorts(readFileSync(join(e2e, file), "utf8")))) {
        const other = owner.get(port);
        if (port === SHARED_PREVIEW_PORT) clashes.push(`${file}: ${port}（共有の preview）`);
        else if (other !== undefined) clashes.push(`${file}: ${port}（${other} と同じ）`);
        else owner.set(port, file);
      }
    }
    expect(owner.size).toBeGreaterThan(0);
    expect(clashes).toEqual([]);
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
    ["設定の表に置いた裏のポート", "a: { port: 4201, make },"],
    ["コンテナのサーバーを起こす", "running = await startServer(port, {});"],
    ["表のポートの中継を置く", "const front = new FrontDoor(PORT);"],
  ])("%s書き方を見つける", (_, source) => {
    expect(usesFixedPort(source)).toBe(true);
  });

  it("定数と設定の表から、番号を読む", () => {
    expect(
      fixedPorts("const PORT = 4183;\nconst X = { a: { port: 4201 }, b: { port: 4202 } };"),
    ).toEqual([4183, 4201, 4202]);
  });

  it.each([
    ["空いているポートで待ち受ける", 'sendo.listen(0, "127.0.0.1", resolve);'],
    ["共有の preview を開く", 'await page.goto("http://localhost:4173/");'],
    ["画面の大きさを読む", "const viewport = page.viewportSize();"],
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
