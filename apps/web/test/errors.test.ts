import { PROTOCOL_VERSION, ProtocolMismatchError } from "@sendo-reader/core/web";
import { describe, expect, test, vi } from "vitest";
import { describeError, isOlderThanPeer } from "../src/lib/errors";

// errors.ts が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/** 版の違うタブが開いているときの失敗の文（docs/decisions/local-first.md の 5） */
describe("版が合わない失敗", () => {
  const reloadThisTab = "このタブを読み込み直してください";
  const reloadOtherTab = "そのタブを読み込み直すか閉じると";

  test("相手の番号のほうが新しければ、このタブを読み込み直すよう知らせる", () => {
    const error = new ProtocolMismatchError(PROTOCOL_VERSION + 1);
    expect(isOlderThanPeer(error)).toBe(true);
    expect(describeError(error)).toContain(reloadThisTab);
  });

  test("相手の番号のほうが古ければ、ほかのタブを読み込み直すか閉じるよう知らせる", () => {
    const error = new ProtocolMismatchError(PROTOCOL_VERSION - 1);
    expect(isOlderThanPeer(error)).toBe(false);
    expect(describeError(error)).toContain(reloadOtherTab);
  });

  test("相手が番号を名乗らない（この決まりより前の版）なら、相手が古いとみなす", () => {
    const error = new ProtocolMismatchError(null);
    expect(isOlderThanPeer(error)).toBe(false);
    expect(describeError(error)).toContain(reloadOtherTab);
  });

  test("ワーカーから届いた形でも見分ける", async () => {
    const { deserializeError, serializeError } = await import(
      "../../../packages/core/src/web/protocol"
    );
    const error = deserializeError(serializeError(new ProtocolMismatchError(PROTOCOL_VERSION + 1)));
    expect(describeError(error)).toContain(reloadThisTab);
  });
});

/** 購読する前のプレビューと購読の、一覧のページの失敗の理由（sendo の page-feed-discovery.md の 11、12） */
describe("一覧のページの失敗の理由", () => {
  test("理由のコードごとに、日本語の文にする", async () => {
    const { ApiError } = await import("@sendo-reader/core");
    const text = (status: number, code: string) =>
      describeError(new ApiError(status >= 500 ? "server" : "invalid", code, status, code));
    expect(text(422, "no_articles")).toBe(
      "フィードが見つからず、記事の一覧のページとして読んでも記事を見つけられませんでした。",
    );
    expect(text(422, "robots_disallowed")).toBe(
      "このサイトの robots.txt で、記事の一覧のページを読むことが許されていません。",
    );
    expect(text(503, "preview_busy")).toBe(
      "Sendo がほかのページを読んでいるところです。少し待ってからやり直してください。",
    );
  });
});

describe("版の断り（docs/decisions/local-first.md の 7）", () => {
  test("sendo が古いときと、そのほか（sendo-reader の側）を分けて書く", async () => {
    const { ApiError } = await import("@sendo-reader/core");
    const text = (code: string) => describeError(new ApiError("api_version", code, 412, code));
    expect(text("server_outdated")).toBe(
      "sendo の版が古いため、送れませんでした。sendo を新しくしてください。",
    );
    expect(text("client_outdated")).toBe("sendo-reader の版が合わないため、送れませんでした。");
    expect(text("invalid_api_version")).toBe("sendo-reader の版が合わないため、送れませんでした。");
  });
});
