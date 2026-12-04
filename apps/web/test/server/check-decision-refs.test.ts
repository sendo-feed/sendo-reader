import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-decision-refs.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-decision-refs.mjs");
// このファイル自体が検査の対象なので、参照の書き方をそのまま書かずに組み立てる
const decisions = ["docs", "decisions"].join("/");
const ref = (name: string, numbers?: string) =>
  `${decisions}/${name}.md${numbers === undefined ? "" : ` の ${numbers}`}`;
const sendoPrefix = ["sendo", "の", ""].join(" ");
const readerPrefix = ["sendo-reader", "の", ""].join(" ");
const sendoUrl = "https://github.com/sendo-feed/sendo/blob/main/";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), "decision-refs-"));
  directories.push(directory);
  return directory;
}

// 本物の決定ファイルを写した git のリポジトリを作り、ファイルを足す（決定ファイルには書き足す）。
// sendo の決定で確かめるときは、写した決定ファイルの中の sendo への参照が混ざらないよう、写さない
function repositoryWith(files: Record<string, string>, { copyDecisions = true } = {}): string {
  const root = temporary();
  if (copyDecisions)
    cpSync(join(repository, decisions), join(root, decisions), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    appendFileSync(join(root, file), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

// sendo の決定のかわりに、項を 1〜count だけ持つ translation.md を置く（今の sendo は 19 まで）
function sendoWith(count: number): string {
  const root = temporary();
  mkdirSync(join(root, decisions), { recursive: true });
  const items = Array.from({ length: count }, (_, i) => `${i + 1}. **項。**`).join("\n");
  writeFileSync(
    join(root, decisions, "translation.md"),
    `# 翻訳\n\n## 決定\n\n${items}\n\n## 理由\n\n1. 理由\n`,
  );
  return root;
}

function check(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("決定の参照の検査", () => {
  it("今のリポジトリの参照は、どれも sendo-reader の決定で引ける", () => {
    const result = check([]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("同じ名前の決定ファイルは、sendo の と書いたかで、どちらの決定で確かめるかを分ける", () => {
    // sendo-reader の translation.md の項は 11 まで、sendo のものは 19 まで
    const readerLine = `// 1 行目\n// 翻訳（${ref("translation", "18")}）\n`;
    const reader = repositoryWith({ "packages/core/src/online.ts": readerLine });
    const result = check(["--root", reader]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("packages/core/src/online.ts:2: translation.md に 18 はない");
    // sendo の検査では数えない
    const readerOnly = repositoryWith(
      { "packages/core/src/online.ts": readerLine },
      { copyDecisions: false },
    );
    expect(check(["--root", readerOnly, "--sendo", sendoWith(17)]).status).toBe(0);

    const sendoLine = `// 翻訳（${sendoPrefix}${ref("translation", "18")}）\n`;
    // sendo-reader の検査では数えず、通る
    expect(
      check(["--root", repositoryWith({ "packages/core/src/online.ts": sendoLine })]).status,
    ).toBe(0);
    const sendo = repositoryWith(
      { "packages/core/src/online.ts": sendoLine },
      { copyDecisions: false },
    );
    expect(check(["--root", sendo, "--sendo", sendoWith(19)]).status).toBe(0);
    const failing = check(["--root", sendo, "--sendo", sendoWith(17)]);
    expect(failing.status).toBe(1);
    expect(failing.stderr).toContain(
      "packages/core/src/online.ts:1: sendo の translation.md に 18 はない",
    );
  });

  it("sendo の と書かなければ、sendo-reader にない決定ファイルは落ちる", () => {
    const root = repositoryWith({ "packages/core/src/a.ts": `// 同期（${ref("sync")}）\n` });
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`packages/core/src/a.ts:1: ${ref("sync")} がない`);
  });

  it("項の番号は、いちばん大きい番号のちょうどまで通る", () => {
    const passing = repositoryWith({ "src/a.ts": `// ${ref("translation", "11")}\n` });
    expect(check(["--root", passing]).status).toBe(0);

    const failing = repositoryWith({ "src/a.ts": `// ${ref("translation", "12")}\n` });
    const result = check(["--root", failing]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("translation.md に 12 はない");
  });

  it("区切りと範囲は、端のちょうどまで確かめる", () => {
    const passing = repositoryWith({
      "src/a.ts": [
        `// ${ref("translation", "1、2、11")}`,
        `// ${ref("translation", "10〜11")}`,
        `// ${ref("translation", "1・11")}`,
      ].join("\n"),
    });
    expect(check(["--root", passing]).status).toBe(0);

    const failing = repositoryWith({ "src/a.ts": `// ${ref("translation", "10〜12")}\n` });
    const result = check(["--root", failing]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("translation.md に 12 はない");
    expect(result.stderr).not.toContain("10 はない");
    expect(result.stderr).not.toContain("11 はない");
  });

  it("逆向きの範囲は端を、大きな範囲は止まらずに確かめる", () => {
    const reversed = repositoryWith({
      "src/a.ts": `// ${ref("translation", "11〜1")}\n// ${ref("translation", "12〜1")}\n`,
    });
    const result = check(["--root", reversed]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/a.ts:2: translation.md に 12 はない");
    expect(result.stderr).not.toContain("src/a.ts:1:");

    const huge = repositoryWith({ "src/a.ts": `// ${ref("translation", "1〜100000000")}\n` });
    const hugeResult = check(["--root", huge]);
    expect(hugeResult.status).toBe(1);
    expect(hugeResult.stderr).toContain("translation.md に 12、100000000 はない");
  });

  it("アンカー付きの参照も確かめる", () => {
    const root = repositoryWith({ "src/a.ts": `// ${decisions}/translation.md#決定 の 99\n` });
    expect(check(["--root", root]).stderr).toContain("translation.md に 99 はない");
  });

  it("バッククォートやリンクで囲んだ参照も確かめる", () => {
    for (const line of [
      `\`${ref("translation", "99")}\``,
      `\`${ref("translation")}\` の 99`,
      `[翻訳](${ref("translation")})の 99`,
      `[翻訳](${ref("translation")})（99）`,
    ]) {
      const root = repositoryWith({ "README.md": `${line}\n` });
      const result = check(["--root", root]);
      expect(result.status, line).toBe(1);
      expect(result.stderr, line).toContain("translation.md に 99 はない");
    }
  });

  it("決定ファイルの中のリンクの番号を確かめる", () => {
    const root = repositoryWith({
      [`${decisions}/ui.md`]: "\n- 関連：[翻訳](translation.md)（1、99）\n",
    });
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/docs\/decisions\/ui\.md:\d+: translation\.md に 99 はない/);
  });

  it("決定ファイルの外のリンクは、パスで書いたものだけを確かめる", () => {
    const root = repositoryWith({ "docs/notes.md": "[翻訳](translation.md)（99）\n" });
    expect(check(["--root", root]).status).toBe(0);
  });

  it("lockfile と、テキストでないファイルは確かめない", () => {
    const root = repositoryWith({
      "pnpm-lock.yaml": `# ${ref("translation", "99")}\n`,
      "data.bin": `\0${ref("translation", "99")}\n`,
    });
    expect(check(["--root", root]).status).toBe(0);
  });

  it("sendo の URL と、sendo の OpenAPI から作ったファイルの参照は、sendo の決定で確かめる", () => {
    const files = {
      "AGENTS.md": [
        `${sendoPrefix}${ref("translation", "18")}`,
        `${sendoPrefix}\`${ref("translation", "18")}\``,
        `[翻訳](${sendoUrl}${ref("translation")})の 18`,
      ].join("\n"),
      "packages/core/src/api/openapi.json": `{"description": "${ref("translation", "18")}"}\n`,
      "packages/core/src/api/schema.gen.ts": `/** ${ref("translation", "18")} */\n`,
    };
    // sendo-reader の検査では数えず、通る
    expect(check(["--root", repositoryWith(files)]).status).toBe(0);

    const root = repositoryWith(files, { copyDecisions: false });
    expect(check(["--root", root, "--sendo", sendoWith(19)]).status).toBe(0);

    const result = check(["--root", root, "--sendo", sendoWith(17)]);
    expect(result.status).toBe(1);
    for (const where of [
      "AGENTS.md:1:",
      "AGENTS.md:2:",
      "AGENTS.md:3:",
      "packages/core/src/api/openapi.json:1:",
      "packages/core/src/api/schema.gen.ts:1:",
    ]) {
      expect(result.stderr).toContain(`${where} sendo の translation.md に 18 はない`);
    }
    expect(result.stderr).toContain("api:fetch と api:generate で作り直す");
  });

  it("生成したファイルの作り直し方は、生成したファイルで落ちたときだけ出す", () => {
    const handWritten = repositoryWith(
      { "AGENTS.md": `${sendoPrefix}${ref("translation", "18")}\n` },
      { copyDecisions: false },
    );
    const result = check(["--root", handWritten, "--sendo", sendoWith(17)]);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("api:fetch");

    const generated = repositoryWith(
      { "packages/core/src/api/schema.gen.ts": `/** ${ref("translation", "18")} */\n` },
      { copyDecisions: false },
    );
    const generatedResult = check(["--root", generated, "--sendo", sendoWith(17)]);
    expect(generatedResult.status).toBe(1);
    expect(generatedResult.stderr).toContain("api:fetch と api:generate で作り直す");
  });

  it("sendo-reader の と書いた参照は、sendo-reader の決定で確かめる", () => {
    const root = repositoryWith({
      "AGENTS.md": `${readerPrefix}${ref("translation", "18")}\n`,
    });
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:1: translation.md に 18 はない");
    expect(result.stderr).not.toContain("api:fetch");
    // sendo の検査では数えない
    const readerOnly = repositoryWith(
      { "AGENTS.md": `${readerPrefix}${ref("translation", "18")}\n` },
      { copyDecisions: false },
    );
    expect(check(["--root", readerOnly, "--sendo", sendoWith(17)]).status).toBe(0);
  });

  it("sendo の決定のディレクトリがなければ落ちる", () => {
    const root = repositoryWith({});
    const result = check(["--root", root, "--sendo", join(temporary(), "missing")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("sendo の決定のディレクトリがない");
  });
});
