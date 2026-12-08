import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-reader-state.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-reader-state.mjs");
const CONTENT = "packages/core/src/reader/content.ts";
const CONTEXT = "packages/core/src/reader/context.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の packages/core/src と、型の検査に使う tsconfig を写したディレクトリ */
function copied(): string {
  const root = mkdtempSync(join(tmpdir(), "check-reader-state-"));
  directories.push(root);
  cpSync(join(repository, "packages/core/src"), join(root, "packages/core/src"), {
    recursive: true,
  });
  cpSync(
    join(repository, "packages/core/tsconfig.json"),
    join(root, "packages/core/tsconfig.json"),
  );
  cpSync(join(repository, "tsconfig.base.json"), join(root, "tsconfig.base.json"));
  return root;
}

function check(root?: string) {
  const result = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

/** file の、最初の class の本体の先頭に member を足す */
function addMember(root: string, file: string, member: string): void {
  const path = join(root, file);
  const source = readFileSync(path, "utf8");
  const at = source.indexOf("{", source.indexOf("\nexport class ")) + 1;
  writeFileSync(
    path,
    `import type { User } from "../models";\n${source.slice(0, at)}\n${member}\n${source.slice(at)}`,
  );
}

describe("scripts/check-reader-state.mjs", () => {
  it("今のリポジトリは通る", () => {
    expect(check()).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([
    ["User のフィールド", "  #user: User | null = null;", "#user が User"],
    [
      "初期値から決まる AbortController",
      "  #session = new AbortController();",
      "#session が AbortController",
    ],
    ["AbortSignal のフィールド", "  #signal: AbortSignal | null = null;", "#signal が AbortSignal"],
    ["型の引数の中", "  readonly #byId = new Map<string, AbortSignal>();", "#byId が AbortSignal"],
    ["名前のないオブジェクトの中", "  #state = { who: null as User | null };", "#state が User"],
    ["公開のフィールド", "  current: User | null = null;", "current が User"],
    [
      "コンストラクターの引数のフィールド",
      "  constructor(private readonly owner: User) {}",
      "owner が User",
    ],
  ])("%s を足すと落ちる", (_, member, message) => {
    const root = copied();
    addMember(root, "packages/core/src/reader/tag-backfill.ts", member);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("モジュールの変数も見る", () => {
    const root = copied();
    const path = join(root, CONTENT);
    writeFileSync(
      path,
      `${readFileSync(path, "utf8")}\nlet lastSession: AbortSignal | null = null;\nvoid lastSession;\n`,
    );
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("モジュールの変数 lastSession が AbortSignal");
  });

  it("ユーザーやセッションを含まないフィールドは通す", () => {
    const root = copied();
    addMember(
      root,
      CONTENT,
      "  readonly #counts = new Map<string, number>();\n  #name: string | null = null;",
    );
    expect(check(root)).toMatchObject({ status: 0 });
  });

  it("入れ物（context.ts）は見ない", () => {
    const root = copied();
    addMember(root, CONTEXT, "  #another: AbortSignal | null = null;");
    expect(check(root)).toMatchObject({ status: 0 });
  });
});
