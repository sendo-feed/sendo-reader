import { expect, test } from "@playwright/test";

// 一時的：CI で、やり直しで通ったテストがあると e2e の仕事が落ちることを確かめる（確かめたら消す）
test("1 回目だけ落ちる（failOnFlakyTests の確かめ）", async ({ browserName }, info) => {
  expect(browserName).toBe("chromium");
  expect(info.retry).toBeGreaterThan(0);
});
