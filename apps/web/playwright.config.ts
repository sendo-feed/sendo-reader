import { defineConfig, devices } from "@playwright/test";
import { FAKE_UPDATES_PORT } from "./e2e/fake-updates";

/**
 * 画面を通したテスト（docs/decisions/performance.md の関所を含む）。本番のビルド（pnpm build）を
 * vite preview（本番と同じヘッダー）で開く。sendo の API（/api）は、テストの中で偽の sendo
 * （e2e/fake-sendo.ts。packages/core のテストと同じ packages/core/test/fake-sendo.ts）が答える。
 * 通知（WebSocket）は、ワーカーから開くので Playwright では横取りできない。vite preview の中継の先を
 * 偽の通知のサーバー（e2e/fake-updates.ts。ポート 8798）に向ける。
 * 速さの予算（キャッシュ済みの起動から記事まで 1 秒、操作の反応 100ms）も、CPU を 4 倍遅くして確かめる
 * （e2e/performance.spec.ts）
 */
export default defineConfig({
  testDir: "e2e",
  // CI は、テストを 1 本ずつ順に組へ配って流す（scripts/e2e-test-list.mjs）。1 つのファイルの
  // テストが組に散るので、テストは同じファイルのほかのテストに頼らず、どの組・どの順で流れても通るように
  // する（beforeAll で起こすものは、組ごと・ワーカーごとに起こし直される）
  fullyParallel: true,
  // 時間を測るテストがあるので、1 つずつ動かす
  workers: 1,
  // CI では 1 回だけやり直す。やり直すのは、落ちた原因を見るトレースを録るため（下の trace）で、
  // やり直しで通ったテスト（flaky）があれば、仕事を落とす（failOnFlakyTests）。不安定なテストを
  // やり直しで隠さない。手元はやり直さない
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: "http://localhost:4173",
    // CI では、やり直す回（retries）だけトレースを録る。全部のテストで録ると、そのぶん CPU を使い、
    // 遅くなる。手元はやり直さないので、失敗したテストのトレースを残す
    trace: process.env.CI ? "on-first-retry" : "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm exec vite preview --port 4173 --strictPort",
    port: 4173,
    reuseExistingServer: !process.env.CI,
    // E2E_QUIET_UPDATES_REFUSED：偽の通知のサーバーがないときの、中継の断りのログを出さない（vite.config.ts）
    env: { SENDO_DEV_URL: `http://127.0.0.1:${FAKE_UPDATES_PORT}`, E2E_QUIET_UPDATES_REFUSED: "1" },
  },
});
