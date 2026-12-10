import { defineConfig, devices } from "@playwright/test";
import base, { PERFORMANCE_FILE } from "./playwright.config";

/**
 * 速さの予算（docs/decisions/performance.md の関所。e2e/performance.spec.ts）だけを流す設定。実の時間を
 * 測るので、ほかのテストと並べず 1 本ずつ流す（workers: 1）。CI では、ほかの e2e と別の仕事にする
 * （.github/workflows/ci.yml）。preview の起こし方などは、ふだんの設定（playwright.config.ts）と同じ
 *
 * やり直し（CI で 1 回）と、やり直しで通ったら落とす（failOnFlakyTests）も、ふだんの設定のものを使う。
 * 速さの予算は、超えたら落とす関所（docs/decisions/performance.md の測り方）なので、1 回目に超えて
 * やり直しで通った回も落とす。やり直しは、超えた回のトレースを録るために残す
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
