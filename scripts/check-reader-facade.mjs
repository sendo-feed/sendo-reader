// ReaderCore（packages/core/src/reader.ts）が、分けた先に任せる窓口だけになっているかを確かめる。
//
//   node scripts/check-reader-facade.mjs [--root <ディレクトリ>]
//
// 決まり（packages/core/src/reader.ts の先頭のコメント）：
// - ReaderCore のメソッドは、分けた先（packages/core/src/reader/ の下）に任せる 1 行の窓口だけにする。条件、DB や
//   API の呼び出し、引数の既定値などの処理は、分けた先に書く
// - コンストラクターは、入れ物（CoreContext）と分けた先を作って入れるだけにする
// - reader.ts には、窓口のクラスと、型、import と export だけを置く（関数や変数を置かない）
//
// 確かめ方（TypeScript の構文の木を読む。型の検査器は使わない）：
// - クラス：extends・implements の節、デコレーター（クラス、メンバー、引数）、計算した名前のメンバーを書かない
// - メソッド、ゲッター、セッター：async（静的なメソッドのほか）とジェネレーターにしない。引数に既定値と分割代入を書かない。本体は文が
//   1 つだけで、`return 呼び出し;` か `呼び出し;`
//   - 呼び出しは `this.#分けた先.メソッド(引数, …)`。引数は、受けた引数を、宣言と同じ順に過不足なく、そのまま渡す
//     （残りの引数は `...名前` で渡す）。入れ物（#ctx）に任せてよいのは、変更の通知（CONTEXT_METHODS）だけ
//   - 静的なメソッドは、`return new ReaderCore(引数, await 関数(引数.名前))` の形だけ（open が、手元の DB を読んで
//     から作る）。関数は import した名前で、待つ呼び出しが 1 つ以上要る（open を通らずに作る口を作らせない）
// - フィールド：初期値のない readonly の # のフィールドだけ（分けた先を持つ。コンストラクターで入れる）
// - コンストラクター：引数のフィールド（private x など）を作らない。文は次の形だけ
//   - `this.#フィールド = new 名前(…);` か `const 名前 = new 名前(…);`（分けた先を作る。名前は import したクラス）
//   - `this.#ctx.メソッド(引数.名前);`（開いたときに読んだ状態を、そのまま入れ物に入れる。
//     CONSTRUCTOR_CONTEXT_METHODS だけ）
//   - new の引数に書いてよいのは、値（引数、そのプロパティ、this の # のフィールド、リテラル、オブジェクト、
//     スプレッド、??、条件の式）と、import した関数の呼び出し（API の窓口を作る）と、本体が
//     `this.#分けた先.メソッド(引数)` だけの矢印関数（入れ物に、ログインの確かめを渡す）。ほかの呼び出し、関数、
//     クラス、代入、コンマ演算子、await、要素のアクセスを書かない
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
/** 入れ物のフィールド */
const CONTEXT_FIELD = "#ctx";
/** 窓口のメソッドが、入れ物に任せてよいメソッド（変更の通知） */
// 変更の通知、操作を断られた知らせ、版が合わないと断られた知らせ（docs/decisions/local-first.md の 7）
const CONTEXT_METHODS = new Set(["onChange", "onReject", "onApiVersionRefusal"]);
/** コンストラクターが、入れ物に呼んでよいメソッド（開いたときに読んだ状態を入れる） */
const CONSTRUCTOR_CONTEXT_METHODS = new Set(["setUser", "resumeOperations"]);

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") {
      const value = argv[++i];
      if (value === undefined || value === "") throw new Error("--root にディレクトリを渡す");
      options.root = resolve(value);
    } else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

function hasModifier(node, kind) {
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind);
}

function hasDecorators(node) {
  return ts.canHaveDecorators(node) && (ts.getDecorators(node) ?? []).length > 0;
}

/** import した名前の一覧 */
function importedNames(source) {
  const names = new Set();
  for (const statement of source.statements) {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
    if (clause === undefined || clause.isTypeOnly) continue;
    if (clause.name !== undefined) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
    else
      for (const element of bindings.elements)
        if (!element.isTypeOnly) names.add(element.name.text);
  }
  return names;
}

/** `this.#名前` なら名前（# を含む）、違えば null */
function privateFieldOf(node) {
  return ts.isPropertyAccessExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ThisKeyword &&
    ts.isPrivateIdentifier(node.name)
    ? node.name.text
    : null;
}

/**
 * `this.#分けた先.メソッド(引数…)` で、受けた引数（parameters）を同じ順に過不足なく渡しているか。
 * contextMethods は、入れ物に任せてよいメソッド
 */
function isDelegation(expression, parameters, contextMethods) {
  if (!ts.isCallExpression(expression)) return false;
  if (expression.questionDotToken !== undefined || expression.typeArguments !== undefined) {
    return false;
  }
  const callee = expression.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken !== undefined) return false;
  if (!ts.isIdentifier(callee.name)) return false;
  const field = privateFieldOf(callee.expression);
  if (field === null) return false;
  if (field === CONTEXT_FIELD && !contextMethods.has(callee.name.text)) return false;
  if (expression.arguments.length !== parameters.length) return false;
  return expression.arguments.every((argument, i) => {
    const parameter = parameters[i];
    const name = parameter.name.text;
    if (parameter.dotDotDotToken !== undefined) {
      return (
        ts.isSpreadElement(argument) &&
        ts.isIdentifier(argument.expression) &&
        argument.expression.text === name
      );
    }
    return ts.isIdentifier(argument) && argument.text === name;
  });
}

/** 静的なメソッドの `new ReaderCore(引数, await 関数(引数.名前))` か */
function isStaticConstruction(expression, parameters, imported) {
  if (!ts.isNewExpression(expression)) return false;
  if (!ts.isIdentifier(expression.expression) || expression.expression.text !== CLASS_NAME) {
    return false;
  }
  const names = new Set(parameters.map((parameter) => parameter.name.text));
  const isParameter = (node) => ts.isIdentifier(node) && names.has(node.text);
  const simple = (node) =>
    isParameter(node) ||
    (ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.name) &&
      isParameter(node.expression));
  const awaited = (argument) =>
    ts.isAwaitExpression(argument) &&
    ts.isCallExpression(argument.expression) &&
    argument.expression.typeArguments === undefined &&
    ts.isIdentifier(argument.expression.expression) &&
    imported.has(argument.expression.expression.text) &&
    argument.expression.arguments.every(simple);
  const args = expression.arguments ?? [];
  // 手元の DB を読むのを待たずに作る口（open を通らない）を作らせない
  return args.some(awaited) && args.every((argument) => simple(argument) || awaited(argument));
}

/** メソッドの本体が窓口だけか。違えば、そのわけを返す */
function facadeProblem(member, imported) {
  const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
  // 静的なメソッド（open）は、手元の DB を読むのを待ってから作るので async にしてよい
  if (!isStatic && hasModifier(member, ts.SyntaxKind.AsyncKeyword)) {
    return "async にしない（分けた先に書く）";
  }
  if (member.asteriskToken !== undefined) return "ジェネレーターにしない";
  for (const parameter of member.parameters) {
    if (hasDecorators(parameter)) return "引数にデコレーターを付けない";
    if (!ts.isIdentifier(parameter.name) || parameter.initializer !== undefined) {
      return "引数に既定値か分割代入がある（分けた先に書く）";
    }
  }
  if (member.body === undefined) return null;
  const statements = member.body.statements;
  if (statements.length !== 1) return `文が ${statements.length} つある（窓口は 1 つの文だけ）`;
  const [statement] = statements;
  let expression;
  if (ts.isReturnStatement(statement)) expression = statement.expression;
  else if (ts.isExpressionStatement(statement)) expression = statement.expression;
  if (expression === undefined) return "return か呼び出しの文でない";
  const parameters = [...member.parameters];
  if (isStatic) {
    return isStaticConstruction(expression, parameters, imported)
      ? null
      : "new ReaderCore(引数, await import した関数(引数.名前)) の形でない";
  }
  return isDelegation(expression, parameters, CONTEXT_METHODS)
    ? null
    : "this.#分けた先.メソッド(引数…) の形でない（受けた引数を、同じ順にそのまま渡す。入れ物に任せてよいのは変更の通知だけ）";
}

/**
 * new の引数の中に処理があれば、そのわけを返す。書いてよいのは、値（引数、そのプロパティ、this の # のフィールド、
 * リテラル、オブジェクト、スプレッド、??、条件の式）と、import した関数の呼び出しと、本体が窓口だけの矢印関数
 */
function hiddenLogic(node, imported) {
  if (ts.isArrowFunction(node)) {
    const parameters = [...node.parameters];
    const plain = parameters.every(
      (parameter) => ts.isIdentifier(parameter.name) && parameter.initializer === undefined,
    );
    if (
      plain &&
      !hasModifier(node, ts.SyntaxKind.AsyncKeyword) &&
      !ts.isBlock(node.body) &&
      isDelegation(node.body, parameters, new Set())
    ) {
      return null;
    }
    return "矢印関数は、本体が this.#分けた先.メソッド(引数) だけのものにする";
  }
  if (
    ts.isFunctionExpression(node) ||
    ts.isClassExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return "関数やクラスを書かない";
  }
  if (
    ts.isCallExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isTaggedTemplateExpression(node)
  ) {
    const callee = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
    if (
      ts.isTaggedTemplateExpression(node) ||
      !ts.isIdentifier(callee) ||
      !imported.has(callee.text) ||
      (ts.isCallExpression(node) && node.questionDotToken !== undefined)
    ) {
      return "呼び出しは import した関数だけにする（DB や分けた先の処理を、作るときに走らせない）";
    }
  }
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.CommaToken ||
      (node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment))
  ) {
    return "代入とコンマ演算子を書かない";
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return "代入とコンマ演算子を書かない";
  }
  if (
    ts.isPostfixUnaryExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isYieldExpression(node) ||
    ts.isElementAccessExpression(node)
  ) {
    return "代入、delete、await、要素のアクセスを書かない";
  }
  let found = null;
  ts.forEachChild(node, (child) => {
    found ??= hiddenLogic(child, imported);
  });
  return found;
}

/** コンストラクターの文が、入れ物と分けた先を作って入れるだけか。違えば、そのわけを返す */
function constructorProblem(statement, parameters, imported) {
  const isNew = (node) =>
    ts.isNewExpression(node) &&
    ts.isIdentifier(node.expression) &&
    imported.has(node.expression.text) &&
    node.typeArguments === undefined;
  const newProblem = (node) =>
    (node.arguments ?? [])
      .map((argument) => hiddenLogic(argument, imported))
      .find((problem) => problem !== null) ?? null;
  /** 開いたときに読んだ状態（引数.名前）をそのまま渡すか */
  const isStoredValue = (node) =>
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.name) &&
    ts.isIdentifier(node.expression) &&
    parameters.has(node.expression.text);
  if (ts.isExpressionStatement(statement)) {
    const expression = statement.expression;
    if (
      ts.isBinaryExpression(expression) &&
      expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      privateFieldOf(expression.left) !== null &&
      isNew(expression.right)
    ) {
      return newProblem(expression.right);
    }
    if (
      ts.isCallExpression(expression) &&
      expression.questionDotToken === undefined &&
      ts.isPropertyAccessExpression(expression.expression) &&
      privateFieldOf(expression.expression.expression) === CONTEXT_FIELD &&
      CONSTRUCTOR_CONTEXT_METHODS.has(expression.expression.name.text)
    ) {
      return expression.arguments.every(isStoredValue)
        ? null
        : "入れ物には、開いたときに読んだ状態（引数.名前）をそのまま入れる";
    }
  }
  if (
    ts.isVariableStatement(statement) &&
    statement.declarationList.flags & ts.NodeFlags.Const &&
    statement.declarationList.declarations.every(
      (declaration) =>
        ts.isIdentifier(declaration.name) &&
        declaration.type === undefined &&
        declaration.initializer !== undefined &&
        isNew(declaration.initializer),
    )
  ) {
    for (const declaration of statement.declarationList.declarations) {
      const problem = newProblem(declaration.initializer);
      if (problem !== null) return problem;
    }
    return null;
  }
  return "this.#フィールド = new import した名前(…)、const 名前 = new import した名前(…)、入れ物に状態を入れる呼び出しのほかは書かない";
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
  const imported = importedNames(source);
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
    if (ts.isClassDeclaration(statement) && statement.name?.text === CLASS_NAME && !found) {
      found = true;
      if ((statement.heritageClauses ?? []).length > 0) {
        report(statement, `${CLASS_NAME} に extends と implements を書かない`);
      }
      if (hasDecorators(statement)) report(statement, `${CLASS_NAME} にデコレーターを付けない`);
      for (const member of statement.members) {
        if (ts.isSemicolonClassElement(member)) continue;
        const name = member.name?.getText(source) ?? "(名前なし)";
        if (member.name !== undefined && ts.isComputedPropertyName(member.name)) {
          report(member, `${name}: 計算した名前のメンバーを書かない`);
          continue;
        }
        if (hasDecorators(member)) {
          report(member, `${name}: デコレーターを付けない`);
          continue;
        }
        if (ts.isConstructorDeclaration(member)) {
          for (const parameter of member.parameters) {
            if (hasDecorators(parameter) || ts.isParameterPropertyDeclaration(parameter, member)) {
              report(parameter, "コンストラクターの引数に、フィールドやデコレーターを書かない");
            }
          }
          const parameters = new Set(
            member.parameters.flatMap((parameter) =>
              ts.isIdentifier(parameter.name) ? [parameter.name.text] : [],
            ),
          );
          for (const statement of member.body?.statements ?? []) {
            const problem = constructorProblem(statement, parameters, imported);
            if (problem !== null) report(statement, `コンストラクター: ${problem}`);
          }
          continue;
        }
        if (ts.isPropertyDeclaration(member)) {
          if (
            !ts.isPrivateIdentifier(member.name) ||
            !hasModifier(member, ts.SyntaxKind.ReadonlyKeyword) ||
            hasModifier(member, ts.SyntaxKind.StaticKeyword) ||
            hasModifier(member, ts.SyntaxKind.AccessorKeyword) ||
            hasModifier(member, ts.SyntaxKind.DeclareKeyword) ||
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
          const problem = facadeProblem(member, imported);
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
