import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-effect-budget.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）。
// 確かめる入力と期待する結果は、行数のラチェットのテスト（check-size-budget.test.ts）とそろえる
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-effect-budget.mjs");
const BUDGET = "scripts/effect-budget.json";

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

/** $effect を count 個持つ部品 */
const component = (count: number) =>
  `<script lang="ts">\n${"  $effect(() => {});\n".repeat(count)}</script>\n\n<p>x</p>\n`;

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
  const root = mkdtempSync(join(tmpdir(), "check-effect-budget-"));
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

const big = "apps/web/src/components/Big.svelte";
const small = "apps/web/src/routes/Small.svelte";
const renamed = "apps/web/src/components/Renamed.svelte";

describe("部品の $effect の数の検査", () => {
  // マージ先にあたる 1 つ目のコミット。決めた数は 8 で、一覧の部品を 1 つ、一覧にない部品を 1 つ持つ
  const merged: Record<string, string> = {
    [big]: component(12),
    [small]: component(2),
    [BUDGET]: budget(8, { [big]: 12 }),
  };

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

  it("一覧の部品の $effect が、一覧の値とちょうど同じなら通る", () => {
    const result = checkChange(() => {});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧の部品に $effect を 1 つ足すと落ちる", () => {
    const result = checkChange((root) => write(root, { [big]: component(13) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: $effect が 13 個で、一覧の値（12 個）を超えた`);
  });

  it("$effect.pre も数える", () => {
    const result = checkChange((root) =>
      write(root, { [big]: `${component(12)}<script>$effect.pre(() => {});</script>\n` }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: $effect が 13 個`);
  });

  it("$effect と ( の間に、空白やコメントを挟んでも数える", () => {
    const result = checkChange((root) =>
      write(root, {
        [small]: `${component(8)}<script>$effect/**/(() => {}); $effect .pre(() => {}); $effect
  .pre(() => {});</script>\n`,
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${small}: $effect が 11 個`);
  });

  it("$effect のあとにコメントがいくつ続いても、すぐ数え終える", () => {
    const comments = `$effect\n${"/* a */\n".repeat(200)}`;
    const started = Date.now();
    const result = checkChange((root) =>
      write(root, {
        [small]: `<script>${comments}.root(() => {}); ${comments}(() => {}); $effect // x\u2028.pre(() => {});</script>\n`,
      }),
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("$effect.root と $effect.tracking は数えない", () => {
    const result = checkChange((root) =>
      write(root, {
        [small]: `${component(8)}<script>$effect.root(() => {}); $effect.tracking();</script>\n`,
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧の部品の $effect を 1 つ減らし、値をそのままにすると、値を下げると出して落ちる", () => {
    const result = checkChange((root) => write(root, { [big]: component(11) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("値を 12 から 11 に下げる");
  });

  it("一覧の部品の $effect を 1 つ減らし、値も下げれば通る", () => {
    const result = checkChange((root) =>
      write(root, { [big]: component(11), [BUDGET]: budget(8, { [big]: 11 }) }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧にない部品の $effect が、ちょうど 8 個なら通る", () => {
    const result = checkChange((root) => write(root, { [small]: component(8) }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧にない部品の $effect が 9 個なら落ちる", () => {
    const result = checkChange((root) => write(root, { [small]: component(9) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${small}: $effect が 9 個で、決めた数（8 個）を超えた`);
  });

  it("一覧の部品が決めた数以下になったら、一覧から消すと出して落ち、消せば通る", () => {
    const kept = checkChange((root) => write(root, { [big]: component(8) }));
    expect(kept.status).toBe(1);
    expect(kept.stderr).toContain(`${big}: $effect が 8 個で、決めた数（8 個）以下になったので`);
    const removed = checkChange((root) =>
      write(root, { [big]: component(8), [BUDGET]: budget(8, {}) }),
    );
    expect(removed.stderr).toBe("");
    expect(removed.status).toBe(0);
  });

  it("一覧の部品の名前を変えると、古い名前が一覧に残っているとして落ちる", () => {
    const result = checkChange((root) => renameSync(join(root, big), join(root, renamed)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: 部品がない`);
  });

  it("名前を変えた部品を、ラベルなしで新しい名前で一覧に足すと落ちる", () => {
    const result = checkChange((root) => {
      renameSync(join(root, big), join(root, renamed));
      write(root, { [BUDGET]: budget(8, { [renamed]: 12 }) });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${renamed}: 一覧に足した（12 個）`);
    expect(result.stderr).toContain("size-budget-raise のラベル");
  });

  it("ラベルなしで、一覧の値を上げると落ちる", () => {
    const result = checkChange((root) =>
      write(root, { [big]: component(13), [BUDGET]: budget(8, { [big]: 13 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: 一覧の値を 12 から 13 に上げた`);
  });

  it("ラベルありで、一覧の値を上げると通る", () => {
    const result = checkChange(
      (root) => write(root, { [big]: component(13), [BUDGET]: budget(8, { [big]: 13 }) }),
      { label: true },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ラベルなしで、決めた数を上げると落ちる", () => {
    const result = checkChange((root) => write(root, { [BUDGET]: budget(9, { [big]: 12 }) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("決めた数を 8 から 9 に上げた");
  });

  it("ラベルありで、決めた数を上げると通る", () => {
    const result = checkChange((root) => write(root, { [BUDGET]: budget(9, { [big]: 12 }) }), {
      label: true,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ラベルありでも、一覧の値を超えた部品は落ちる", () => {
    const result = checkChange((root) => write(root, { [big]: component(13) }), { label: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: $effect が 13 個で、一覧の値（12 個）を超えた`);
  });

  it("git がまだ追っていない部品も数える", () => {
    const root = repositoryWith(() => {});
    write(root, { [small]: component(9) });
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${small}: $effect が 9 個`);
  });

  it("コントローラー（.svelte.ts）、テスト、apps/web/src の外の部品は数えない", () => {
    const result = checkChange((root) =>
      write(root, {
        "apps/web/src/lib/controller.svelte.ts": component(20),
        "apps/web/src/lib/plain.ts": component(20),
        "apps/web/test/helper.svelte.ts": component(20),
        "apps/web/x-embed/Frame.svelte": component(20),
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧の値を決めた数以下にすると、一覧が読めないとして落ちる", () => {
    const result = checkChange((root) =>
      write(root, { [big]: component(8), [BUDGET]: budget(8, { [big]: 8 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("limit（8）より大きくする");
  });

  it("比べる相手のコミット（HEAD^1）を取れていなければ、見つけた超過も出して落ちる", () => {
    const root = emptyRepository();
    write(root, { [big]: component(13), [BUDGET]: budget(8, { [big]: 12 }) });
    commit(root, "only");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${big}: $effect が 13 個`);
    expect(result.stderr).toContain("比べる相手のコミット（HEAD^1）が見つからない");
  });

  it("比べる相手の一覧が読めなければ落ちる", () => {
    const root = emptyRepository();
    write(root, { [big]: component(12), [BUDGET]: "{" });
    commit(root, "broken");
    write(root, { [BUDGET]: budget(8, { [big]: 12 }) });
    commit(root, "fixed");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`比べる相手の ${BUDGET} が読めない`);
  });

  it("--base を渡さなければ、origin/main との分岐点と比べ、上げたことは知らせるだけで通す", () => {
    const root = emptyRepository();
    write(root, merged);
    commit(root, "merged");
    write(root, { [big]: component(13), [BUDGET]: budget(8, { [big]: 13 }) });
    commit(root, "change");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD^1"]);
    const result = check(["--root", root]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`${big}: 一覧の値を 12 から 13 に上げた`);
  });

  it("比べる相手に一覧がなければ（一覧を入れる PR）、上げたかは比べない", () => {
    const root = emptyRepository();
    write(root, { [big]: component(12) });
    commit(root, "before");
    write(root, { [BUDGET]: budget(8, { [big]: 12 }) });
    commit(root, "budget");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});

describe("今のリポジトリの $effect の数", () => {
  it("今のリポジトリは通る", () => {
    // CI の checkout は origin/main を取らないので、比べない知らせが出ることがある
    const result = check([]);
    expect(result.stderr).not.toContain("超えた");
    expect(result.status).toBe(0);
  });

  it("ArticleView.svelte の $effect を決めた数より 1 つ多くすると落ちる", () => {
    // 一覧の部品と ArticleView.svelte（決めた数以下なので一覧にない）を今のリポジトリから写し、
    // ArticleView.svelte にだけ、決めた数より 1 つ多くなるまで $effect を足す
    const root = emptyRepository();
    const listed = readFileSync(join(repository, BUDGET), "utf8");
    const { limit, files: budgetFiles } = JSON.parse(listed) as {
      limit: number;
      files: Record<string, number>;
    };
    const view = "apps/web/src/components/ArticleView.svelte";
    expect(Object.keys(budgetFiles)).not.toContain(view);
    const files: Record<string, string> = { [BUDGET]: listed };
    for (const file of [...Object.keys(budgetFiles), view]) {
      files[file] = readFileSync(join(repository, file), "utf8");
    }
    write(root, files);
    commit(root, "merged");
    const current = (files[view]?.match(/\$effect\(/g) ?? []).length;
    expect(current).toBeLessThanOrEqual(limit);
    const added = "$effect(() => {});".repeat(limit + 1 - current);
    write(root, { [view]: `${files[view]}\n<script>${added}</script>\n` });
    const result = check(["--root", root, "--base", "HEAD"]);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toEqual([
      `${view}: $effect が ${limit + 1} 個で、決めた数（${limit} 個）を超えた。コントローラーに分けて減らす`,
    ]);
  });
});
