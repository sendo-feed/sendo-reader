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
    [
      "open で、import していない関数を待つ",
      "    return new ReaderCore(options, await openStoredState(options.db));",
      "    return new ReaderCore(options, await options.load(options.db));",
      "open: new ReaderCore(引数, await import した関数(引数.名前)) の形でない",
    ],
    [
      "open で、分けた先に任せる",
      "    return new ReaderCore(options, await openStoredState(options.db));",
      "    return this.#login.open(options);",
      "open: new ReaderCore(引数, await import した関数(引数.名前)) の形でない",
    ],
    ["本体が空", IS_SIGNED_IN, "  isSignedIn(): boolean {}", "isSignedIn: 文が 0 つある"],
    [
      "入れ物の状態を変える",
      IS_SIGNED_IN,
      `  isSignedIn(user: User | null): void {
    this.#ctx.setUser(user);
  }`,
      "isSignedIn: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "受けた引数を渡さない",
      LIST_SAVED_PAGES,
      `  listSavedPages(hideStarred?: boolean): Promise<SavedPage[]> {
    return this.#queries.listSavedPages();
  }`,
      "listSavedPages: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "async にする",
      IS_SIGNED_IN,
      `  async isSignedIn(): Promise<boolean> {
    return this.#login.isSignedIn();
  }`,
      "isSignedIn: async にしない",
    ],
    [
      "ゲッターに条件を書く",
      IS_SIGNED_IN,
      `${IS_SIGNED_IN}

  get signedIn(): boolean {
    return this.#login.isSignedIn() || this.#login.isSignedIn();
  }`,
      "signedIn: this.#分けた先.メソッド(引数…) の形でない",
    ],
    [
      "extends",
      "export class ReaderCore {",
      "export class ReaderCore extends Object {",
      "ReaderCore に extends と implements を書かない",
    ],
    [
      "メソッドのデコレーター",
      IS_SIGNED_IN,
      `  @logged
${IS_SIGNED_IN}`,
      "isSignedIn: デコレーターを付けない",
    ],
    [
      "計算した名前のメンバー",
      IS_SIGNED_IN,
      `${IS_SIGNED_IN}

  [String(Date.now())](): boolean {
    return this.#login.isSignedIn();
  }`,
      "計算した名前のメンバーを書かない",
    ],
    [
      "コンストラクターで、分けた先をその場の処理にすり替える",
      "    this.#queries = new LocalQueries(this.#ctx, this.#translations);",
      "    this.#queries = { listFolders: () => [] } as unknown as LocalQueries;",
      "コンストラクター: this.#フィールド = new import した名前(…)",
    ],
    [
      "コンストラクターで、関数を渡す",
      "    this.#queries = new LocalQueries(this.#ctx, this.#translations);",
      "    this.#queries = new LocalQueries(this.#ctx, { overlay: (a: Article) => ({ ...a }) } as never);",
      "コンストラクター: 矢印関数は、本体が this.#分けた先.メソッド(引数) だけのものにする",
    ],
    [
      "コンストラクターで、条件を書く",
      "    this.#ctx.setUser(stored.user);",
      "    if (stored.user !== null) this.#ctx.setUser(stored.user);",
      "コンストラクター: this.#フィールド = new import した名前(…)",
    ],
    [
      "コンストラクターで、DB を呼ぶ",
      "this.#queries = new LocalQueries(this.#ctx, this.#translations);",
      'this.#queries = new LocalQueries(this.#ctx, options.db.run("delete from feeds") as never);',
      "コンストラクター: 呼び出しは import した関数だけにする",
    ],
    [
      "コンストラクターで、分けた先の処理を走らせる",
      "this.#queries = new LocalQueries(this.#ctx, this.#translations);",
      "this.#queries = new LocalQueries(this.#ctx, this.#login.signOut() as never);",
      "コンストラクター: 呼び出しは import した関数だけにする",
    ],
    [
      "コンストラクターで、import していないクラスを作る",
      "this.#queries = new LocalQueries(this.#ctx, this.#translations);",
      "this.#queries = new Proxy(this.#translations, {}) as never;",
      "コンストラクター: this.#フィールド = new import した名前(…)",
    ],
    [
      "コンストラクターで、入れ物に条件の式を入れる",
      "this.#ctx.setUser(stored.user);",
      'this.#ctx.setUser(stored.user?.id === "x" ? null : stored.user);',
      "コンストラクター: 入れ物には、開いたときに読んだ状態（引数.名前）をそのまま入れる",
    ],
    [
      "コンストラクターで、代入を書く",
      "this.#queries = new LocalQueries(this.#ctx, this.#translations);",
      "this.#queries = new LocalQueries(this.#ctx, (stored.user = null) as never);",
      "コンストラクター: 代入とコンマ演算子を書かない",
    ],
    [
      "コンストラクターで、コンマ演算子を書く",
      "this.#queries = new LocalQueries(this.#ctx, this.#translations);",
      "this.#queries = new LocalQueries(this.#ctx, (stored.lastOpId, this.#translations));",
      "コンストラクター: 代入とコンマ演算子を書かない",
    ],
    [
      "open を通らずに作る静的なメソッド",
      "  /** DB のマイグレーションを当て",
      `  static create(options: ReaderCoreOptions, stored: StoredState): ReaderCore {
    return new ReaderCore(options, stored);
  }

  /** DB のマイグレーションを当て`,
      "create: new ReaderCore(引数, await import した関数(引数.名前)) の形でない",
    ],
    [
      "コンストラクターの引数のフィールド",
      "  private constructor(options: ReaderCoreOptions, stored: StoredState) {",
      "  private constructor(options: ReaderCoreOptions, public readonly stored: StoredState) {",
      "コンストラクターの引数に、フィールドやデコレーターを書かない",
    ],
    [
      "一番外の変数",
      "export interface ReaderCoreOptions {",
      "export const LIMIT = 1;\n\nexport interface ReaderCoreOptions {",
      "窓口のクラス、型、import、export のほかは、reader.ts に置かない",
    ],
  ])("%s と落ちる", (_, before, after, message) => {
    const result = check(changed(before, after));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("変更の通知を入れ物に任せる窓口は通す", () => {
    expect(readFileSync(join(repository, FACADE), "utf8")).toContain(
      "    return this.#ctx.onChange(listener);",
    );
    expect(check()).toMatchObject({ status: 0 });
  });

  it("残りの引数をそのまま渡す窓口と、ゲッターの窓口は通す", () => {
    const root = changed(
      IS_SIGNED_IN,
      `${IS_SIGNED_IN}

  markMany(...ids: string[]): Promise<void> {
    return this.#articles.markMany(...ids);
  }

  get signedIn(): boolean {
    return this.#login.isSignedIn();
  }`,
    );
    expect(check(root)).toMatchObject({ status: 0 });
  });

  it("--root に値がなければ落ちる", () => {
    const result = spawnSync(process.execPath, [script, "--root"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--root にディレクトリを渡す");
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
