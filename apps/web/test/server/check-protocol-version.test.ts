import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-protocol-version.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-protocol-version.mjs");
const PROTOCOL = "packages/core/src/web/protocol.ts";
const RECORD = "scripts/protocol-methods.json";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const source = readFileSync(join(repository, PROTOCOL), "utf8");
const version = Number(/export const PROTOCOL_VERSION = (\d+);/.exec(source)?.[1]);

/** 今の protocol.ts に置き換えを当て、今の記録と一緒に写したディレクトリ */
function changed(...replacements: [string, string][]): string {
  let text = source;
  for (const [before, after] of replacements) {
    expect(text).toContain(before);
    text = text.replace(before, after);
  }
  const root = mkdtempSync(join(tmpdir(), "check-protocol-version-"));
  directories.push(root);
  mkdirSync(join(root, "packages/core/src/web"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, PROTOCOL), text);
  writeFileSync(join(root, RECORD), readFileSync(join(repository, RECORD)));
  return root;
}

function check(root?: string, write = false) {
  const args = [script, ...(write ? ["--write"] : []), ...(root ? ["--root", root] : [])];
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { status: result.status, stderr: result.stderr };
}

const BUMP: [string, string] = [
  `export const PROTOCOL_VERSION = ${version};`,
  `export const PROTOCOL_VERSION = ${version + 1};`,
];
const ADD_READER_METHOD: [string, string] = [
  'export const READER_METHODS = [\n  "isSignedIn",',
  'export const READER_METHODS = [\n  "newMethod",\n  "isSignedIn",',
];
const ADD_WRITE_METHOD: [string, string] = [
  'export const WRITE_METHODS = new Set<Method>([\n  "savePage",',
  'export const WRITE_METHODS = new Set<Method>([\n  "newMethod",\n  "savePage",',
];

describe("scripts/check-protocol-version.mjs", () => {
  it("今のリポジトリは通る", () => {
    expect(check()).toMatchObject({ status: 0, stderr: "" });
  });

  it("一覧の並びを変えただけなら通る", () => {
    const root = changed([
      '  "recordArticleView",\n  "recordLinkOpen",',
      '  "recordLinkOpen",\n  "recordArticleView",',
    ]);
    expect(check(root).status).toBe(0);
  });

  it.each([
    ["READER_METHODS にメソッドを足す", ADD_READER_METHOD],
    ["WRITE_METHODS にメソッドを足す", ADD_WRITE_METHOD],
    ["READER_METHODS からメソッドを消す", ['  "recordLinkOpen",\n', ""] as [string, string]],
  ])("%s：版を上げないと落ち、記録でも隠せない。上げて記録を書き直すと通る", (_name, change) => {
    const root = changed(change);
    const notBumped = check(root);
    expect(notBumped.status).toBe(1);
    expect(notBumped.stderr).toContain(`PROTOCOL_VERSION が ${version} のまま`);
    // 上げずに記録を書き直そうとしても、書かずに落ちる
    expect(check(root, true).status).toBe(1);
    expect(check(root).status).toBe(1);

    const bumped = changed(change, BUMP);
    // 上げても、記録が古いままだと落ちる（上げた版のまま次に一覧を変えたのを見逃さないため）
    expect(check(bumped).stderr).toContain("--write で記録を書き直す");
    expect(check(bumped, true).status).toBe(0);
    expect(check(bumped)).toMatchObject({ status: 0, stderr: "" });
  });

  it("版を下げると、記録を書き直そうとしても落ちる", () => {
    const root = changed([
      `export const PROTOCOL_VERSION = ${version};`,
      `export const PROTOCOL_VERSION = ${version - 1};`,
    ]);
    expect(check(root).stderr).toContain("版は下げない");
    expect(check(root, true).status).toBe(1);
  });

  it("一覧を変えずに版だけ上げたときも、記録を書き直すまで落ちる", () => {
    const root = changed(BUMP);
    expect(check(root).status).toBe(1);
    expect(check(root, true).status).toBe(0);
    expect(check(root).status).toBe(0);
  });

  it("一覧を文字列のリテラルのほかで書くと落ちる", () => {
    const root = changed([
      'export const READER_METHODS = [\n  "isSignedIn",',
      'const EXTRA = "x";\nexport const READER_METHODS = [\n  EXTRA,\n  "isSignedIn",',
    ]);
    expect(check(root).stderr).toContain("文字列のリテラルだけ");
  });
});
