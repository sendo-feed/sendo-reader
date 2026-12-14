import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-agents.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-agents.mjs");
const refsScript = join(repository, "scripts/check-decision-refs.mjs");
// このファイル自体が決定の参照の検査の対象なので、参照の書き方をそのまま書かずに組み立てる
const decisions = ["docs", "decisions"].join("/");
const marker = (name: string, number: number) =>
  `<!-- 決定で決めた文：${decisions}/${name}.md の ${number} -->`;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const AREA = "apps/web/AGENTS.md";

// AGENTS.md と、ほかのファイルを置いた git のリポジトリを作る。決定の参照の検査も動かせるよう、
// 本物の決定ファイルを写す。領域の AGENTS.md は、files で別に渡さなければ、通る小さなものを置く
function repositoryWith(agents: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "check-agents-"));
  directories.push(root);
  cpSync(join(repository, decisions), join(root, decisions), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), agents);
  files = { [AREA]: area(["- 項目"]), ...files };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

// 一時ディレクトリの外の git のリポジトリを見ないよう、git が上へ探すのを一時ディレクトリの親で止める。
// git の文は英語にそろえる
function run(file: string, root?: string, env: NodeJS.ProcessEnv = {}) {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, ...rest } = process.env;
  const result = spawnSync(process.execPath, [file, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
    env: { ...rest, GIT_CEILING_DIRECTORIES: tmpdir(), LC_ALL: "C", ...env },
  });
  return { status: result.status, stderr: result.stderr };
}

const check = (root?: string) => run(script, root);

// 「## ディレクトリ」の節に items を置き、全体を total バイトに埋めた AGENTS.md
function agents(items: string[], total?: number, title = "sendo-reader"): string {
  const head = `# ${title}\n\n## ディレクトリ\n\n${items.join("\n")}\n\n## 言語\n\n`;
  if (total === undefined) return head;
  const rest = total - Buffer.byteLength(head) - 1;
  if (rest < 0) throw new Error("total が小さすぎる");
  return `${head}${"a".repeat(rest)}\n`;
}

// 領域の AGENTS.md。見出しの名前のほかは、ルートと同じ形
function area(items: string[], total?: number): string {
  return agents(items, total, "apps/web");
}

// 「- 」の行を、バイト数がちょうど bytes になるよう埋める（日本語の 3 バイトの文字を含める）
function item(bytes: number, prefix = "- 項目："): string {
  const rest = bytes - Buffer.byteLength(prefix);
  return `${prefix}${"a".repeat(rest)}`;
}

describe("AGENTS.md の検査", () => {
  it("今のリポジトリの AGENTS.md は通る", () => {
    const result = check();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("1 項目は 400 バイトちょうどなら通り、401 バイトなら先頭の行を挙げて落ちる", () => {
    expect(Buffer.byteLength(item(400))).toBe(400);
    expect(check(repositoryWith(agents([item(400)]))).status).toBe(0);

    const result = check(repositoryWith(agents(["- 短い項目", item(401, "- 長い項目：")])));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:6: 項目が 401 バイト");
    expect(result.stderr).toContain("- 長い項目：aaa");
    expect(result.stderr).not.toContain("短い項目");
  });

  it("入れ子の項目は 1 つずつ数え、続きの行は項目に数える", () => {
    // 親の行と入れ子の行は、それぞれ 400 バイトなら通る
    expect(check(repositoryWith(agents([item(400), item(400, "  - 入れ子：")]))).status).toBe(0);

    // 続きの行を足すと、改行を含めて 401 バイトになり落ちる
    const continued = [item(390), "a".repeat(10)];
    expect(Buffer.byteLength(continued.join("\n"))).toBe(401);
    const result = check(repositoryWith(agents(continued)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("項目が 401 バイト");

    const nested = check(repositoryWith(agents(["- 親", item(401, "  - 入れ子：")])));
    expect(nested.status).toBe(1);
    expect(nested.stderr).toContain("AGENTS.md:6: 項目が 401 バイト");
  });

  it("空行で項目が切れ、次の節の行は数えない", () => {
    // 空行のあとの「- 」でない行は、前の項目に数えない
    const separated = [item(400), "", "a".repeat(10)];
    expect(check(repositoryWith(agents(separated))).status).toBe(0);

    // 次の節（## 言語）の長い項目は、ディレクトリの節の項目ではない
    const root = repositoryWith(`${agents(["- 項目"])}${item(401)}\n`);
    expect(check(root).status).toBe(0);
  });

  it("ディレクトリの節がなければ落ちる", () => {
    const result = check(repositoryWith("# sendo-reader\n\n## 言語\n"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("「## ディレクトリ」の節がない");
  });

  it("AGENTS.md がないときと、git のリポジトリでないときは、何が足りないかを出して落ちる", () => {
    const missing = mkdtempSync(join(tmpdir(), "check-agents-"));
    directories.push(missing);
    const noFile = check(missing);
    expect(noFile.status).toBe(1);
    expect(noFile.stderr).toBe(`AGENTS.md: 読めない（ENOENT）\n${AREA}: 読めない（ENOENT）\n`);

    const notGit = mkdtempSync(join(tmpdir(), "check-agents-"));
    directories.push(notGit);
    writeFileSync(join(notGit, "AGENTS.md"), agents(["- 項目"]));
    mkdirSync(join(notGit, "apps/web"), { recursive: true });
    writeFileSync(join(notGit, AREA), area(["- 項目"]));
    const result = check(notGit);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${notGit}: git の追うファイルを読めない（`);
    expect(result.stderr).toContain("not a git repository");

    // git がない（PATH に git がない）
    const noGit = run(script, repositoryWith(agents(["- 項目"])), { PATH: "" });
    expect(noGit.status).toBe(1);
    expect(noGit.stderr).toContain("git の追うファイルを読めない（git がない）");
  });

  it("領域の AGENTS.md がなければ、それを挙げて落ちる", () => {
    const root = repositoryWith(agents(["- 項目"]));
    rmSync(join(root, AREA));
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${AREA}: 読めない（ENOENT）\n`);

    // ルートだけがないときは、ルートだけを挙げる
    const noRoot = repositoryWith(agents(["- 項目"]));
    rmSync(join(noRoot, "AGENTS.md"));
    expect(check(noRoot)).toEqual({ status: 1, stderr: "AGENTS.md: 読めない（ENOENT）\n" });
  });

  it("領域の AGENTS.md は 8,000 バイトちょうどなら通り、8,001 バイトなら落ちる", () => {
    const passing = area(["- 項目"], 8_000);
    expect(Buffer.byteLength(passing)).toBe(8_000);
    expect(check(repositoryWith(agents(["- 項目"]), { [AREA]: passing })).status).toBe(0);

    const result = check(repositoryWith(agents(["- 項目"]), { [AREA]: area(["- 項目"], 8_001) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${AREA}: 全体が 8001 バイトで、上限の 8000 バイトを超える\n`);
  });

  it("領域の AGENTS.md の地図が挙げるパスがなければ落ち、パスはリポジトリの根から読む", () => {
    const files = { "apps/web/src/main.ts": "" };
    const passing = area(["- `apps/web/src/main.ts`"]);
    expect(check(repositoryWith(agents(["- 項目"]), { ...files, [AREA]: passing })).status).toBe(0);

    // 領域のディレクトリからの相対で書くと、根から読んで見つからず落ちる
    const relative = area(["- `apps/web/src/nothing.ts` と `src/main.ts`"]);
    const result = check(repositoryWith(agents(["- 項目"]), { ...files, [AREA]: relative }));
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      `${AREA}:5: apps/web/src/nothing.ts がない（git が追うファイルかディレクトリにない）\n`,
    );
  });

  it("領域の AGENTS.md の項目も 400 バイトを超えると落ち、ディレクトリの節がなければ落ちる", () => {
    expect(check(repositoryWith(agents(["- 項目"]), { [AREA]: area([item(400)]) })).status).toBe(0);
    const long = check(repositoryWith(agents(["- 項目"]), { [AREA]: area([item(401)]) }));
    expect(long.status).toBe(1);
    expect(long.stderr).toContain(`${AREA}:5: 項目が 401 バイト`);

    const noSection = check(repositoryWith(agents(["- 項目"]), { [AREA]: "# apps/web\n" }));
    expect(noSection.status).toBe(1);
    expect(noSection.stderr).toBe(`${AREA}: 「## ディレクトリ」の節がない\n`);
  });

  it("領域の AGENTS.md の決定への参照も、決定の参照の検査で確かめる", () => {
    const decided = `${area(["- 項目"])}- ${decisions}/container.md の 99\n`;
    const result = run(refsScript, repositoryWith(agents(["- 項目"]), { [AREA]: decided }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${AREA}:9: container.md に 99 はない`);
  });

  it("全体は 21,000 バイトちょうどなら通り、21,001 バイトなら落ちる", () => {
    const passing = agents(["- 項目"], 21_000);
    expect(Buffer.byteLength(passing)).toBe(21_000);
    expect(check(repositoryWith(passing)).status).toBe(0);

    const result = check(repositoryWith(agents(["- 項目"], 21_001)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("全体が 21001 バイト");
  });

  it("地図が挙げるパスがなければ落ちる", () => {
    const files = { "packages/core/src/reader.ts": "", "apps/web/src/main.ts": "" };
    const passing = agents([
      "- `packages/core/`：core。`packages/core/src/reader.ts` と `apps/web/src`、`*.test.ts`、`lib/`",
    ]);
    expect(check(repositoryWith(passing, files)).status).toBe(0);

    const result = check(
      repositoryWith(agents(["- 窓口は `packages/core/src/nothing.ts`"]), files),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:5: packages/core/src/nothing.ts がない");
  });

  it("git が追っていないファイルへのパスは、ディスクにあっても落ちる", () => {
    const root = repositoryWith(agents(["- `packages/core/src/untracked.ts`"]));
    mkdirSync(join(root, "packages/core/src"), { recursive: true });
    writeFileSync(join(root, "packages/core/src/untracked.ts"), "");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("packages/core/src/untracked.ts がない（git が追う");
  });

  it("sendo の を付けたパスは、実在を確かめずに通る", () => {
    const sendo = ["sendo", "の", ""].join(" ");
    expect(
      check(repositoryWith(agents([`- 同じ決まり：${sendo}\`scripts/nothing.mjs\``]))).status,
    ).toBe(0);

    // 「sendo の」が同じ行のすぐ前にないパスは確かめる
    const result = check(repositoryWith(agents([`- ${sendo}決まり。\`scripts/nothing.mjs\` も`])));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("scripts/nothing.mjs がない");
  });

  it("ビルドのあとにできるパスは、実在を確かめずに通る", () => {
    const built = agents([
      "- `apps/web/dist-server/server.mjs` と `apps/web/dist/` と `apps/web/.lighthouseci/`",
    ]);
    expect(check(repositoryWith(built)).status).toBe(0);

    // 名前の一部が同じだけのディレクトリは確かめる
    const result = check(repositoryWith(agents(["- `apps/web/distance/a.ts`"])));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("apps/web/distance/a.ts がない");
  });

  it("印は続きの行にあってもよい", () => {
    const decided = [item(700, "- 項目："), marker("container", 3)];
    expect(check(repositoryWith(agents(decided))).status).toBe(0);
  });

  it("決定で決めた文の印がある項目は、400 バイトを超えても通る", () => {
    const decided = `${item(700, "- `apps/web/server/`：")} ${marker("container", 3)}`;
    const files = { "apps/web/server/index.ts": "" };
    const root = repositoryWith(agents([decided]), files);
    expect(check(root).status).toBe(0);
    expect(run(refsScript, root).status).toBe(0);

    // 印を消すと、1 項目の上限で落ちる
    const without = check(repositoryWith(agents([item(700, "- `apps/web/server/`：")]), files));
    expect(without.status).toBe(1);
    expect(without.stderr).toContain("項目が 700 バイト");

    // 決定を指さない印では外さない
    const notDecision = `${item(700, "- `apps/web/server/`：")} <!-- 決定で決めた文：AGENTS.md -->`;
    expect(check(repositoryWith(agents([notDecision]), files)).status).toBe(1);
  });

  it("印の番号がない項を指すと、決定の参照の検査で落ちる", () => {
    const decided = `${item(700, "- `apps/web/server/`：")} ${marker("container", 99)}`;
    const root = repositoryWith(agents([decided]), { "apps/web/server/index.ts": "" });
    const result = run(refsScript, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:5: container.md に 99 はない");
  });

  it("印を付けた項目も、全体の上限には数える", () => {
    const decided = `${item(700, "- 項目：")} ${marker("container", 3)}`;
    const result = check(repositoryWith(agents([decided], 21_001)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("全体が 21001 バイト");
  });
});
