import { defineConfig, devices } from "@playwright/test";
import { NO_UPDATES_PORT } from "./e2e/fake-updates";

/**
 * 画面を通したテスト。本番のビルド（pnpm build）を vite preview（本番と同じヘッダー）で開く。sendo の
 * API（/api）は、テストの中で偽の sendo（e2e/fake-sendo.ts。packages/core のテストと同じ
 * packages/core/test/fake-sendo.ts）が答える。
 * 通知（WebSocket）は、ワーカーから開くので Playwright では横取りできない。通知を確かめるテストは、自分の
 * preview の中継の先を偽の通知のサーバー（e2e/fake-updates.ts）に向ける。共有の preview（webServer）の
 * 中継の先には、だれも待ち受けない。
 *
 * 速さの予算（docs/decisions/performance.md の関所。e2e/performance.spec.ts）は、実の時間を測るので、
 * ほかのテストと並べない。この設定からは外し、別の設定（playwright.performance.config.ts）で 1 本ずつ流す
 * （CI では別の仕事）。
 *
 * ほかのテストは、2 本ずつ並べて流す（workers: 2）。ただし、次のファイル（SERIAL_FILES）は同時に動くと
 * 壊れるので、別の project（serial、workers: 1）にして 1 本ずつ流す。serial のテストは、chromium の
 * テストとは並んで動く（serial どうしだけが重ならない。並べ方は projects のコメント）
 * - 決まった番号のポートで、コンテナのサーバーか preview を起こす（app-update 4183 と裏の 4201〜4205、
 *   embed-origin 4181 と裏の 4211〜4213、embed-origin-preview 4186、x-embed-page 4187、x-post 4188、
 *   youtube 4189、speakerdeck 4190）。同じファイルのテストが 2 本同時に動くと、2 本めがポートを取れない。
 *   app-update と embed-origin は、裏のポートのサーバーをワーカーの中で使い回す（e2e/container-server.ts）
 *   ので、2 つのワーカーで動くと、裏のポートも取り合う
 * - 偽の通知のサーバーを、決まった番号のポートに立てる（sync-updates 4191 と 8791、system-updates 4192 と
 *   8792）。理由は上と同じ
 * 決まった番号のポートを使うファイルを足したら、SERIAL_FILES に足す（足し忘れると
 * test/server/e2e-projects.test.ts が落ちる）。番号は、ほかのファイルとも共有の preview（4173）とも
 * 重ならないものにし、定数（const PORT = …）か設定の表（port: …）に書く（重なると同じ検査が落ちる）
 */

/** 1 本ずつ流すファイル（理由は先頭のコメント） */
export const SERIAL_FILES = [
  "app-update.spec.ts",
  "embed-origin.spec.ts",
  "embed-origin-preview.spec.ts",
  "speakerdeck.spec.ts",
  "sync-updates.spec.ts",
  "system-updates.spec.ts",
  "x-embed-page.spec.ts",
  "x-post.spec.ts",
  "youtube.spec.ts",
];

/** 速さの予算のテスト。この設定では流さない（playwright.performance.config.ts） */
export const PERFORMANCE_FILE = "performance.spec.ts";

/**
 * ブラウザーの時刻をずらして流すときのタイムゾーン（E2E_LOCAL_TIME=00:16 pnpm e2e）。いま、ブラウザーの
 * 地域の時刻がその時刻（時:分）になるように、UTC からのずれを分の単位で作る（Chromium は GMT+05:17 の
 * ような名前を受ける）。時計は進めないので、記事を「今から何分前」で作るテストを、0 時を回った直後などの
 * 時刻で確かめるのに使う（Issue #592）。ずらすのは設定を読んだとき（ワーカーを起こしたとき）なので、
 * 何本も流すと、あとのテストほど進んだ時刻で動く。決まった時刻で確かめたいテストは 1 本ずつ流す。
 * test.use で timezoneId を決めているテストは、そちらが勝つ。渡さなければ、ふだんどおりの地域で動く
 */
export function timeZoneAt(time: string | undefined, now = new Date()): string | undefined {
  if (time === undefined || time === "") return undefined;
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (match === null || Number(match[1]) > 23 || Number(match[2]) > 59) {
    throw new Error(`E2E_LOCAL_TIME は 時:分 で書く（例: 00:16）: ${time}`);
  }
  const wanted = Number(match[1]) * 60 + Number(match[2]);
  const day = 24 * 60;
  // -12:00 から +11:59 の間にそろえる
  const offset =
    ((((wanted - (now.getUTCHours() * 60 + now.getUTCMinutes())) % day) + day + day / 2) % day) -
    day / 2;
  const abs = Math.abs(offset);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `GMT${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** testDir の直下のファイルの名前に当たる glob */
const inTestDir = (file: string) => `**/e2e/${file}`;

export default defineConfig({
  testDir: "e2e",
  // CI は、テストを 1 本ずつ順に組へ配って流す（scripts/e2e-test-list.mjs）。1 つのファイルの
  // テストが組に散るので、テストは同じファイルのほかのテストに頼らず、どの組・どの順で流れても通るように
  // する（beforeAll で起こすものは、組ごと・ワーカーごとに起こし直される）
  fullyParallel: true,
  workers: 2,
  // CI では 1 回だけやり直す。やり直すのは、落ちた原因を見るトレースを録るため（下の trace）で、
  // やり直しでやっと通ったテスト（flaky）があれば、仕事を落とす（failOnFlakyTests）。不安定なテストが、
  // 黙ってやり直しで通り続けないようにする（Issue #578）。手元はやり直さない
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: "http://localhost:4173",
    // CI では、やり直す回（retries）だけトレースを録る。全部のテストで録ると、そのぶん CPU を使い、
    // 遅くなる。手元はやり直さないので、失敗したテストのトレースを残す
    trace: process.env.CI ? "on-first-retry" : "retain-on-failure",
    // 時刻をずらして流す（timeZoneAt）
    timezoneId: timeZoneAt(process.env.E2E_LOCAL_TIME),
  },
  // serial を先に置く。Playwright は project の並びの順にテストを配るので、後ろに置くと、chromium の
  // テストが終わったあとに serial のテストだけが 1 本ずつ残り、組の後半で 1 本しか動かない
  projects: [
    {
      name: "serial",
      use: { ...devices["Desktop Chrome"] },
      testMatch: SERIAL_FILES.map(inTestDir),
      workers: 1,
    },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: [...SERIAL_FILES, PERFORMANCE_FILE].map(inTestDir),
    },
  ],
  webServer: {
    command: "pnpm exec vite preview --port 4173 --strictPort",
    port: 4173,
    reuseExistingServer: !process.env.CI,
    // E2E_QUIET_UPDATES_REFUSED：中継の先に断られたときのログを出さない（vite.config.ts）
    env: { SENDO_DEV_URL: `http://127.0.0.1:${NO_UPDATES_PORT}`, E2E_QUIET_UPDATES_REFUSED: "1" },
  },
});
