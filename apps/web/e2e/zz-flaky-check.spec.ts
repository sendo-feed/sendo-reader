import { expect, test } from "@playwright/test";

// 一時的なテスト（#578）：1 回目だけ落ちる。CI の e2e が、やり直しで通ったテストで落ちることを確かめたら消す
test("わざと 1 回目だけ落ちる（#578 の確かめ。あとで消す）", () => {
  expect(test.info().retry).toBeGreaterThan(0);
});
