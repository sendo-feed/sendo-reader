// CI で、Playwright がブラウザのために入れるフォントの apt の一覧を出す（空白で区切って 1 行）。
//
//   node scripts/ci-fonts.mjs [--platform <ubuntu26.04-x64 など>] [--bundle <playwright-core の coreBundle.js>]
//
// 決まり：
// - CI はブラウザのライブラリを apt で入れない（scripts/check-browser-deps.mjs）。ただし、Playwright がライブラリと
//   一緒に入れていたフォント（日本語の字形を含む fonts-ipafont-gothic、fonts-wqy-zenhei など）は ubuntu-latest に
//   なく、ないと本文の組み方が変わって位置のテストが落ちる。そこで、フォントだけを、今と同じ一覧で入れる（Issue #572）
// - 一覧は手で写さず、Playwright の依存の表（playwright-core の nativeDeps。表は coreBundle.js にまとめて入っている）の、
//   この機械の版の tools から、名前が fonts- か xfonts- で始まるものを取る。Playwright の版で一覧が変われば、
//   出す一覧も変わり、CI のキャッシュの鍵（一覧から作る）も変わる
// - 表が見つからない（Playwright が表の書き方や置き場所を変えた、表にない Ubuntu の版）か、フォントが 1 つもなければ、
//   落とす。黙って空の一覧で進むと、フォントなしでテストが落ちるまで気づかないため
//
// CI では、出した一覧の .deb を actions/cache に残し、キャッシュが当たった回はミラーに取りに行かずに入れる
// （.github/actions/chromium/action.yml）。
//
// 読み込むのは Node の組み込みだけにする。
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../", import.meta.url));

/** apps/web の @playwright/test が使う playwright-core の coreBundle.js */
function defaultBundle() {
  const fromWeb = createRequire(join(repository, "apps/web/package.json"));
  const fromTest = createRequire(fromWeb.resolve("@playwright/test/package.json"));
  return join(dirname(fromTest.resolve("playwright-core/package.json")), "lib/coreBundle.js");
}

/** /etc/os-release の中身から、Playwright の表の鍵（ubuntu26.04-x64 など）を作る */
export function platformOf(release, arch) {
  const field = (name) => release.match(new RegExp(`^${name}="?([^"\\n]*)"?$`, "m"))?.[1];
  if (field("ID") !== "ubuntu") throw new Error(`Ubuntu ではない：${field("ID")}`);
  if (arch !== "x64") throw new Error(`x64 ではない：${arch}`);
  const version = field("VERSION_ID");
  if (!version) throw new Error("/etc/os-release に VERSION_ID がない");
  return `ubuntu${version}-x64`;
}

function parseArgs(argv) {
  const options = { platform: undefined, bundle: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--platform") options.platform = argv[++i];
    else if (argv[i] === "--bundle") options.bundle = argv[++i];
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

/** 表の、platform の tools の一覧のうち、フォントの名前 */
export function fontPackages(source, platform) {
  const start = source.indexOf(`"${platform}": {`);
  if (start < 0) throw new Error(`Playwright の依存の表に ${platform} がない`);
  const tools = source.slice(start).match(/^\s*"[^"]+": \{\s*tools: \[([^\]]*)\]/);
  if (!tools) throw new Error(`Playwright の依存の表の ${platform} に tools の一覧がない`);
  const names = [...tools[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  const fonts = names.filter((name) => /^x?fonts-/.test(name));
  if (fonts.length === 0) throw new Error(`Playwright の依存の表の ${platform} にフォントがない`);
  return fonts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const source = readFileSync(options.bundle ?? defaultBundle(), "utf8");
    console.log(
      fontPackages(
        source,
        options.platform ?? platformOf(readFileSync("/etc/os-release", "utf8"), process.arch),
      ).join(" "),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
