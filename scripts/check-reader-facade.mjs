// ReaderCore（packages/core/src/reader.ts）が、分けた先に任せる窓口だけになっているかを確かめる。
//
//   node scripts/check-reader-facade.mjs [--root <ディレクトリ>]
//
// 決まり（packages/core/src/reader.ts の先頭のコメント）：
// - ReaderCore のメソッドは、分けた先（packages/core/src/reader/ の下）に任せる 1 行の窓口だけにする。条件、DB や
//   API の呼び出し、引数の既定値などの処理は、分けた先に書く
// - reader.ts には、窓口のクラスと、型、import と export だけを置く（関数や変数を置かない）
//
// 確かめ方（TypeScript の構文の木を読む。型の検査器は使わない）：
// - ReaderCore のメソッド、ゲッター、セッターの本体は、文が 1 つだけ。その文は `return 呼び出し;` か `呼び出し;`
// - 呼び出しは `this.#フィールド.メソッド(引数, …)`。引数は、そのメソッドの引数の名前をそのまま渡すだけ（式や
//   リテラルを書かない）
// - 静的なメソッドは、`return new ReaderCore(引数, await 関数(引数.名前))` の形だけを通す（open が、手元の DB を
//   読んでから作る）。関数は import した名前
// - メソッドの引数に、既定値と分割代入を書かない
// - フィールドは、初期値のない readonly の # のフィールドだけ（分けた先を持つ。コンストラクターで入れる）
// - コンストラクター（入れ物と分けた先を作る）は見ない
// - reader.ts の一番外に、関数、変数、クラス（ReaderCore のほか）、そのほかの文を書かない
//
// 型の検査器は使わないが、構文を読むのに typescript を使うので、依存を入れてから動かす（pnpm check、CI の
// Lint and unit tests）。
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const FACADE = "packages/core/src/reader.ts";
const CLASS_NAME = "ReaderCore";

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

function hasModifier(node, kind) {
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind);
}

/** 引数の名前の一覧（既定値や分割代入があれば null） */
function parameterNames(member) {
  const names = new Set();
  for (const parameter of member.parameters) {
    if (!ts.isIdentifier(parameter.name) || parameter.initializer !== undefined) return null;
    names.add(parameter.name.text);
  }
  return names;
}

/** 引数をそのまま渡しているか */
function isParameter(node, names) {
  return ts.isIdentifier(node) && names.has(node.text);
}

/** `this.#フィールド.メソッド(引数…)` か */
function isDelegation(expression, names) {
  if (!ts.isCallExpression(expression)) return false;
  if (expression.questionDotToken !== undefined || expression.typeArguments !== undefined) {
    return false;
  }
  const callee = expression.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken !== undefined) return false;
  if (!ts.isIdentifier(callee.name)) return false;
  const target = callee.expression;
  if (
    !ts.isPropertyAccessExpression(target) ||
    target.expression.kind !== ts.SyntaxKind.ThisKeyword ||
    !ts.isPrivateIdentifier(target.name)
  ) {
    return false;
  }
  return expression.arguments.every((argument) => isParameter(argument, names));
}

/** 静的なメソッドの `new ReaderCore(引数, await 関数(引数.名前))` か */
function isStaticConstruction(expression, names) {
  if (!ts.isNewExpression(expression)) return false;
  if (!ts.isIdentifier(expression.expression) || expression.expression.text !== CLASS_NAME) {
    return false;
  }
  const simple = (node) =>
    isParameter(node, names) ||
    (ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.name) &&
      isParameter(node.expression, names));
  return (expression.arguments ?? []).every(
    (argument) =>
      simple(argument) ||
      (ts.isAwaitExpression(argument) &&
        ts.isCallExpression(argument.expression) &&
        ts.isIdentifier(argument.expression.expression) &&
        argument.expression.arguments.every(simple)),
  );
}

/** メソッドの本体が窓口だけか。違えば、そのわけを返す */
function facadeProblem(member) {
  const names = parameterNames(member);
  if (names === null) return "引数に既定値か分割代入がある（分けた先に書く）";
  if (member.body === undefined) return null;
  const statements = member.body.statements;
  if (statements.length !== 1) return `文が ${statements.length} つある（窓口は 1 つの文だけ）`;
  const [statement] = statements;
  let expression;
  if (ts.isReturnStatement(statement)) expression = statement.expression;
  else if (ts.isExpressionStatement(statement)) expression = statement.expression;
  if (expression === undefined) return "return か呼び出しの文でない";
  const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
  if (isStatic ? isStaticConstruction(expression, names) : isDelegation(expression, names)) {
    return null;
  }
  return isStatic
    ? "new ReaderCore(引数, await 関数(引数.名前)) の形でない"
    : "this.#分けた先.メソッド(引数…) の形でない（引数は、そのまま渡す）";
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const path = join(root, FACADE);
  if (!existsSync(path)) {
    console.error(`${FACADE} がない`);
    process.exit(1);
  }
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const problems = [];
  const report = (node, message) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    problems.push(`${FACADE}:${line + 1}: ${message}`);
  };
  let found = false;
  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement)
    ) {
      continue;
    }
    if (ts.isClassDeclaration(statement) && statement.name?.text === CLASS_NAME) {
      found = true;
      for (const member of statement.members) {
        const name = member.name?.getText(source) ?? "(名前なし)";
        if (ts.isConstructorDeclaration(member)) continue;
        if (ts.isPropertyDeclaration(member)) {
          if (
            !ts.isPrivateIdentifier(member.name) ||
            !hasModifier(member, ts.SyntaxKind.ReadonlyKeyword) ||
            member.initializer !== undefined
          ) {
            report(member, `フィールド ${name} は、初期値のない readonly の # のフィールドにする`);
          }
          continue;
        }
        if (
          ts.isMethodDeclaration(member) ||
          ts.isGetAccessorDeclaration(member) ||
          ts.isSetAccessorDeclaration(member)
        ) {
          const problem = facadeProblem(member);
          if (problem !== null) report(member, `${name}: ${problem}`);
          continue;
        }
        report(member, `${name}: 窓口のクラスに置けないもの`);
      }
      continue;
    }
    report(statement, "窓口のクラス、型、import、export のほかは、reader.ts に置かない");
  }
  if (!found) problems.push(`${FACADE}: クラス ${CLASS_NAME} がない`);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error(
      "ReaderCore のメソッドは、分けた先（packages/core/src/reader/）に任せる 1 行の窓口だけにする",
    );
    process.exit(1);
  }
  console.log(`${FACADE} の ${CLASS_NAME} は、分けた先に任せる窓口だけ`);
}

main();
