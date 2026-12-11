import {
  ACCOUNT_CHANGED,
  type SyncStatus,
  type TagCandidate,
  type TagCandidateAction,
  type TagCandidateResult,
} from "@sendo-reader/core";
import { ProtocolMismatchError, type ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test, vi } from "vitest";
import { apiVersionNotice } from "../src/lib/app/api-version-notice.svelte";
import { reloadGuard } from "../src/lib/app/reload-guard.svelte";
import { describeError } from "../src/lib/errors";
import { TagCandidateQueue } from "../src/lib/manage/tag-candidate-queue.svelte";

// errors.ts が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/** 返すのを止めておける Promise */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const ME = "user-1";

interface Call {
  userId: string;
  actions: TagCandidateAction[];
  reply: ReturnType<typeof deferred<TagCandidateResult[]>>;
}

/**
 * 代表のワーカーの窓口のにせもの。applyTagCandidates は、テストが答えるまで返さない。clear() は
 * ログアウトとユーザーの切り替え（onCleared の知らせ）
 */
function client() {
  const calls: Call[] = [];
  const cleared = new Set<() => void>();
  const statuses = new Set<(status: SyncStatus) => void>();
  const fake = {
    applyTagCandidates: (userId: string, actions: TagCandidateAction[]) => {
      const reply = deferred<TagCandidateResult[]>();
      calls.push({ userId, actions, reply });
      return reply.promise;
    },
    onCleared: (listener: () => void) => {
      cleared.add(listener);
      return () => cleared.delete(listener);
    },
    onStatus: (listener: (status: SyncStatus) => void) => {
      statuses.add(listener);
      return () => statuses.delete(listener);
    },
  } as unknown as ReaderClient;
  return {
    fake,
    calls,
    clear() {
      for (const listener of cleared) listener();
    },
    /** 同期の様子が届いた */
    status(status: Partial<SyncStatus>) {
      for (const listener of statuses) listener({ ...BASE_STATUS, ...status });
    },
  };
}

function candidate(key: string, count = 1): TagCandidate {
  return { key, label: key.toUpperCase(), count };
}

/** 待っている Promise の続きを流す */
async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

const BASE_STATUS: SyncStatus = {
  signedIn: true,
  user: { id: ME, email: "me@example.com" },
  syncing: false,
  lastSyncedAt: null,
  error: null,
  apiVersion: null,
  pending: 0,
  logoutPending: false,
  savedPageError: null,
};

const OK: TagCandidateResult = { ok: true };
const EXPIRED: TagCandidateResult = { ok: false, kind: "unauthorized", message: "401" };
const CHANGED: TagCandidateResult = {
  ok: false,
  kind: "unauthorized",
  code: ACCOUNT_CHANGED,
  message: "ユーザーが替わったので送らなかった",
};
const EXPIRED_TEXT = "ログインが切れました。ログインし直してください。";

describe("Manage semantic tags の並び", () => {
  test("押した候補はすぐ隠れ、送っている間に押した分は次のまとまりで送り、送り終えたら印を外す", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    expect(reloadGuard.held).toBe(false);

    queue.push("exclude", candidate("share"), ME);
    expect(queue.hides("share")).toBe(true);
    expect(queue.remaining).toBe(1);
    expect(reloadGuard.held).toBe(true);
    expect(calls.map((c) => [c.userId, c.actions])).toEqual([
      [ME, [{ kind: "exclude", key: "share", label: "SHARE" }]],
    ]);

    // 送っている間に 2 つ押した。同じ候補をもう一度押しても、並べ直さない
    queue.push("promote", candidate("ai"), ME);
    queue.push("exclude", candidate("click"), ME);
    queue.push("promote", candidate("ai"), ME);
    expect(queue.remaining).toBe(3);
    expect(calls).toHaveLength(1);

    calls[0]?.reply.resolve([OK]);
    await flush();
    expect(calls[1]?.actions).toEqual([
      { kind: "promote", key: "ai", label: "AI" },
      { kind: "exclude", key: "click", label: "CLICK" },
    ]);
    expect(queue.remaining).toBe(2);
    expect(reloadGuard.held).toBe(true);

    calls[1]?.reply.resolve([OK, OK]);
    await flush();
    expect(queue.remaining).toBe(0);
    expect(reloadGuard.held).toBe(false);
    // 開いてから送り終えた候補は、古い読み直しの答えにあっても出さない
    expect(["share", "ai", "click"].every((key) => queue.hides(key))).toBe(true);
    expect(queue.returned).toEqual([]);
    close();

    // 開き直すと、送り終えた候補の集まりは作り直す
    const reopen = queue.open();
    expect(queue.hides("share")).toBe(false);
    reopen();
  });

  test("送れなかった候補は理由と一緒に戻り、もう一度押すか読み直すと理由が消える", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust", 3), ME);
    queue.push("exclude", candidate("share", 40), ME);
    calls[0]?.reply.resolve([
      { ok: false, kind: "conflict", code: "tag_limit_reached", message: "limit" },
    ]);
    await flush();
    calls[1]?.reply.resolve([{ ok: false, kind: "network", message: "fetch failed" }]);
    await flush();
    expect(queue.returned).toEqual([
      { candidate: candidate("rust", 3), reason: "タグは 100 個まで作れます。" },
      { candidate: candidate("share", 40), reason: "sendo に届きません。通信を確かめてください。" },
    ]);
    expect(queue.hides("rust")).toBe(false);
    expect(reloadGuard.held).toBe(false);

    // もう一度押すと、その候補の理由は消える
    queue.push("promote", candidate("rust", 3), ME);
    expect(queue.returned.map((item) => item.candidate.key)).toEqual(["share"]);
    calls[2]?.reply.resolve([OK]);
    await flush();
    queue.candidatesRead();
    expect(queue.returned).toEqual([]);
    close();
  });

  test("Manage semantic tags を離れても送り続け、離れている間に送れなかった候補は理由を持たない", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust"), ME);
    queue.push("exclude", candidate("share"), ME);
    close();
    calls[0]?.reply.resolve([{ ok: false, kind: "network", message: "fetch failed" }]);
    await flush();
    expect(calls[1]?.actions).toEqual([{ kind: "exclude", key: "share", label: "SHARE" }]);
    expect(reloadGuard.held).toBe(true);
    calls[1]?.reply.resolve([OK]);
    await flush();
    expect(queue.returned).toEqual([]);
    expect(reloadGuard.held).toBe(false);
  });

  test("呼び出しごと失敗したら（版の違う代表など）、どれもその文で戻す", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust"), ME);
    const mismatch = new ProtocolMismatchError(99);
    calls[0]?.reply.reject(mismatch);
    await flush();
    expect(queue.returned).toEqual([
      { candidate: candidate("rust"), reason: describeError(mismatch) },
    ]);
    expect(reloadGuard.held).toBe(false);
    close();
  });

  test("セッションが切れたら（401）、まとまりの残りと並んでいる分を送らずに戻し、そのあと押した分もその場で戻す", async () => {
    const { fake, calls, clear } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("exclude", candidate("share"), ME);
    queue.push("promote", candidate("ai"), ME);
    queue.push("exclude", candidate("click"), ME);
    calls[0]?.reply.resolve([EXPIRED]);
    await flush();
    // 並んでいた ai と click は送らない
    expect(calls).toHaveLength(1);
    expect(queue.returned).toEqual([
      { candidate: candidate("share"), reason: EXPIRED_TEXT },
      { candidate: candidate("ai"), reason: EXPIRED_TEXT },
      { candidate: candidate("click"), reason: EXPIRED_TEXT },
    ]);
    expect(queue.remaining).toBe(0);
    expect(reloadGuard.held).toBe(false);

    queue.push("exclude", candidate("rust"), ME);
    expect(calls).toHaveLength(1);
    expect(queue.returned.at(-1)).toEqual({ candidate: candidate("rust"), reason: EXPIRED_TEXT });
    expect(reloadGuard.held).toBe(false);

    // 別のタブで同じユーザーでログインし直し、候補の一覧を読めたら、また送る（手元は消えない）
    queue.candidatesRead();
    queue.push("exclude", candidate("rust"), ME);
    expect(calls[1]?.actions.map((a) => a.key)).toEqual(["rust"]);
    calls[1]?.reply.resolve([OK]);
    await flush();
    expect(reloadGuard.held).toBe(false);
    close();
  });

  test("401 で止めたあと、手元を消したら（別のユーザーでログインし直した）、また送る", async () => {
    const { fake, calls, clear } = client();
    const queue = new TagCandidateQueue(fake);
    queue.push("exclude", candidate("share"), ME);
    calls[0]?.reply.resolve([EXPIRED]);
    await flush();
    clear();
    queue.push("exclude", candidate("rust"), "user-2");
    expect(calls[1]?.userId).toBe("user-2");
    calls[1]?.reply.resolve([OK]);
    await flush();
    expect(reloadGuard.held).toBe(false);
  });

  test("送っている間に手元を消した知らせが来たら、並びも結果も捨て、そのあと押した分は送る", async () => {
    const { fake, calls, clear } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust"), ME);
    queue.push("exclude", candidate("share"), ME);
    expect(reloadGuard.held).toBe(true);

    clear();
    expect(queue.remaining).toBe(0);
    expect(queue.hides("share")).toBe(false);
    expect(reloadGuard.held).toBe(false);
    // 新しいユーザーで、前の答えを待っている間に押した分も、印を付けて並べる
    queue.push("exclude", candidate("click"), "user-2");
    expect(reloadGuard.held).toBe(true);
    // 前のユーザーの結果が遅れて届いても、一覧に戻さない
    calls[0]?.reply.resolve([CHANGED]);
    await flush();
    expect(queue.returned).toEqual([]);
    expect(calls[1]).toMatchObject({
      userId: "user-2",
      actions: [{ kind: "exclude", key: "click", label: "CLICK" }],
    });
    calls[1]?.reply.resolve([OK]);
    await flush();
    expect(queue.remaining).toBe(0);
    expect(reloadGuard.held).toBe(false);
    close();
  });

  test("知らせより先にユーザーが替わった結果が届いたら、そのユーザーの分だけを捨て、替わったあとに押した分は送る", async () => {
    const { fake, calls, clear } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust"), ME);
    queue.push("exclude", candidate("share"), ME);
    queue.push("exclude", candidate("click"), "user-2");
    calls[0]?.reply.resolve([CHANGED]);
    await flush();
    // 前のユーザーの share は渡さず、替わったあとのユーザーの click は渡す
    expect(calls.map((c) => [c.userId, c.actions.map((a) => a.key)])).toEqual([
      [ME, ["rust"]],
      ["user-2", ["click"]],
    ]);
    expect(queue.returned).toEqual([]);
    expect(reloadGuard.held).toBe(true);
    // そのあと知らせが届く（本番の順）。並びをすべて捨てる
    clear();
    calls[1]?.reply.resolve([OK]);
    await flush();
    expect(queue.remaining).toBe(0);
    expect(queue.returned).toEqual([]);
    expect(reloadGuard.held).toBe(false);
    close();
  });

  test("押したときのユーザーが違う分は、別のまとまりで渡す", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    queue.push("exclude", candidate("share"), ME);
    queue.push("exclude", candidate("click"), ME);
    queue.push("exclude", candidate("rust"), "user-2");
    calls[0]?.reply.resolve([OK]);
    await flush();
    expect(calls[1]?.userId).toBe(ME);
    expect(calls[1]?.actions.map((a) => a.key)).toEqual(["click"]);
    calls[1]?.reply.resolve([OK]);
    await flush();
    expect(calls[2]?.userId).toBe("user-2");
    calls[2]?.reply.resolve([OK]);
    await flush();
    expect(reloadGuard.held).toBe(false);
  });
});

describe("この画面でタグにした候補を、候補に戻したとき", () => {
  test("タグの ID で覚えた鍵を、送り終えた候補の集まりから外し、ほかの鍵は外さない", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("kubernetes"), ME);
    calls[0]?.reply.resolve([{ ok: true, tagId: "tag-k8s" }]);
    await flush();
    queue.push("promote", candidate("rust"), ME);
    queue.push("exclude", candidate("share"), ME);
    calls[1]?.reply.resolve([{ ok: true, tagId: "tag-rust" }, OK]);
    await flush();
    expect(["kubernetes", "rust", "share"].every((key) => queue.hides(key))).toBe(true);

    // この画面で作っていないタグを戻しても、何も外さない
    queue.tagReturned("tag-other");
    expect(["kubernetes", "rust", "share"].every((key) => queue.hides(key))).toBe(true);
    queue.tagReturned("tag-k8s");
    // 読み直す（Reload）までは、手元の古い一覧から出さない。ほかの候補を押しても同じ
    expect(queue.hides("kubernetes")).toBe(true);
    queue.push("exclude", candidate("click"), ME);
    calls[2]?.reply.resolve([OK]);
    await flush();
    expect(queue.hides("kubernetes")).toBe(true);
    queue.candidatesRead();
    expect(queue.hides("kubernetes")).toBe(false);
    expect(queue.hides("rust")).toBe(true);
    expect(queue.hides("share")).toBe(true);
    close();
  });

  test("タグにした結果が届く前に、そのタグを戻していても、Reload で出す", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("kubernetes"), ME);
    queue.push("promote", candidate("rust"), ME);
    // 先に作れた Kubernetes のタグが同期で一覧に出て、まとまりの結果が届く前に戻した
    queue.tagReturned("tag-k8s");
    calls[0]?.reply.resolve([
      { ok: true, tagId: "tag-k8s" },
      { ok: true, tagId: "tag-rust" },
    ]);
    await flush();
    // 読み直すまでは出さず、読み直したら出す
    expect(queue.hides("kubernetes")).toBe(true);
    queue.candidatesRead();
    expect(queue.hides("kubernetes")).toBe(false);
    expect(queue.hides("rust")).toBe(true);
    close();
  });

  test("開き直すか、ログアウトとユーザーの切り替えで、覚えを捨てる", async () => {
    const { fake, calls, clear } = client();
    const queue = new TagCandidateQueue(fake);
    let close = queue.open();
    queue.push("promote", candidate("kubernetes"), ME);
    calls[0]?.reply.resolve([{ ok: true, tagId: "tag-k8s" }]);
    await flush();
    close();
    close = queue.open();
    queue.push("promote", candidate("rust"), ME);
    calls[1]?.reply.resolve([{ ok: true, tagId: "tag-rust" }]);
    await flush();
    // 前に開いていたときの覚えは使わない
    queue.tagReturned("tag-k8s");
    expect(queue.hides("rust")).toBe(true);
    clear();
    expect(queue.hides("rust")).toBe(false);
    close();
  });
});

describe("401 で止めた並びを解く", () => {
  test("止めたあとに同期が通ったら解き、押した候補を送る。同期が 401 のままなら止めたまま", async () => {
    const { fake, calls, status } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    status({ lastSyncedAt: 1 });
    queue.push("promote", candidate("ai"), ME);
    calls[0]?.reply.resolve([EXPIRED]);
    await flush();
    // 止めている間に押した分は、送らずに戻す
    queue.push("exclude", candidate("share"), ME);
    expect(calls).toHaveLength(1);
    expect(queue.returned.map((item) => item.reason)).toEqual([EXPIRED_TEXT, EXPIRED_TEXT]);

    // 同期がまた 401 で終わった（時刻は進まない）／ 様子だけが届いた
    status({ lastSyncedAt: 1, error: "unauthorized" });
    queue.push("exclude", candidate("share"), ME);
    expect(calls).toHaveLength(1);

    // 別のタブでログインし直し、同期が通った
    status({ lastSyncedAt: 2 });
    queue.push("exclude", candidate("share"), ME);
    expect(calls).toHaveLength(2);
    close();
  });
});

describe("版で断られたとき（docs/decisions/local-first.md の 7）", () => {
  test("まとまりの残りと並んでいる分を送らずに戻し、どれが古いかを知らせる。同期が通ったら解いて送る", async () => {
    const { fake, calls, status } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    status({ lastSyncedAt: 1 });
    queue.push("exclude", candidate("share"), ME);
    queue.push("promote", candidate("ai"), ME);
    calls[0]?.reply.resolve([
      { ok: false, kind: "api_version", code: "server_outdated", message: "412" },
    ]);
    await flush();
    const refused = "sendo の版が古いため、送れませんでした。sendo を新しくしてください。";
    // 並んでいた ai は送らない
    expect(calls).toHaveLength(1);
    expect(queue.returned).toEqual([
      { candidate: candidate("share"), reason: refused },
      { candidate: candidate("ai"), reason: refused },
    ]);
    expect(queue.remaining).toBe(0);
    expect(apiVersionNotice.visible).toBe("sendo");

    // 止めている間に押した分は、送らずに戻す
    queue.push("exclude", candidate("click"), ME);
    expect(calls).toHaveLength(1);

    // sendo を新しくして、同期が通った
    status({ lastSyncedAt: 2 });
    queue.push("exclude", candidate("click"), ME);
    expect(calls).toHaveLength(2);
    calls[1]?.reply.resolve([OK]);
    await flush();
    // 通ったので、版の知らせも消える
    expect(apiVersionNotice.visible).toBeNull();
    close();
  });
});
