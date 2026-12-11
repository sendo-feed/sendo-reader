// 写した OpenAPI（src/api/openapi.json）の info.version を、画面が前提にする sendo の API の版として
// src/api/api-version.gen.ts に書き出す（docs/decisions/local-first.md の 7）。
//
//   pnpm --filter @sendo-reader/core api:generate   # 型（schema.gen.ts）と一緒に作る
//
// openapi.json をそのまま読み込むと、画面の JS に OpenAPI の全体が入るので、版だけを小さなファイルにする。
// 版の形は sendo が決めた形（先頭に 0 のない 10 進の正の整数、9 桁まで）に限り、違えば作らずに落とす
// （名乗った版の形が誤っていると、sendo はすべてのリクエストを断る）。
//
// 読み込むのは Node の組み込みだけにする。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const spec = JSON.parse(await readFile(join(root, "src", "api", "openapi.json"), "utf8"));
const version = spec?.info?.version;
if (typeof version !== "string" || !/^[1-9][0-9]{0,8}$/.test(version)) {
  throw new Error(`openapi.json の info.version が API の版の形でない：${JSON.stringify(version)}`);
}
const out = join(root, "src", "api", "api-version.gen.ts");
await writeFile(
  out,
  [
    "// pnpm --filter @sendo-reader/core api:generate で作る。手で直さない（写した openapi.json の info.version）",
    "",
    "/** 画面が前提にする sendo の API の版。すべてのリクエストに Sendo-Api-Version のヘッダーで付ける */",
    `export const SENDO_API_VERSION = "${version}";`,
    "",
  ].join("\n"),
);
console.log(`info.version ${version} → ${out}`);
