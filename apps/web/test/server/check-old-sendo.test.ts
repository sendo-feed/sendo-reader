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
// 検査の対象（scripts/check-old-sendo.mjs の TARGET_DIRECTORIES と同じ）
const targets = ["packages/core/src", "apps/web/src", "apps/web/sw", "apps/web/server"];
const PULL = "packages/core/src/sync/pull.ts";
const ADMIN = "packages/core/src/admin.ts";
// このファイルも言い回しを含むので、検査の対象には入れない（対象は本番のコードだけ）
const marker = ["check-old-sendo", "手元に残った行"].join(": ");

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の対象のディレクトリを写したディレクトリ（ほかのファイルも置ける） */
function copied(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "check-old-sendo-"));
  directories.push(root);
  for (const directory of targets) {
    cpSync(join(repository, directory), join(root, directory), { recursive: true });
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

/** ファイルの最後に足した行の行番号 */
function append(root: string, file: string, text: string): number {
  appendFileSync(join(root, file), text);
  return readFileSync(join(root, file), "utf8").split("\n").length - 1;
}

function appendToPull(root: string, text: string): number {
  return append(root, PULL, text);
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
    // sendo-reader#643 で足した書き方
    "互換のため、項目がなければ null にする",
    "後方互換を保つ",
    "以前の sendo では",
    "以前の版の Sendo が返さない",
    "以前のサーバーでは 404",
    "古いサーバーが相手なら",
    "sendo v41 より前",
    "Sendo 41.2 未満では",
    "Sendo がまだ返さないとき",
    "サーバーがまだ対応していなければ",
    "before Sendo v41",
    "legacy server omits it",
    "older servers omit it",
    "a previous version of sendo",
    "keep the legacy response shape",
    "for backward compatibility",
    "以前のバージョンの sendo では",
    "古いバージョンの Sendo",
    "Sendo 41 より古い",
    "sendo が v41 より前なら",
    "Sendo before v41",
    "旧 API の応答",
    "an old API version",
    "const x = reader.feeds ?? null; // 互換のため",
    "サーバーがまだ対応していません",
    "sendo がまだ返されない項目",
    "Sendo がまだ送られないとき",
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

  it.each([
    // reader 自身の前の版（prefs の LEGACY_KEY など）
    "const legacy = readStored(LEGACY_KEY);",
    "// the legacy prefs key of an older sendo-reader",
    "// 以前の値に戻す",
    // sendo の版ではない、その時の状態
    "// sendo がまだ記事を取っていない",
    "// サーバーが返す一覧",
    "// サーバーがまだ返していない応答を待つ間",
    "// sendo がまだ知らない操作",
    // reader 自身やブラウザーとの互換
    "// 前の版の reader との互換のため",
    "// Safari 15 との互換のため",
    "// backward compatibility with the older reader",
    "<p>Older than 1 day</p>",
  ])("「%s」は言い回しに当たらない", (text) => {
    const root = copied();
    appendToPull(root, `${text}\n`);
    expect(check(root).status).toBe(0);
  });

  it("packages/core に「互換のため、項目がなければ null にする」と書くと、ファイルと行を挙げて落ちる", () => {
    const root = copied();
    const line = append(root, ADMIN, "// 互換のため、項目がなければ null にする\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${ADMIN}:${line}: 古い sendo のための言い回し`);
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

  it("admin.ts に「古い sendo では」と書くと、ファイルと行を挙げて落ちる", () => {
    const root = copied();
    const line = append(root, ADMIN, "// 古い sendo では 404\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${ADMIN}:${line}: 古い sendo のための言い回し`);
  });

  it.each([
    [
      "apps/web/src/routes/System.svelte",
      "<!-- この sendo は System の画面に対応していません -->\n",
    ],
    ["apps/web/src/lib/new-file.ts", "// 前の版の sendo が返さない\n"],
    ["apps/web/sw/new-file.ts", "// 古い sendo では\n"],
    ["apps/web/server/new-file.mjs", "// older sendo omits it\n"],
    ["packages/core/src/deep/nested/new-file.js", "// 旧 Sendo に戻った場合\n"],
  ])("4 つのディレクトリの下の %s でも落ちる", (file, text) => {
    const root = copied();
    mkdirSync(dirname(join(root, file)), { recursive: true });
    appendFileSync(join(root, file), text);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${file}:`);
  });

  it("生成したファイル（*.gen.ts）と、対象の外の拡張子・ディレクトリのファイルは見ない", () => {
    const root = copied({
      "packages/core/src/api/new.gen.ts": "// 前の版の sendo が取った標本では null\n",
      "packages/core/src/api/new.json": '{"description": "古い sendo は 404"}\n',
      "packages/core/test/fake.ts": "// 古い sendo のふり\n",
    });
    expect(check(root).status).toBe(0);
  });

  it.each(targets)("対象のディレクトリ %s がなければ落ちる", (directory) => {
    const root = copied();
    rmSync(join(root, directory), { recursive: true });
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${directory}: 対象のディレクトリがない`);
  });
});
