import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-client-calls.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）。
// 確かめる入力と期待する結果は、$effect の数のラチェットのテスト（check-effect-budget.test.ts）とそろえる
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-client-calls.mjs");
const BUDGET = "scripts/client-call-budget.json";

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

/** core の窓口を count か所で直に呼ぶ部品 */
const component = (count: number, extra = "") =>
  `<script lang="ts">\n  const reader = useReader();\n${"  void reader.client.syncNow();\n".repeat(count)}${extra}</script>\n\n<p>x</p>\n`;

const budget = (files: Record<string, number>) => `${JSON.stringify({ files }, null, 2)}\n`;

function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

function emptyRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "check-client-calls-"));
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

const listed = "apps/web/src/components/Listed.svelte";
const clean = "apps/web/src/routes/Clean.svelte";
const renamed = "apps/web/src/components/Renamed.svelte";

describe("部品から core の窓口を直に呼ぶ箇所の検査", () => {
  // マージ先にあたる 1 つ目のコミット。一覧の部品を 1 つ、窓口を呼ばない部品を 1 つ持つ
  const merged: Record<string, string> = {
    [listed]: component(3),
    [clean]: component(0),
    [BUDGET]: budget({ [listed]: 3 }),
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

  it("一覧の部品の箇所が、一覧の値とちょうど同じなら通る", () => {
    const result = checkChange(() => {});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧にない部品に reader.client.syncNow() を書き足すと落ちる", () => {
    const result = checkChange((root) => write(root, { [clean]: component(1) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${clean}: core の窓口（reader.client）を直に呼んでいる（1 か所）`,
    );
  });

  it("一覧にない、新しく足した部品（components の下の入れ子も）が呼ぶと落ちる", () => {
    const added = "apps/web/src/components/settings/New.svelte";
    const result = checkChange((root) => write(root, { [added]: component(1) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${added}: core の窓口（reader.client）を直に呼んでいる`);
  });

  it("一覧の部品で 1 か所増やすと落ちる", () => {
    const result = checkChange((root) => write(root, { [listed]: component(4) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${listed}: core の窓口（reader.client）を直に呼ぶ箇所が 4 か所で、一覧の値（3 か所）を超えた`,
    );
  });

  it("窓口をコントローラーに渡すだけの箇所も数える", () => {
    const result = checkChange((root) =>
      write(root, { [listed]: component(3, "  const tags = new Tags(reader.client);\n") }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${listed}: core の窓口（reader.client）を直に呼ぶ箇所が 4 か所`,
    );
  });

  it('?.、["client"]、useReader().client、分割代入、間の空白やコメントも数える', () => {
    const extra = [
      "  reader?.client.syncNow();",
      '  reader["client"].syncNow();',
      "  reader?.['client'].syncNow();",
      "  useReader().client.syncNow();",
      "  useReader ( ) /* x */ . client.syncNow();",
      "  reader\n    .client.syncNow();",
      "  reader // x\n    .client.syncNow();",
      "  const { client } = reader;",
      "  const { client: other, workspaceIds } = useReader();",
      "",
    ].join("\n");
    const result = checkChange((root) => write(root, { [clean]: component(0, extra) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${clean}: core の窓口（reader.client）を直に呼んでいる（9 か所）`,
    );
  });

  it("!、as、括弧、useReader?.()、型や $derived や入れ子の分割代入、reader 以外の名前に入れる、も数える", () => {
    const extra = [
      "  reader!.client.syncNow();",
      "  (reader as ReaderState).client.syncNow();",
      "  (reader).client.syncNow();",
      "  useReader?.().client.syncNow();",
      "  const { client: a }: ReaderState = reader;",
      "  const { client: b, prefs: { value } } = reader;",
      "  const { client: c } = $derived(reader);",
      "  const state = useReader();",
      "  let other: ReaderState = $derived(useReader());",
      "",
    ].join("\n");
    const result = checkChange((root) => write(root, { [clean]: component(0, extra) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${clean}: core の窓口（reader.client）を直に呼んでいる（9 か所）`,
    );
  });

  it("reader のあとに空白やコメントがいくら続いても、すぐ数え終える", () => {
    const started = Date.now();
    const gap = `${" ".repeat(50_000)}${"//x\n".repeat(5_000)}`;
    const result = checkChange((root) =>
      write(root, { [clean]: component(0, `  reader${gap}.other; reader${gap}["x"];\n`) }),
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("// が続く行のコメントが、どこにあっても、すぐ数え終える", () => {
    const started = Date.now();
    const slashes = "/".repeat(200);
    const extra = `  const x = { a: 1 } ${"// ".repeat(100)}\n  function f() {\n    return 1;\n  }\n${slashes}\n  reader${slashes}\n.other;\n`;
    const result = checkChange((root) => write(root, { [clean]: component(0, extra) }));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("const や let で始まるだけの名前（constant = useReader()）は数えない", () => {
    const result = checkChange((root) =>
      write(root, {
        [clean]: component(0, "  constant = useReader();\n  letter = useReader();\n"),
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("reader の client でないもの（ほかの名前、clientId、CSS のクラス）は数えない", () => {
    const extra = [
      "  const client = view.request.client;",
      "  myreader.client.syncNow();",
      "  reader.clientId;",
      "  reader.clients;",
      "  const { clientId } = reader;",
      "",
    ].join("\n");
    const result = checkChange((root) =>
      write(root, { [clean]: `${component(0, extra)}<style>.client { color: red; }</style>\n` }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧の部品の箇所を 1 つ減らし、値をそのままにすると、値を下げると出して落ちる", () => {
    const result = checkChange((root) => write(root, { [listed]: component(2) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("値を 3 から 2 に下げる");
  });

  it("一覧の部品の箇所を 1 つ減らし、値も下げれば通る", () => {
    const result = checkChange((root) =>
      write(root, { [listed]: component(2), [BUDGET]: budget({ [listed]: 2 }) }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧の部品が呼ばなくなったら、一覧から消すと出して落ち、消せば通る", () => {
    const kept = checkChange((root) => write(root, { [listed]: component(0) }));
    expect(kept.status).toBe(1);
    expect(kept.stderr).toContain(
      `${listed}: core の窓口（reader.client）を直に呼ばなくなったので`,
    );
    const removed = checkChange((root) =>
      write(root, { [listed]: component(0), [BUDGET]: budget({}) }),
    );
    expect(removed.stderr).toBe("");
    expect(removed.status).toBe(0);
  });

  it("一覧の部品の名前を変えると、古い名前が一覧に残っているとして落ちる", () => {
    const result = checkChange((root) => renameSync(join(root, listed), join(root, renamed)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${listed}: 部品がない`);
    expect(result.stderr).toContain(`${renamed}: core の窓口（reader.client）を直に呼んでいる`);
  });

  it("ラベルなしで、一覧の値を上げると落ちる", () => {
    const result = checkChange((root) =>
      write(root, { [listed]: component(4), [BUDGET]: budget({ [listed]: 4 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${listed}: 一覧の値を 3 から 4 に上げた`);
    expect(result.stderr).toContain("size-budget-raise のラベル");
  });

  it("ラベルなしで、一覧に部品を足すと落ちる", () => {
    const result = checkChange((root) =>
      write(root, { [clean]: component(1), [BUDGET]: budget({ [listed]: 3, [clean]: 1 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${clean}: 一覧に足した（1 か所）`);
  });

  it("ラベルありで、一覧の値を上げると通る", () => {
    const result = checkChange(
      (root) => write(root, { [listed]: component(4), [BUDGET]: budget({ [listed]: 4 }) }),
      { label: true },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ラベルありでも、一覧の値を超えた部品は落ちる", () => {
    const result = checkChange((root) => write(root, { [listed]: component(4) }), {
      label: true,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("一覧の値（3 か所）を超えた");
  });

  it("git がまだ追っていない部品も数える", () => {
    const root = repositoryWith(() => {});
    write(root, { [clean]: component(1) });
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${clean}: core の窓口（reader.client）を直に呼んでいる`);
  });

  it("部品のディレクトリの .ts も数える", () => {
    const helper = "apps/web/src/components/settings/helper.ts";
    const result = checkChange((root) =>
      write(root, { [helper]: "export const run = (reader) => reader.client.syncNow();\n" }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${helper}: core の窓口（reader.client）を直に呼んでいる`);
  });

  it("コントローラー（lib/）、テスト、components と routes の外は数えない", () => {
    const result = checkChange((root) =>
      write(root, {
        "apps/web/src/lib/controller.svelte.ts": component(5),
        "apps/web/src/lib/plain.ts": component(5),
        "apps/web/src/App.svelte": component(5),
        "apps/web/test/helper.svelte.ts": component(5),
        "apps/web/x-embed/Frame.svelte": component(5),
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧の値を 0 にすると、一覧が読めないとして落ちる", () => {
    const result = checkChange((root) =>
      write(root, { [listed]: component(0), [BUDGET]: budget({ [listed]: 0 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("値は正の整数にする");
  });

  it("比べる相手のコミット（HEAD^1）を取れていなければ、見つけた超過も出して落ちる", () => {
    const root = emptyRepository();
    write(root, { [listed]: component(4), [BUDGET]: budget({ [listed]: 3 }) });
    commit(root, "only");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("一覧の値（3 か所）を超えた");
    expect(result.stderr).toContain("比べる相手のコミット（HEAD^1）が見つからない");
  });

  it("比べる相手の一覧が読めなければ落ちる", () => {
    const root = emptyRepository();
    write(root, { [listed]: component(3), [BUDGET]: "{" });
    commit(root, "broken");
    write(root, { [BUDGET]: budget({ [listed]: 3 }) });
    commit(root, "fixed");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`比べる相手の ${BUDGET} が読めない`);
  });

  it("--base を渡さなければ、origin/main との分岐点と比べ、上げたことは知らせるだけで通す", () => {
    const root = emptyRepository();
    write(root, merged);
    commit(root, "merged");
    write(root, { [listed]: component(4), [BUDGET]: budget({ [listed]: 4 }) });
    commit(root, "change");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD^1"]);
    const result = check(["--root", root]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`${listed}: 一覧の値を 3 から 4 に上げた`);
  });

  it("比べる相手に一覧がなければ（一覧を入れる PR）、上げたかは比べない", () => {
    const root = emptyRepository();
    write(root, { [listed]: component(3) });
    commit(root, "before");
    write(root, { [BUDGET]: budget({ [listed]: 3 }) });
    commit(root, "budget");
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});

describe("今のリポジトリの、部品から core の窓口を直に呼ぶ箇所", () => {
  /** 今のリポジトリの一覧と、一覧の部品を写したリポジトリ（マージ先にあたる 1 つ目のコミット） */
  function copied() {
    const root = emptyRepository();
    const text = readFileSync(join(repository, BUDGET), "utf8");
    const files: Record<string, string> = { [BUDGET]: text };
    for (const file of Object.keys(JSON.parse(text).files)) {
      files[file] = readFileSync(join(repository, file), "utf8");
    }
    write(root, files);
    commit(root, "merged");
    return { root, files };
  }

  it("今のリポジトリは通る", () => {
    // CI の checkout は origin/main を取らないので、比べない知らせが出ることがある
    const result = check([]);
    expect(result.stderr).not.toContain("超えた");
    expect(result.stderr).not.toContain("直に呼んでいる");
    expect(result.status).toBe(0);
  });

  it("一覧にない部品（Icon.svelte）に reader.client.syncNow() を書き足すと落ちる", () => {
    const { root } = copied();
    const icon = "apps/web/src/components/Icon.svelte";
    const original = readFileSync(join(repository, icon), "utf8");
    write(root, {
      [icon]: original.replace(
        "</script>",
        "  const reader = useReader();\n  void reader.client.syncNow();\n</script>",
      ),
    });
    const result = check(["--root", root, "--base", "HEAD"]);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toEqual([
      `${icon}: core の窓口（reader.client）を直に呼んでいる（1 か所）。コントローラー（apps/web/src/lib/）を通す`,
    ]);
  });

  it("一覧は空。最後まで一覧にあった ArticleView.svelte に 1 か所書き足すと、一覧にない部品として落ちる", () => {
    const { root, files } = copied();
    expect(JSON.parse(files[BUDGET] ?? "").files).toEqual({});
    const view = "apps/web/src/components/ArticleView.svelte";
    const original = readFileSync(join(repository, view), "utf8");
    write(root, { [view]: `${original}\n<script>void reader.client.syncNow();</script>\n` });
    const result = check(["--root", root, "--base", "HEAD"]);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toEqual([
      `${view}: core の窓口（reader.client）を直に呼んでいる（1 か所）。コントローラー（apps/web/src/lib/）を通す`,
    ]);
  });
});
