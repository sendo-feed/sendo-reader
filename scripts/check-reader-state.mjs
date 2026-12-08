// ReaderCore から分けた先（packages/core/src/reader/ の下）のクラスが、ユーザーかセッションを自分のフィールドに
// 覚えていないかを確かめる。
//
//   node scripts/check-reader-state.mjs [--root <ディレクトリ>]
//
// 決まり（packages/core/src/reader/context.ts の先頭のコメント）：
// - ログインしている人とセッション（今のログインの中断の合図）は、入れ物（CoreContext）にだけ置く。分けた先は
//   使うたびに入れ物から読む。ログアウトやユーザーの切り替えのあとに、前の人のデータを書かないため
//
// 確かめ方：
// - packages/core/src/reader/ の下の .ts（入れ物の context.ts と、OpenAPI から作った *.gen.ts を除く）の
//   クラスのフィールド（#x も含む）と、コンストラクターの引数のフィールド（private x など）の型を、TypeScript の
//   型の検査器で読む（型を書かずに初期値から決まるものも含む）。ファイルの一番外の変数（let、const、var）も見る
// - その型が、User（packages/core/src/models.ts）、AbortController、AbortSignal を含めば落とす。含むかは、
//   ユニオン、インターセクション、型の引数（Map<string, AbortSignal> など）、名前のないオブジェクトの型
//   （{ user: User } など）の中までたどって見る。名前のあるインターフェースやクラス（CoreContext など）の
//   中は見ない
//
// 型の検査器を使うので、依存（typescript）を入れてから動かす（pnpm check、CI の Lint and unit tests）。
import { existsSync, readdirSync } from "node:fs";
import { join, relative as nativeRelative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const TARGET_DIRECTORY = "packages/core/src/reader";
const CONTEXT = "packages/core/src/reader/context.ts";
const TSCONFIG = "packages/core/tsconfig.json";
const GENERATED = ".gen.ts";
/** 覚えてはいけない型の名前と、その型を定義しているところ（null は TypeScript の lib） */
const FORBIDDEN = new Map([
  ["User", "packages/core/src/models.ts"],
  ["AbortController", null],
  ["AbortSignal", null],
]);

/** root からの相対パス（区切りは、どの OS でも /） */
function relative(from, to) {
  return nativeRelative(from, to).split(sep).join("/");
}

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/** ディレクトリの中の .ts（入れ物と生成したファイルを除く。名前の順） */
function sourceFiles(root, directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(root, path));
    else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(GENERATED) &&
      relative(root, path) !== CONTEXT
    ) {
      files.push(path);
    }
  }
  return files.sort();
}

/** symbol が、覚えてはいけない型か */
function isForbidden(root, symbol) {
  if (symbol === undefined) return false;
  if (!FORBIDDEN.has(symbol.getName())) return false;
  const expected = FORBIDDEN.get(symbol.getName());
  return (symbol.getDeclarations() ?? []).some((declaration) => {
    const file = declaration.getSourceFile();
    if (expected === null)
      return file.hasNoDefaultLib || /[/\\]typescript[/\\]lib[/\\]/.test(file.fileName);
    return relative(root, file.fileName) === expected;
  });
}

/** type が、覚えてはいけない型を含めば、その名前を返す */
function findForbidden(root, checker, type, seen = new Set()) {
  if (seen.has(type)) return null;
  seen.add(type);
  for (const symbol of [type.aliasSymbol, type.getSymbol()]) {
    if (isForbidden(root, symbol)) return symbol.getName();
  }
  const inner = [...(type.aliasTypeArguments ?? [])];
  if (type.isUnionOrIntersection()) inner.push(...type.types);
  if (type.flags & ts.TypeFlags.Object) {
    if (type.objectFlags & ts.ObjectFlags.Reference) inner.push(...checker.getTypeArguments(type));
    if (type.objectFlags & ts.ObjectFlags.Anonymous && type.getCallSignatures().length === 0) {
      for (const property of type.getProperties()) {
        inner.push(checker.getTypeOfSymbol(property));
      }
    }
  }
  for (const child of inner) {
    const found = findForbidden(root, checker, child, seen);
    if (found !== null) return found;
  }
  return null;
}

/** クラスのフィールドと、コンストラクターの引数のフィールド */
function fields(node) {
  const found = [];
  for (const member of node.members) {
    if (ts.isPropertyDeclaration(member)) found.push(member);
    if (ts.isConstructorDeclaration(member)) {
      for (const parameter of member.parameters) {
        if (ts.isParameterPropertyDeclaration(parameter, member)) found.push(parameter);
      }
    }
  }
  return found;
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const directory = join(root, TARGET_DIRECTORY);
  if (!existsSync(directory)) {
    console.error(`${TARGET_DIRECTORY} がない`);
    process.exit(1);
  }
  const files = sourceFiles(root, directory);
  const configPath = join(root, TSCONFIG);
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error !== undefined) {
    console.error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
    process.exit(1);
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, join(root, "packages/core"));
  const program = ts.createProgram(files, parsed.options);
  const checker = program.getTypeChecker();
  const problems = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (source === undefined) continue;
    const report = (name, kind, forbidden) => {
      const { line } = source.getLineAndCharacterOfPosition(name.getStart(source));
      problems.push(
        `${relative(root, file)}:${line + 1}: ${kind} ${name.getText(source)} が ${forbidden} を覚えている`,
      );
    };
    const visit = (node) => {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        for (const field of fields(node)) {
          const forbidden = findForbidden(root, checker, checker.getTypeAtLocation(field.name));
          if (forbidden !== null) report(field.name, "フィールド", forbidden);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    // モジュールの変数（ファイルの一番外の let、const、var）も、クラスのフィールドと同じく見る
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const forbidden = findForbidden(root, checker, checker.getTypeAtLocation(declaration.name));
        if (forbidden !== null) report(declaration.name, "モジュールの変数", forbidden);
      }
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error(
      "ユーザーとセッションは、入れ物（packages/core/src/reader/context.ts の CoreContext）にだけ置き、使うたびに読む",
    );
    process.exit(1);
  }
  console.log(
    `${TARGET_DIRECTORY} のクラス（${files.length} ファイル）は、ユーザーもセッションも覚えていない`,
  );
}

main();
