import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-size-budget.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）。
// 確かめる入力と期待する結果は、sendo の test/scripts/check-size-budget.test.ts とそろえ、
// .ts と .svelte の両方で確かめる
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-size-budget.mjs");
const BUDGET = "scripts/size-budget.json";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

// 一時ディレクトリの外の git のリポジトリを見ないよう、git が上へ探すのを一時ディレクトリの親で止める
const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, ...baseEnv } = process.env;
const env = { ...baseEnv, GIT_CEILING_DIRECTORIES: tmpdir(), LC_ALL: "C" };

function git(root: string, args: string[]) {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
    ].concat(args),
    { cwd: root, stdio: "ignore", env },
  );
}

const lines = (count: number) => "x\n".repeat(count);

const budget = (limit: number, files: Record<string, number>) =>
  `${JSON.stringify({ limit, files }, null, 2)}\n`;

function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

function emptyRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "check-size-budget-"));
  directories.push(root);
  git(root, ["init", "-q"]);
  return root;
}

function commit(root: string, message: string) {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", message]);
}

function check(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// .ts と .svelte のそれぞれで、一覧のファイル（big）と一覧にないファイル（small）を置く
const kinds = [
  {
    kind: ".ts",
    big: "packages/core/src/big.ts",
    small: "packages/core/src/small.ts",
    renamed: "packages/core/src/renamed.ts",
  },
  {
    kind: ".svelte",
    big: "apps/web/src/components/Big.svelte",
    small: "apps/web/src/components/Small.svelte",
    renamed: "apps/web/src/components/Renamed.svelte",
  },
];

describe.each(kinds)("ファイルの行数の検査（$kind）", ({ big, small, renamed }) => {
  // マージ先にあたる 1 つ目のコミット。決めた行数は 800 で、一覧のファイルを 1 つ、一覧にないファイルを 1 つ持つ
  const merged: Record<string, string> = {
    [big]: lines(900),
    [small]: lines(10),
    [BUDGET]: budget(800, { [big]: 900 }),
  };

  // 1 つ目のコミットに merged、2 つ目のコミットで change を当てた git のリポジトリを作る
  function repositoryWith(change: (root: string) => void): string {
    const root = emptyRepository();
    write(root, merged);
    commit(root, "merged");
    change(root);
    commit(root, "change");
    return root;
  }

  // CI と同じく、1 つ前のコミット（マージ先）と比べる。label は size-budget-raise のラベルがあるとき
  function checkChange(change: (root: string) => void, { label = false } = {}) {
    const args = ["--root", repositoryWith(change), "--base", "HEAD^1"];
    if (label) args.push("--allow-raise");
    return check(args);
  }

  it("一覧のファイルの行数が、一覧の値とちょうど同じなら通る", () => {
    const result = checkChange(() => {});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧のファイルに 1 行足すと落ちる", () => {
    const result = checkChange((root) => write(root, { [big]: lines(901) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: 901 行で、一覧の値（900 行）を超えた`);
  });

  it("一覧のファイルから 1 行減らし、値をそのままにすると、値を下げると出して落ちる", () => {
    const result = checkChange((root) => write(root, { [big]: lines(899) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("値を 900 から 899 に下げる");
  });

  it("一覧のファイルから 1 行減らし、値も下げれば通る", () => {
    const result = checkChange((root) =>
      write(root, { [big]: lines(899), [BUDGET]: budget(800, { [big]: 899 }) }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧にないファイルが、ちょうど 800 行なら通る", () => {
    const result = checkChange((root) => write(root, { [small]: lines(800) }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧にないファイルが 801 行なら落ちる", () => {
    const result = checkChange((root) => write(root, { [small]: lines(801) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${small}: 801 行で、決めた行数（800 行）を超えた`);
  });

  it("最後の行に改行がなくても 1 行と数える", () => {
    const result = checkChange((root) => write(root, { [small]: `${lines(800)}x` }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${small}: 801 行`);
  });

  it("一覧のファイルが決めた行数以下になったら、一覧から消すと出して落ち、消せば通る", () => {
    const kept = checkChange((root) => write(root, { [big]: lines(800) }));
    expect(kept.status).toBe(1);
    expect(kept.stderr).toContain(`${big}: 800 行で、決めた行数（800 行）以下になったので`);
    const removed = checkChange((root) =>
      write(root, { [big]: lines(800), [BUDGET]: budget(800, {}) }),
    );
    expect(removed.stderr).toBe("");
    expect(removed.status).toBe(0);
  });

  it("一覧のファイルの名前を変えると、古い名前が一覧に残っているとして落ちる", () => {
    const result = checkChange((root) => renameSync(join(root, big), join(root, renamed)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: ファイルがない`);
  });

  it("名前を変えたファイルを、ラベルなしで新しい名前で一覧に足すと落ちる", () => {
    const result = checkChange((root) => {
      renameSync(join(root, big), join(root, renamed));
      write(root, { [BUDGET]: budget(800, { [renamed]: 900 }) });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${renamed}: 一覧に足した（900 行）`);
    expect(result.stderr).toContain("size-budget-raise のラベル");
  });

  it("ラベルなしで、一覧の値を上げると落ちる", () => {
    const result = checkChange((root) =>
      write(root, { [big]: lines(950), [BUDGET]: budget(800, { [big]: 950 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: 一覧の値を 900 から 950 に上げた`);
  });

  it("ラベルありで、一覧の値を上げると通る", () => {
    const result = checkChange(
      (root) => write(root, { [big]: lines(950), [BUDGET]: budget(800, { [big]: 950 }) }),
      { label: true },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ラベルなしで、決めた行数を上げると落ちる", () => {
    const result = checkChange((root) => write(root, { [BUDGET]: budget(850, { [big]: 900 }) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("決めた行数を 800 から 850 に上げた");
  });

  it("ラベルありで、決めた行数を上げると通る", () => {
    const result = checkChange((root) => write(root, { [BUDGET]: budget(850, { [big]: 900 }) }), {
      label: true,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ラベルありでも、一覧の値を超えたファイルは落ちる", () => {
    const result = checkChange((root) => write(root, { [big]: lines(901) }), { label: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: 901 行で、一覧の値（900 行）を超えた`);
  });

  it("git がまだ追っていないファイルも数える", () => {
    const root = repositoryWith(() => {});
    write(root, { [small]: lines(801) });
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${small}: 801 行`);
  });
});

describe("ファイルの行数の検査", () => {
  // 一覧にあるのは packages/core/src/big.ts だけ
  function checkFiles(files: Record<string, string>) {
    const root = emptyRepository();
    write(root, {
      "packages/core/src/big.ts": lines(900),
      [BUDGET]: budget(800, { "packages/core/src/big.ts": 900 }),
    });
    commit(root, "merged");
    write(root, files);
    commit(root, "change");
    return check(["--root", root, "--base", "HEAD^1"]);
  }

  it("今のリポジトリは通る", () => {
    // CI の checkout は origin/main を取らないので、比べない知らせが出ることがある
    const result = check([]);
    expect(result.stderr).not.toContain("超えた");
    expect(result.status).toBe(0);
  });

  it("OpenAPI から作ったファイル（schema.gen.ts）は、どれだけ大きくなっても通る", () => {
    const result = checkFiles({ "packages/core/src/api/schema.gen.ts": lines(100_000) });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("Service Worker とコンテナのサーバーのファイルも数える", () => {
    const result = checkFiles({
      "apps/web/sw/worker.ts": lines(801),
      "apps/web/server/main.ts": lines(801),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("apps/web/sw/worker.ts: 801 行");
    expect(result.stderr).toContain("apps/web/server/main.ts: 801 行");
  });

  it(".tsx、.mts、.cts も数える", () => {
    const result = checkFiles({
      "apps/web/src/view.tsx": lines(801),
      "apps/web/src/module.mts": lines(801),
      "apps/web/src/common.cts": lines(801),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("apps/web/src/view.tsx: 801 行");
    expect(result.stderr).toContain("apps/web/src/module.mts: 801 行");
    expect(result.stderr).toContain("apps/web/src/common.cts: 801 行");
  });

  it("テスト、scripts/、対象の外のディレクトリ、.ts と .svelte でないファイルは数えない", () => {
    const result = checkFiles({
      "packages/core/test/huge.test.ts": lines(2000),
      "apps/web/test/huge.test.ts": lines(2000),
      "apps/web/e2e/huge.spec.ts": lines(2000),
      "apps/web/x-embed/huge.ts": lines(2000),
      "scripts/huge.mjs": lines(2000),
      "apps/web/src/app.css": lines(2000),
      "packages/core/src/api/openapi.json": lines(2000),
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧のファイルの拡張子を変えて一覧から消しても、決めた行数を超えていれば落ちる", () => {
    const root = emptyRepository();
    write(root, {
      "packages/core/src/big.ts": lines(900),
      [BUDGET]: budget(800, { "packages/core/src/big.ts": 900 }),
    });
    commit(root, "merged");
    renameSync(join(root, "packages/core/src/big.ts"), join(root, "packages/core/src/big.mts"));
    write(root, { [BUDGET]: budget(800, {}) });
    commit(root, "change");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "packages/core/src/big.mts: 900 行で、決めた行数（800 行）を超えた",
    );
  });

  it("一覧の値を決めた行数以下にすると、一覧が読めないとして落ちる", () => {
    const result = checkFiles({
      "packages/core/src/big.ts": lines(800),
      [BUDGET]: budget(800, { "packages/core/src/big.ts": 800 }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("limit（800）より大きくする");
  });

  it("比べる相手のコミット（HEAD^1）を取れていなければ、見つけた超過も出して落ちる", () => {
    const root = emptyRepository();
    write(root, {
      "packages/core/src/big.ts": lines(901),
      [BUDGET]: budget(800, { "packages/core/src/big.ts": 900 }),
    });
    commit(root, "only");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("packages/core/src/big.ts: 901 行");
    expect(result.stderr).toContain("比べる相手のコミット（HEAD^1）が見つからない");
  });

  it("比べる相手の一覧が読めなければ落ちる", () => {
    const root = emptyRepository();
    write(root, { "packages/core/src/big.ts": lines(900), [BUDGET]: "{" });
    commit(root, "broken");
    write(root, { [BUDGET]: budget(800, { "packages/core/src/big.ts": 900 }) });
    commit(root, "fixed");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`比べる相手の ${BUDGET} が読めない`);
  });

  it("--base を渡さなければ、origin/main との分岐点と比べ、上げたことは知らせるだけで通す", () => {
    const root = emptyRepository();
    write(root, {
      "packages/core/src/big.ts": lines(900),
      [BUDGET]: budget(800, { "packages/core/src/big.ts": 900 }),
    });
    commit(root, "merged");
    write(root, {
      "packages/core/src/big.ts": lines(950),
      [BUDGET]: budget(800, { "packages/core/src/big.ts": 950 }),
    });
    commit(root, "change");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD^1"]);
    const result = check(["--root", root]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("packages/core/src/big.ts: 一覧の値を 900 から 950 に上げた");
  });

  it("比べる相手に一覧がなければ（一覧を入れる PR）、上げたかは比べない", () => {
    const root = emptyRepository();
    write(root, { "packages/core/src/big.ts": lines(900) });
    commit(root, "before");
    write(root, { [BUDGET]: budget(800, { "packages/core/src/big.ts": 900 }) });
    commit(root, "budget");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
