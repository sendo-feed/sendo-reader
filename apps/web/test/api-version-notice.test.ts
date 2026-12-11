import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type ApiVersionEnvironment,
  ApiVersionNotice,
  apiVersionMessage,
  refusalOf,
} from "../src/lib/app/api-version-notice.svelte";

const OWN = { commit: "aaaaaaa", builtAt: "2026-12-11T00:00:00.000Z" };
const NEWER = { ...OWN, builtAt: "2026-12-11T00:00:01.000Z" };

/** タブどうしの口（同じ「部屋」につないだものどうしで、自分以外に届く。BroadcastChannel と同じ） */
function room() {
  const members = new Set<EventTarget>();
  return () => {
    const self = new EventTarget();
    members.add(self);
    return {
      postMessage: (data: unknown) => {
        for (const member of members) {
          if (member !== self)
            queueMicrotask(() => member.dispatchEvent(new MessageEvent("message", { data })));
        }
      },
      addEventListener: self.addEventListener.bind(self),
      removeEventListener: self.removeEventListener.bind(self),
    } as ApiVersionEnvironment["channel"];
  };
}

/** /version.json の答え（null は取れない） */
function tab(
  server: () => typeof OWN | null,
  options: { channel?: ApiVersionEnvironment["channel"]; version?: typeof OWN } = {},
) {
  const notice = new ApiVersionNotice();
  const outdated = vi.fn();
  const fetch = vi.fn(async () => {
    const version = server();
    return version === null
      ? new Response("<!doctype html>", { status: 200 })
      : Response.json(version);
  });
  notice.connect({
    version: options.version ?? OWN,
    fetch,
    channel: options.channel ?? null,
    outdated,
    waitMs: 50,
  });
  return { notice, outdated, fetch };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("版が合わないと断られたときの見分け（docs/decisions/local-first.md の 7）", () => {
  test("server_outdated なら、/version.json を取らずに sendo が古いとする", async () => {
    const { notice, fetch } = tab(() => OWN);
    expect(await notice.refused("server_outdated")).toBe(true);
    expect(notice.visible).toBe("sendo");
    expect(fetch).not.toHaveBeenCalled();
  });

  test("client_outdated で /version.json が画面と同じなら reader のコンテナが古い。invalid_api_version なら不具合", async () => {
    const { notice } = tab(() => OWN);
    await notice.refused("client_outdated");
    expect(notice.visible).toBe("reader");
    await notice.refused("invalid_api_version");
    expect(notice.visible).toBe("bug");
  });

  test("/version.json が画面と違えば、画面が古いので新しい版の確かめに任せ、この知らせは出さない", async () => {
    const { notice, outdated } = tab(() => NEWER);
    await notice.refused("server_outdated");
    expect(notice.visible).toBe("sendo");
    expect(await notice.refused("client_outdated")).toBe(true);
    expect(outdated).toHaveBeenCalledTimes(1);
    expect(notice.visible).toBeNull();
    await notice.refused("invalid_api_version");
    expect(outdated).toHaveBeenCalledTimes(2);
    expect(notice.visible).toBeNull();
  });

  test("/version.json を取れなければ見分けず、知らせを出さない。次に断られたときに取り直す", async () => {
    let server: typeof OWN | null = null;
    const { notice, outdated, fetch } = tab(() => server);
    expect(await notice.refused("client_outdated")).toBe(false);
    expect(notice.visible).toBeNull();
    expect(outdated).not.toHaveBeenCalled();
    server = OWN;
    expect(await notice.refused("client_outdated")).toBe(true);
    expect(notice.visible).toBe("reader");
    expect(fetch).toHaveBeenCalledTimes(2);
    // 前に見分けた知らせがあっても、取れなければ消す（今の断りに当たるかが分からない）
    await notice.refused("server_outdated");
    server = null;
    expect(await notice.refused("client_outdated")).toBe(false);
    expect(notice.visible).toBeNull();
  });

  test("ほかのタブが古い版なら（代表のタブだけが古い）、ほかのタブを読み込み直すか閉じるよう知らせる", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join() });
    // 古い版のタブ（自分の版が /version.json と違う）は、聞かれたら答える
    tab(() => OWN, { channel: join(), version: { ...OWN, commit: "0000000" } });
    // 同じ版のタブは答えない
    tab(() => OWN, { channel: join() });
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBe("tab");
  });

  test("このタブが自分の版で送ったもの（askTabs が false）は、ほかのタブが古くても聞かずに reader が古いとする", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join() });
    tab(() => OWN, { channel: join(), version: { ...OWN, commit: "0000000" } });
    await viewing.notice.refused("client_outdated", false);
    expect(viewing.notice.visible).toBe("reader");
  });

  test("同じ版のタブしかなければ、答えを待ってから reader のコンテナが古いとする", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join() });
    tab(() => OWN, { channel: join() });
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBe("reader");
  });

  test("見分けている途中で通ったら、その見分けの結果は出さない", async () => {
    let release = () => {};
    const { notice } = tab(() => OWN);
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = vi.fn(async () => {
      await pending;
      return Response.json(OWN);
    });
    notice.connect({ version: OWN, fetch, channel: null, outdated: () => {}, waitMs: 0 });
    const refusing = notice.refused("client_outdated");
    notice.passed();
    release();
    await refusing;
    expect(notice.visible).toBeNull();
  });

  test("見分けている途中に次の断りが来たら、あとの断りの結果を出す", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const notice = new ApiVersionNotice();
    notice.connect({
      version: OWN,
      fetch: async () => {
        await pending;
        return Response.json(OWN);
      },
      channel: null,
      outdated: () => {},
      waitMs: 0,
    });
    const first = notice.refused("client_outdated");
    await notice.refused("server_outdated");
    release();
    await first;
    expect(notice.visible).toBe("sendo");
  });
});

describe("知らせの閉じ方と消え方（docs/decisions/ui.md の 5）", () => {
  test("Dismiss で閉じ、同じ種類の断りでは出し直さない。種類が替わったら、また出す", async () => {
    const { notice } = tab(() => OWN);
    await notice.refused("server_outdated");
    notice.dismiss();
    expect(notice.visible).toBeNull();
    await notice.refused("server_outdated");
    expect(notice.visible).toBeNull();
    await notice.refused("client_outdated");
    expect(notice.visible).toBe("reader");
  });

  test("通ったら、閉じていなくても消える。閉じたあとに通ってから断られたら、また出す", async () => {
    const { notice } = tab(() => OWN);
    await notice.refused("server_outdated");
    notice.passed();
    expect(notice.kind).toBeNull();
    await notice.refused("server_outdated");
    notice.dismiss();
    notice.passed();
    await notice.refused("server_outdated");
    expect(notice.visible).toBe("sendo");
  });
});

describe("知らせの文", () => {
  test("手元にユーザーがないときは、残す操作の文を除く", () => {
    expect(apiVersionMessage("sendo", true)).toBe(
      "sendo の版が古いため、同期できません。sendo を新しくしてください。この端末の操作は残り、新しくすると送られます。",
    );
    expect(apiVersionMessage("sendo", false)).toBe(
      "sendo の版が古いため、同期できません。sendo を新しくしてください。",
    );
    expect(apiVersionMessage("reader", true)).toBe(
      "sendo-reader の版が古いため、同期できません。sendo-reader を新しくしてください。この端末の操作は残り、新しくすると送られます。",
    );
    expect(apiVersionMessage("bug", true)).toBe(
      "sendo-reader の不具合のため、同期できません。sendo-reader を新しくしてください。この端末の操作は残ります。",
    );
    expect(apiVersionMessage("bug", false)).toBe(
      "sendo-reader の不具合のため、同期できません。sendo-reader を新しくしてください。",
    );
    expect(apiVersionMessage("tab", true)).toBe(
      "古い版の sendo-reader のタブが開いているため、同期できません。ほかのタブを読み込み直すか閉じてください。",
    );
  });

  test("知らない誤りのコードは invalid_api_version として扱う", () => {
    expect(refusalOf("server_outdated")).toBe("server_outdated");
    expect(refusalOf("client_outdated")).toBe("client_outdated");
    expect(refusalOf("invalid_api_version")).toBe("invalid_api_version");
    expect(refusalOf("something_new")).toBe("invalid_api_version");
    expect(refusalOf(undefined)).toBe("invalid_api_version");
  });
});
