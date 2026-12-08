import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-shape.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-shape.mjs");
const ADMIN = "packages/core/src/admin.ts";
const SHAPE = "packages/core/src/api/shape.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の packages/core/src を写したディレクトリ */
function copied(): string {
  const root = mkdtempSync(join(tmpdir(), "check-shape-"));
  directories.push(root);
  cpSync(join(repository, "packages/core/src"), join(root, "packages/core/src"), {
    recursive: true,
  });
  return root;
}

function check(root?: string) {
  const result = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

/** admin.ts の最後に、空の行に続けて text を足し、text の最初の行の行番号を返す */
function appendToAdmin(root: string, text: string): number {
  const before = readFileSync(join(root, ADMIN), "utf8").split("\n").length;
  appendFileSync(join(root, ADMIN), `\n${text}\n`);
  return before + 1;
}

describe("scripts/check-shape.mjs", () => {
  it("今のリポジトリは通る", () => {
    expect(check()).toEqual({ status: 0, stderr: "" });
  });

  it.each([
    ["関数の宣言", "function record(value: unknown): unknown {", "record"],
    ["前の名前の関数", "function string(value: unknown, field: string): string {", "string"],
    ["unknown を受ける関数の代入", "const list = (value: unknown) => value;", "list"],
    ["型引数のある関数の代入", "const text = <T,>(value: unknown) => value as T;", "text"],
    ["型のない引数の関数の代入", "const count = (value) => value;", "count"],
    [
      "引数を折り返した関数の代入",
      "const time = (\n  value: unknown,\n  what: string,\n): number => 0;",
      "time",
    ],
    [
      "入れ子の型引数のある関数の代入",
      "const nullableList = <T extends Record<string, unknown>>(value: unknown) => value as T;",
      "nullableList",
    ],
    ["ShapeError のクラス", "class ShapeError extends Error {}", "ShapeError"],
    ["名前の末尾が ShapeError の関数", "function previewShapeError() {", "previewShapeError"],
  ])("api/shape.ts の外で%sを定義すると落ちる", (_, line, name) => {
    const root = copied();
    const at = appendToAdmin(root, line);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${ADMIN}:${at}: ${name} を定義している`);
  });

  it.each([
    ["コメントの行", "// 前は function record( を使っていた"],
    [
      "確かめでない、同じ名前の型のある引数の関数の代入",
      "const time = (row: { at: number }) => row.at;",
    ],
    ["shapeChecks から取り出すこと", "const { record: pick } = shapeChecks((what) => what);"],
  ])("%sは通す", (_, line) => {
    const root = copied();
    appendToAdmin(root, line);
    expect(check(root)).toEqual({ status: 0, stderr: "" });
  });

  it("api/shape.ts の中の定義は見ない", () => {
    const root = copied();
    appendFileSync(join(root, SHAPE), "\nfunction record(value: unknown) {\n  return value;\n}\n");
    expect(check(root).status).toBe(0);
  });

  it("ShapeChecks が読めなければ落ちる", () => {
    const root = copied();
    const shape = join(root, SHAPE);
    writeFileSync(
      shape,
      readFileSync(shape, "utf8").replace("export interface ShapeChecks", "interface Checks"),
    );
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ShapeChecks が見つからない");
  });
});
