import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error scripts/ の道具は JS で書き、型を持たない
import { fontPackages, platformOf } from "../../../../scripts/ci-fonts.mjs";

// scripts/ci-fonts.mjs のテスト（Node で動く道具なので、server/ の tsconfig で調べる）
const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(repository, "scripts/ci-fonts.mjs");

/** apps/web の @playwright/test が使う playwright-core の coreBundle.js（scripts/ci-fonts.mjs と同じ道で探す） */
function bundle(): string {
  const fromWeb = createRequire(join(repository, "apps/web/package.json"));
  const fromTest = createRequire(fromWeb.resolve("@playwright/test/package.json"));
  return join(dirname(fromTest.resolve("playwright-core/package.json")), "lib/coreBundle.js");
}

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const TABLE = `
    deps = {
      "ubuntu24.04-x64": {
        tools: [
          "xvfb",
          "fonts-a",
          "libfontconfig1",
          "xfonts-b"
        ],
        chromium: [
          "fonts-not-tools"
        ]
      },
      "ubuntu26.04-x64": {
        tools: [
          "xvfb"
        ],
        chromium: []
      }
    };
`;

describe("scripts/ci-fonts.mjs", () => {
  it("今の Playwright の表から、CI の Ubuntu（26.04）のフォントを、--with-deps が入れていたものと同じに出す", () => {
    // main の CI（--with-deps）が入れていたか、入っていると出たフォント
    const result = run("--platform", "ubuntu26.04-x64");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split(" ").sort()).toEqual(
      [
        "fonts-freefont-ttf",
        "fonts-ipafont-gothic",
        "fonts-liberation",
        "fonts-noto-color-emoji",
        "fonts-tlwg-loma-otf",
        "fonts-unifont",
        "fonts-wqy-zenhei",
        "xfonts-cyrillic",
        "xfonts-scalable",
      ].sort(),
    );
  });

  it("ほかの版の表を読まず、tools の中の fonts- と xfonts- だけを出す", () => {
    expect(fontPackages(TABLE, "ubuntu24.04-x64")).toEqual(["fonts-a", "xfonts-b"]);
  });

  it("表にない版、tools のない版、フォントのない版は落とす", () => {
    expect(() => fontPackages(TABLE, "ubuntu99.04-x64")).toThrow("ubuntu99.04-x64 がない");
    expect(() => fontPackages(TABLE.replace(/tools/g, "other"), "ubuntu24.04-x64")).toThrow(
      "tools の一覧がない",
    );
    expect(() => fontPackages(TABLE, "ubuntu26.04-x64")).toThrow("フォントがない");
  });

  it("/etc/os-release から Playwright の表の鍵を作る（引用符があってもなくても）。Ubuntu でない、x64 でない、版がないなら落とす", () => {
    const ubuntu = 'PRETTY_NAME="Ubuntu 26.04 LTS"\nNAME="Ubuntu"\nVERSION_ID="26.04"\nID=ubuntu\n';
    expect(platformOf(ubuntu, "x64")).toBe("ubuntu26.04-x64");
    expect(platformOf(ubuntu.replace('"26.04"', "26.04"), "x64")).toBe("ubuntu26.04-x64");
    expect(() => platformOf(ubuntu.replace("ID=ubuntu", "ID=debian"), "x64")).toThrow(
      "Ubuntu ではない",
    );
    expect(() => platformOf(ubuntu, "arm64")).toThrow("x64 ではない");
    expect(() => platformOf(ubuntu.replace('VERSION_ID="26.04"\n', ""), "x64")).toThrow(
      "VERSION_ID がない",
    );
  });

  it("この機械の /etc/os-release を読む道（CI が引数なしで呼ぶ）でも、一覧を出すか、理由を出して落ちる", () => {
    const result = run();
    if (result.status === 0) expect(result.stdout.trim()).toMatch(/^x?fonts-/);
    else expect(result.stderr).not.toBe("");
  });

  it("コマンドとして、表にない版なら理由を出して終了コード 1 で落ちる", () => {
    const result = run("--platform", "ubuntu99.04-x64", "--bundle", bundle());
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("ubuntu99.04-x64 がない");
  });

  it("表は Playwright の coreBundle.js にある（置き場所が変わったら気づく）", () => {
    expect(readFileSync(bundle(), "utf8")).toContain('"ubuntu26.04-x64": {');
  });
});
