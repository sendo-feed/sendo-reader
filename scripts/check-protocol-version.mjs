// タブから頼める処理の一覧（READER_METHODS）と、書き込みの一覧（WRITE_METHODS）を変えたのに、
// ワーカーどうしのやり取りの版（PROTOCOL_VERSION）を上げ忘れていないかを確かめる
// （packages/core/src/web/protocol.ts、docs/decisions/local-first.md の 5）。
//
//   node scripts/check-protocol-version.mjs [--write] [--root <ディレクトリ>]
//
// 版と 2 つの一覧を記録したもの（scripts/protocol-methods.json）と比べ、次のとき落とす。
// - 一覧が記録と違うのに、版が記録と同じ（上げ忘れ）
// - 版が記録と違う（上げたのに記録を直していないか、下げた）。記録が古いままだと、上げた版のまま次に一覧を
//   変えても見逃すため、上げたら --write で記録を書き直す
// 一覧は並びを見ない（同じ名前の集まりかで比べる）。
//
// --write は、版を上げたとき（記録より大きいとき）と、記録がないときだけ書く。版が同じまま一覧を変えたとき、
// 版を下げたときは書かずに落とす（上げ忘れを記録で隠せないようにする）。
//
// 引数・答え・知らせの形か意味を変えたときも版を上げる（protocol.ts の PROTOCOL_VERSION のコメント）が、
// それはここでは確かめられない。レビューで見る。
//
// 構文を読むのに typescript を使うので、依存を入れてから動かす（pnpm check、CI の Lint and unit tests）。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PROTOCOL = "packages/core/src/web/protocol.ts";
const RECORD = "scripts/protocol-methods.json";

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)), write: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") {
      const value = argv[++i];
      if (value === undefined || value === "") throw new Error("--root にディレクトリを渡す");
      options.root = resolve(value);
    } else if (argv[i] === "--write") options.write = true;
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/** `as const` や `satisfies` を外した式 */
function unwrap(node) {
  let current = node;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** 文字列のリテラルだけの配列。ほかのもの（スプレッド、変数）があれば投げる */
function stringArray(node, name) {
  const array = unwrap(node);
  if (!ts.isArrayLiteralExpression(array)) throw new Error(`${name} は配列のリテラルで書く`);
  return array.elements.map((element) => {
    if (!ts.isStringLiteral(element)) throw new Error(`${name} には文字列のリテラルだけを並べる`);
    return element.text;
  });
}

/** protocol.ts の一番外の const の初期値を、名前で引く */
function readProtocol(source) {
  const file = ts.createSourceFile(PROTOCOL, source, ts.ScriptTarget.Latest, true);
  const initializers = new Map();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        initializers.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  const get = (name) => {
    const node = initializers.get(name);
    if (node === undefined) throw new Error(`${PROTOCOL} に ${name} がない`);
    return node;
  };
  const version = unwrap(get("PROTOCOL_VERSION"));
  if (!ts.isNumericLiteral(version)) throw new Error("PROTOCOL_VERSION は数のリテラルで書く");
  const writes = unwrap(get("WRITE_METHODS"));
  if (
    !ts.isNewExpression(writes) ||
    writes.expression.getText(file) !== "Set" ||
    writes.arguments?.length !== 1
  ) {
    throw new Error("WRITE_METHODS は new Set([…]) で書く");
  }
  return {
    version: Number(version.text),
    readerMethods: stringArray(get("READER_METHODS"), "READER_METHODS"),
    writeMethods: stringArray(writes.arguments[0], "WRITE_METHODS"),
  };
}

const sorted = (names) => [...new Set(names)].sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

function main() {
  const { root, write } = parseArgs(process.argv.slice(2));
  const current = readProtocol(readFileSync(join(root, PROTOCOL), "utf8"));
  const recordPath = join(root, RECORD);
  const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : null;
  const listsChanged =
    record !== null &&
    (!same(current.readerMethods, record.readerMethods) ||
      !same(current.writeMethods, record.writeMethods));

  const problems = [];
  if (record !== null && current.version === record.version && listsChanged) {
    problems.push(
      `READER_METHODS か WRITE_METHODS が ${RECORD} と違うのに、PROTOCOL_VERSION が ${record.version} のまま。` +
        "1 つ上げてから、node scripts/check-protocol-version.mjs --write で記録を書き直す",
    );
  } else if (record !== null && current.version < record.version) {
    problems.push(
      `PROTOCOL_VERSION（${current.version}）が ${RECORD} の版（${record.version}）より小さい。版は下げない`,
    );
  } else if (record === null || current.version !== record.version) {
    if (write) {
      const next = {
        version: current.version,
        readerMethods: sorted(current.readerMethods),
        writeMethods: sorted(current.writeMethods),
      };
      writeFileSync(recordPath, `${JSON.stringify(next, null, 2)}\n`);
      console.log(`${RECORD} を、版 ${current.version} の一覧で書き直した`);
      return;
    }
    problems.push(
      record === null
        ? `${RECORD} がない。node scripts/check-protocol-version.mjs --write で作る`
        : `PROTOCOL_VERSION（${current.version}）が ${RECORD} の版（${record.version}）と違う。` +
            "node scripts/check-protocol-version.mjs --write で記録を書き直す",
    );
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(`頼める処理の一覧は、版 ${current.version} の記録（${RECORD}）と同じ`);
}

main();
