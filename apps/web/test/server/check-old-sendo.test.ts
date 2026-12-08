import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-old-sendo.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-old-sendo.mjs");
// 検査の対象（scripts/check-old-sendo.mjs の TARGET_FILES と同じ）
const targets = [
  "packages/core/src/api/feed-fetch-state.ts",
  "packages/core/src/api/sync-contract.ts",
  "packages/core/src/db/workspaces.ts",
  "packages/core/src/reader.ts",
  "packages/core/src/sync/ops.ts",
  "packages/core/src/sync/page.ts",
  "packages/core/src/sync/pull.ts",
  "packages/core/src/sync/queue.ts",
  "packages/core/src/sync/scheduler.ts",
];
const PULL = "packages/core/src/sync/pull.ts";
// このファイルも言い回しを含むので、検査の対象には入れない（対象は本番のコードだけ）
const marker = ["check-old-sendo", "手元に残った行"].join(": ");

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の対象のファイルを写したディレクトリ（ほかのファイルも置ける） */
function copied(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "check-old-sendo-"));
  directories.push(root);
  for (const file of targets) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(repository, file), join(root, file));
  }
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

function check(root?: string) {
  const result = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

/** pull.ts の最後に足した行の行番号 */
function appendToPull(root: string, text: string): number {
  appendFileSync(join(root, PULL), text);
  return readFileSync(join(root, PULL), "utf8").split("\n").length - 1;
}

describe("古い sendo のための分岐の検査", () => {
  it("今のリポジトリは通る", () => {
    const result = check();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("sync/pull.ts に「古い sendo では」と書くと、ファイルと行を挙げて落ちる", () => {
    const root = copied();
    expect(check(root).status).toBe(0);
    const line = appendToPull(root, "// 古い sendo では、項目がない\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${PULL}:${line}: 古い sendo のための言い回し`);
  });

  it.each([
    "古い Sendo が相手なら",
    "古い版の sendo では",
    "前の版の sendo が返さない",
    "対応する前の sendo は配らない",
    "対応前の Sendo に戻った",
    "旧 Sendo に戻った場合",
    "未対応の Sendo からは null",
    "対応していない sendo では",
    "設定を配る前の版の sendo",
    "the older Sendo omits it",
    // この PR より前に、対象のファイルにあった書き方
    "接続先の Sendo は購読先の省略に対応していません",
    "接続先の Sendo は、自動のタグを付けない設定に対応していません",
    "ワークスペースに対応した Sendo と同期してください",
    "デフォルトに対応した Sendo と同期してください",
    "同期後に接続先が旧版へ切り替わっていても",
    "旧版への切り戻しから戻ると",
    "sendo が対応した版に替わった",
    "配る前の版なら false",
    "版を戻している間に",
  ])("言い回し「%s」で落ちる", (phrase) => {
    const root = copied();
    appendToPull(root, `// ${phrase}\n`);
    expect(check(root).status).toBe(1);
  });

  it("古い reader や古い記事のことは、言い回しに当たらない", () => {
    const root = copied();
    appendToPull(root, "// 前の版の reader で置いた購読。古い記事の記事のタグを補う\n");
    expect(check(root).status).toBe(0);
  });

  it("手元に残った行を読むための記述は、その行かすぐ前の行の印で通り、印のない行だけを挙げる", () => {
    const root = copied();
    appendToPull(root, `// 前の版の sendo から受けた行は null のまま（${marker}）\n`);
    appendToPull(root, `// ${marker}\n// 前の版の sendo から受けた行を読む\n`);
    expect(check(root).status).toBe(0);

    // 2 行前の印では通らない
    const line = appendToPull(root, `// ${marker}\n\n// 前の版の sendo から受けた行を読む\n`);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${PULL}:${line}:`);
    expect(result.stderr.match(/古い sendo のための言い回し/g)).toHaveLength(1);
  });

  it("対象の外のファイル（sendo-feed/sendo-reader#548 で広げる）は、まだ見ない", () => {
    const root = copied({ "packages/core/src/admin.ts": "// 古い sendo では 404\n" });
    expect(check(root).status).toBe(0);
  });

  it("対象のファイルがなければ落ちる", () => {
    const root = copied();
    rmSync(join(root, PULL));
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${PULL}: 対象のファイルがない`);
  });
});
