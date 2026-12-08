import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-reader-facade.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/check-reader-facade.mjs");
const FACADE = "packages/core/src/reader.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の reader.ts の before を after に替えて写したディレクトリ */
function changed(before: string, after: string): string {
  const source = readFileSync(join(repository, FACADE), "utf8");
  expect(source).toContain(before);
  const root = mkdtempSync(join(tmpdir(), "check-reader-facade-"));
  directories.push(root);
  mkdirSync(join(root, "packages/core/src"), { recursive: true });
  writeFileSync(join(root, FACADE), source.replace(before, after));
  return root;
}

function check(root?: string) {
  const result = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

const IS_SIGNED_IN = `  isSignedIn(): boolean {
    return this.#login.isSignedIn();
  }`;
const LIST_SAVED_PAGES = `  listSavedPages(hideStarred?: boolean): Promise<SavedPage[]> {
    return this.#queries.listSavedPages(hideStarred);
  }`;

describe("scripts/check-reader-facade.mjs", () => {
  it("今のリポジトリは通る", () => {
    expect(check()).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([
    [
      "条件の文を足す",
      IS_SIGNED_IN,
      `  isSignedIn(): boolean {
    if (this.#ctx.user === null) return false;
    return this.#login.isSignedIn();
  }`,
      "isSignedIn: 文が 2 つある",
    ],
    [
      "条件の式で返す",
      IS_SIGNED_IN,
      `  isSignedIn(): boolean {
    return this.#ctx.user === null ? false : this.#login.isSignedIn();
  }`,
      "isSignedIn: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "入れ物から直接読む",
      IS_SIGNED_IN,
      `  isSignedIn(): boolean {
    return this.#ctx.user !== null;
  }`,
      "isSignedIn: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "DB を直接読む",
      LIST_SAVED_PAGES,
      `  listSavedPages(hideStarred?: boolean): Promise<SavedPage[]> {
    return listSavedPages(this.#ctx.db, hideStarred);
  }`,
      "listSavedPages: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "API を呼ぶ",
      IS_SIGNED_IN,
      `  isSignedIn(): boolean {
    return this.#ctx.api.me(this.#ctx.session);
  }`,
      "isSignedIn: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "引数を式にして渡す",
      LIST_SAVED_PAGES,
      `  listSavedPages(hideStarred?: boolean): Promise<SavedPage[]> {
    return this.#queries.listSavedPages(!hideStarred);
  }`,
      "listSavedPages: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "引数の既定値",
      LIST_SAVED_PAGES,
      `  listSavedPages(hideStarred = false): Promise<SavedPage[]> {
    return this.#queries.listSavedPages(hideStarred);
  }`,
      "listSavedPages: 引数に既定値か分割代入がある",
    ],
    [
      "await して返す",
      IS_SIGNED_IN,
      `  async isSignedIn(): Promise<boolean> {
    return await this.#login.isSignedIn();
  }`,
      "isSignedIn: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "状態を持つフィールド",
      "  readonly #ctx: CoreContext;",
      "  readonly #ctx: CoreContext;\n  #syncing: Promise<void> | null = null;",
      "フィールド #syncing は、初期値のない readonly の # のフィールドにする",
    ],
    [
      "private のメソッド",
      IS_SIGNED_IN,
      `${IS_SIGNED_IN}

  #signedIn(): boolean {
    return this.#login.isSignedIn() && this.#login.isSignedIn();
  }`,
      "#signedIn: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "一番外の関数",
      "export interface ReaderCoreOptions {",
      "function helper(): void {}\n\nexport interface ReaderCoreOptions {",
      "窓口のクラス、型、import、export のほかは、reader.ts に置かない",
    ],
    [
      "open で、作る前に処理をする",
      "    return new ReaderCore(options, await openStoredState(options.db));",
      "    await openStoredState(options.db);\n    return new ReaderCore(options, await openStoredState(options.db));",
      "open: 文が 2 つある",
    ],
  ])("%s と落ちる", (_, before, after, message) => {
    const result = check(changed(before, after));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("窓口のメソッドを足すのは通す", () => {
    const root = changed(
      IS_SIGNED_IN,
      `${IS_SIGNED_IN}

  setOpenListAgain(scope: ArticleScope | null, opened: OpenedList): void {
    this.#content.setOpenList(scope, opened);
  }`,
    );
    expect(check(root)).toMatchObject({ status: 0 });
  });
});
