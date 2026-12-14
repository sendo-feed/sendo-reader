import type { ReaderLeader } from "@sendo-reader/core/web";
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

/** タブの代表（ワーカーが知らせる、今の代表。テストの中で替える） */
const LEADER: ReaderLeader = { id: "leader", self: true };
const FOLLOWER: ReaderLeader = { id: "leader", self: false };

/** /version.json の答え（null は取れない）。leader の既定は、このタブが代表（タブが 1 つ） */
function tab(
  server: () => typeof OWN | null,
  options: {
    channel?: ApiVersionEnvironment["channel"];
    version?: typeof OWN;
    leader?: { current: ReaderLeader | null };
  } = {},
) {
  const leader = options.leader ?? { current: LEADER };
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
    leader: () => leader.current,
  });
  return { notice, outdated, fetch, leader };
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

  test("代表のタブが古い版なら、ほかのタブを読み込み直すか閉じるよう知らせる", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join(), leader: { current: FOLLOWER } });
    // 古い版の代表のタブ（自分の版が /version.json と違う）は、聞かれたら答える
    tab(() => OWN, { channel: join(), version: { ...OWN, commit: "0000000" } });
    // 同じ版のタブは答えない
    tab(() => OWN, { channel: join(), leader: { current: FOLLOWER } });
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBe("tab");
  });

  test("代表のタブが新しく、代表でないタブが古いなら、古いタブは答えず reader のコンテナが古いとする", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join(), leader: { current: FOLLOWER } });
    tab(() => OWN, { channel: join() });
    const old = tab(() => OWN, {
      channel: join(),
      version: { ...OWN, commit: "0000000" },
      leader: { current: FOLLOWER },
    });
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBe("reader");
    // 代表でない古いタブは、/version.json も取らない
    expect(old.fetch).not.toHaveBeenCalled();
  });

  test("このタブが代表なら、ほかのタブに聞かずに reader のコンテナが古いとする（invalid_api_version なら不具合）", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join() });
    const old = tab(() => OWN, {
      channel: join(),
      version: { ...OWN, commit: "0000000" },
      leader: { current: FOLLOWER },
    });
    vi.useFakeTimers();
    // 答えを待たない（偽の時計を進めずに終わる）
    expect(await viewing.notice.refused("client_outdated")).toBe(true);
    expect(viewing.notice.visible).toBe("reader");
    expect(await viewing.notice.refused("invalid_api_version")).toBe(true);
    expect(viewing.notice.visible).toBe("bug");
    expect(old.fetch).not.toHaveBeenCalled();
  });

  test("聞いている途中で代表のタブを閉じたら、前の代表の答えで知らせず、次の断りで見分け直す", async () => {
    const join = room();
    const viewingLeader = { current: FOLLOWER as ReaderLeader | null };
    const viewing = tab(() => OWN, { channel: join(), leader: viewingLeader });
    // 古い版の代表のタブは、/version.json を取るのに時間がかかる
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = tab(() => OWN, { channel: join(), version: { ...OWN, commit: "0000000" } });
    old.fetch.mockImplementation(async () => {
      await pending;
      return Response.json(OWN);
    });
    const refusing = viewing.notice.refused("client_outdated");
    await vi.waitFor(() => expect(old.fetch).toHaveBeenCalled());
    // 代表のタブを閉じ、見ているタブが代表を引き継ぐ。閉じる前に取っていた答えが、あとから届く
    viewingLeader.current = { id: "viewing", self: true };
    release();
    expect(await refusing).toBe(true);
    expect(viewing.notice.visible).toBeNull();
    // 新しい代表（自分）の同期が、また断られた
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBe("reader");
  });

  test("聞いている途中で代表のタブを閉じ、答えがないまま待ち終えても、古いタブはないとしない", async () => {
    const join = room();
    const viewingLeader = { current: FOLLOWER as ReaderLeader | null };
    const viewing = tab(() => OWN, { channel: join(), leader: viewingLeader });
    const refusing = viewing.notice.refused("client_outdated");
    // 代表のタブを閉じ、ロックを取ったタブが DB を開いている（代表が分からない）
    viewingLeader.current = null;
    await refusing;
    expect(viewing.notice.visible).toBeNull();
    // ほかのタブが代表になった
    viewingLeader.current = { id: "other", self: false };
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBe("reader");
  });

  test("/version.json を取っている間に代表でなくなったタブは、古くても答えない", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join(), leader: { current: FOLLOWER } });
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = tab(() => OWN, { channel: join(), version: { ...OWN, commit: "0000000" } });
    old.fetch.mockImplementation(async () => {
      await pending;
      return Response.json(OWN);
    });
    const refusing = viewing.notice.refused("client_outdated");
    await vi.waitFor(() => expect(old.fetch).toHaveBeenCalled());
    // 古いタブがワーカーを止めた（ページは残った）
    old.leader.current = null;
    release();
    await refusing;
    expect(viewing.notice.visible).toBe("reader");
  });

  test("代表が分からない間は聞かず、見分けない", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join(), leader: { current: null } });
    tab(() => OWN, { channel: join(), version: { ...OWN, commit: "0000000" } });
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBeNull();
  });

  test("このタブが自分の版で送ったもの（askTabs が false）は、代表が古くても聞かずに reader が古いとする", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join(), leader: { current: FOLLOWER } });
    tab(() => OWN, { channel: join(), version: { ...OWN, commit: "0000000" } });
    await viewing.notice.refused("client_outdated", false);
    expect(viewing.notice.visible).toBe("reader");
  });

  test("同じ版のタブしかなければ、答えを待ってから reader のコンテナが古いとする", async () => {
    const join = room();
    const viewing = tab(() => OWN, { channel: join(), leader: { current: FOLLOWER } });
    tab(() => OWN, { channel: join() });
    await viewing.notice.refused("client_outdated");
    expect(viewing.notice.visible).toBe("reader");
  });

  test("BroadcastChannel がなければ、代表でなくてもほかのタブに聞かずに reader が古いとする", async () => {
    const viewing = tab(() => OWN, { leader: { current: FOLLOWER } });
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
    notice.connect({
      version: OWN,
      fetch,
      channel: null,
      outdated: () => {},
      waitMs: 0,
      leader: () => LEADER,
    });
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
      leader: () => LEADER,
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
