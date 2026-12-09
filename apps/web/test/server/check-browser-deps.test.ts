import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-browser-deps.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-browser-deps.mjs");
const WORKFLOWS = ".github/workflows";
const CI = `${WORKFLOWS}/ci.yml`;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の .github/workflows を写したディレクトリ */
function copied(): string {
  const root = mkdtempSync(join(tmpdir(), "check-browser-deps-"));
  directories.push(root);
  cpSync(join(repository, WORKFLOWS), join(root, WORKFLOWS), { recursive: true });
  return root;
}

function check(root?: string) {
  const result = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

/** ファイルの中の from を to に置き換え、置き換えた行の行番号を返す（from はちょうど 1 つあること） */
function replace(root: string, file: string, from: string, to: string): number {
  const path = join(root, file);
  const text = readFileSync(path, "utf8");
  const index = text.indexOf(from);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(from, index + 1)).toBe(-1);
  writeFileSync(path, text.replace(from, to));
  return text.slice(0, index).split("\n").length;
}

const E2E_INSTALL = "pnpm --filter @sendo-reader/web exec playwright install chromium";
const STATIC_INSTALL = "pnpm --filter @sendo-reader/core exec playwright install chromium";

describe("scripts/check-browser-deps.mjs", () => {
  it("今のリポジトリは通る", () => {
    expect(check()).toEqual({ status: 0, stderr: "" });
  });

  it.each([
    [
      "e2e の仕事の install に --with-deps を戻す",
      E2E_INSTALL,
      "pnpm --filter @sendo-reader/web exec playwright install --with-deps chromium",
    ],
    [
      "Lint and unit tests の仕事の install に --with-deps を戻す",
      STATIC_INSTALL,
      "pnpm --filter @sendo-reader/core exec playwright install --with-deps chromium",
    ],
    [
      "install-deps で別に入れる",
      E2E_INSTALL,
      `pnpm --filter @sendo-reader/web exec playwright install-deps chromium && ${E2E_INSTALL}`,
    ],
  ])("%s と、ファイルと行を挙げて落ちる", (_, from, to) => {
    const root = copied();
    expect(check(root).status).toBe(0);
    const line = replace(root, CI, from, to);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${CI}:${line}: ブラウザのライブラリを apt で入れる指定`);
  });

  it("ほかのワークフロー（.yaml）やコメントの行に書いても落ちる", () => {
    const root = copied();
    writeFileSync(
      join(root, WORKFLOWS, "other.yaml"),
      "jobs:\n  a:\n    steps:\n      # playwright install --with-deps で入れる\n      - run: echo\n",
    );
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${WORKFLOWS}/other.yaml:4:`);
  });

  it("語の途中で続く似た名前（--with-depsx、install-depsx）では落ちない", () => {
    const root = copied();
    writeFileSync(
      join(root, WORKFLOWS, "other.yml"),
      "jobs:\n  a:\n    steps:\n      - run: echo --with-depsx install-depsx\n",
    );
    expect(check(root)).toEqual({ status: 0, stderr: "" });
  });

  it("ワークフローのディレクトリがないか、空なら落ちる", () => {
    const root = mkdtempSync(join(tmpdir(), "check-browser-deps-"));
    directories.push(root);
    expect(check(root).status).toBe(1);
    expect(check(root).stderr).toContain("ワークフローのディレクトリがない");
    mkdirSync(join(root, WORKFLOWS), { recursive: true });
    writeFileSync(join(root, WORKFLOWS, "README.md"), "ワークフローではない\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ワークフローが 1 つもない");
  });
});
