import { defineConfig, devices } from "@playwright/test";
import base, { PERFORMANCE_FILE } from "./playwright.config";

/**
 * 速さの予算（docs/decisions/performance.md の関所。e2e/performance.spec.ts）だけを流す設定。実の時間を
 * 測るので、ほかのテストと並べず 1 本ずつ流す（workers: 1）。CI では、ほかの e2e と別の仕事にする
 * （.github/workflows/ci.yml）。preview の起こし方などは、ふだんの設定（playwright.config.ts）と同じ
 */
export default defineConfig({
  ...base,
  workers: 1,
  projects: [
    {
      name: "performance",
      use: { ...devices["Desktop Chrome"] },
      testMatch: `**/e2e/${PERFORMANCE_FILE}`,
    },
  ],
});
