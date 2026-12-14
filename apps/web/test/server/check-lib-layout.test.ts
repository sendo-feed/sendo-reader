import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-lib-layout.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-lib-layout.mjs");
const LIB = "apps/web/src/lib";
const AGENTS = "apps/web/AGENTS.md";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の lib/ と apps/web/AGENTS.md を写したディレクトリ */
function copied(): string {
  const root = mkdtempSync(join(tmpdir(), "check-lib-layout-"));
  directories.push(root);
  cpSync(join(repository, LIB), join(root, LIB), { recursive: true });
  cpSync(join(repository, AGENTS), join(root, AGENTS));
  return root;
}

function check(root?: string) {
  const result = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

describe("scripts/check-lib-layout.mjs", () => {
  it("今のリポジトリは通る", () => {
    expect(check()).toEqual({ status: 0, stderr: "" });
  });

  it("写しても通る（落ちる場合の比べる相手）", () => {
    expect(check(copied()).status).toBe(0);
  });

  it.each([
    ["新しい .ts", "new-controller.ts"],
    ["新しい .svelte.ts", "new-controller.svelte.ts"],
    [".ts でないファイル", "notes.md"],
  ])("lib/ の直下に%sを足すと、そのファイルを挙げて落ちる", (_, name) => {
    const root = copied();
    writeFileSync(join(root, LIB, name), "export {};\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIB}/${name}: 直下に置いてよいファイルではない`);
  });

  it("ディレクトリにあるファイルを直下へ戻すと落ちる", () => {
    const root = copied();
    renameSync(join(root, LIB, "reader/shortcuts.ts"), join(root, LIB, "shortcuts.ts"));
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIB}/shortcuts.ts: 直下に置いてよいファイルではない`);
  });

  it("直下の隠しファイル（.DS_Store など）は見ない", () => {
    const root = copied();
    writeFileSync(join(root, LIB, ".DS_Store"), "");
    expect(check(root)).toEqual({ status: 0, stderr: "" });
  });

  it("直下に「.」で始まるコードのファイルを足すと落ちる", () => {
    const root = copied();
    writeFileSync(join(root, LIB, ".helper.svelte.ts"), "export {};\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIB}/.helper.svelte.ts: 直下に置いてよいファイルではない`);
  });

  it("直下に隠しディレクトリを足すと落ちる", () => {
    const root = copied();
    mkdirSync(join(root, LIB, ".misc"));
    writeFileSync(join(root, LIB, ".misc/helper.ts"), "export {};\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIB}/.misc/: 決めていないディレクトリ`);
  });

  it("ディレクトリの中にファイルを足すのは通る", () => {
    const root = copied();
    writeFileSync(join(root, LIB, "article/new-controller.svelte.ts"), "export {};\n");
    expect(check(root)).toEqual({ status: 0, stderr: "" });
  });

  it("決めていないディレクトリを足すと落ちる", () => {
    const root = copied();
    mkdirSync(join(root, LIB, "misc"));
    writeFileSync(join(root, LIB, "misc/helper.ts"), "export {};\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIB}/misc/: 決めていないディレクトリ`);
  });

  it("直下に置いてよいファイルを消すと、一覧を直すよう言って落ちる", () => {
    const root = copied();
    rmSync(join(root, LIB, "format.ts"));
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIB}/format.ts: ない`);
  });

  it("決めたディレクトリを消すと落ちる", () => {
    const root = copied();
    rmSync(join(root, LIB, "embeds"), { recursive: true });
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${LIB}/embeds/: ない`);
  });

  it("apps/web/AGENTS.md の地図からディレクトリの行を消すと落ちる", () => {
    const root = copied();
    const path = join(root, AGENTS);
    const text = readFileSync(path, "utf8");
    const line = text.split("\n").find((l) => l.includes(`\`${LIB}/system/\``));
    expect(line).toBeDefined();
    writeFileSync(path, text.replace(`${line}\n`, ""));
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `apps/web/AGENTS.md: 地図（## ディレクトリ）に \`${LIB}/system/\` の行がない`,
    );
  });

  it("地図の節の外にだけ書いても通らない", () => {
    const root = copied();
    const path = join(root, AGENTS);
    const text = readFileSync(path, "utf8");
    const line = text.split("\n").find((l) => l.includes(`\`${LIB}/system/\``));
    expect(line).toBeDefined();
    writeFileSync(path, `${text.replace(`${line}\n`, "")}\n## ほか\n\n${line}\n`);
    expect(check(root).status).toBe(1);
  });
});
