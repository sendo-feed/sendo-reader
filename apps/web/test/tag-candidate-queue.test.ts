import type {
  TagCandidate,
  TagCandidateAction,
  TagCandidateResult,
  User,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test, vi } from "vitest";
import { reloadGuard } from "../src/lib/reload-guard.svelte";
import { TagCandidateQueue } from "../src/lib/tag-candidate-queue.svelte";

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

const USER: User = { id: "user-1", email: "you@example.com" };

/**
 * 代表のワーカーの窓口のにせもの。applyTagCandidates は、テストが答えるまで返さない。onCleared は
 * ログアウトとユーザーの切り替えを知らせる
 */
function client() {
  const calls: {
    actions: TagCandidateAction[];
    reply: ReturnType<typeof deferred<TagCandidateResult[]>>;
  }[] = [];
  const cleared = new Set<() => void>();
  let user: User | null = USER;
  const fake = {
    applyTagCandidates: (actions: TagCandidateAction[]) => {
      const reply = deferred<TagCandidateResult[]>();
      calls.push({ actions, reply });
      return reply.promise;
    },
    currentUser: async () => user,
    onCleared: (listener: () => void) => {
      cleared.add(listener);
      return () => cleared.delete(listener);
    },
  } as unknown as ReaderClient;
  return {
    fake,
    calls,
    /** ログアウトか、ユーザーの切り替えで、手元の DB を消した */
    clear(next: User | null = null) {
      user = next;
      for (const listener of cleared) listener();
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

const OK: TagCandidateResult = { ok: true };

describe("Manage semantic tags の並び", () => {
  test("押した候補はすぐ隠れ、送っている間に押した分は次のまとまりで送り、送り終えたら印を外す", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    expect(reloadGuard.held).toBe(false);

    queue.push("exclude", candidate("share"));
    expect(queue.hides("share")).toBe(true);
    expect(queue.remaining).toBe(1);
    expect(reloadGuard.held).toBe(true);
    expect(calls.map((c) => c.actions)).toEqual([
      [{ kind: "exclude", key: "share", label: "SHARE" }],
    ]);

    // 送っている間に 2 つ押した
    queue.push("promote", candidate("ai"));
    queue.push("exclude", candidate("click"));
    // 同じ候補をもう一度押しても、並べ直さない
    queue.push("promote", candidate("ai"));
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
    queue.push("promote", candidate("rust", 3));
    queue.push("exclude", candidate("share", 40));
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
    queue.push("promote", candidate("rust", 3));
    expect(queue.returned.map((item) => item.candidate.key)).toEqual(["share"]);
    calls[2]?.reply.resolve([OK]);
    await flush();
    queue.dismissReturned();
    expect(queue.returned).toEqual([]);
    close();
  });

  test("Manage semantic tags を離れても送り続け、離れている間に送れなかった候補は理由を持たない", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust"));
    queue.push("exclude", candidate("share"));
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
    queue.push("promote", candidate("rust"));
    calls[0]?.reply.reject(new RangeError("bad"));
    await flush();
    expect(queue.returned).toEqual([
      { candidate: candidate("rust"), reason: "名前を入れてください。" },
    ]);
    expect(reloadGuard.held).toBe(false);
    close();
  });

  test("送っている間にログアウトかユーザーの切り替えがあれば、並びも結果も捨て、そのあと押した分は送る", async () => {
    const { fake, calls, clear } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust"));
    queue.push("exclude", candidate("share"));
    expect(reloadGuard.held).toBe(true);

    clear({ id: "user-2", email: "b@example.com" });
    expect(queue.remaining).toBe(0);
    expect(queue.hides("share")).toBe(false);
    expect(reloadGuard.held).toBe(false);
    // 前のユーザーの結果が遅れて届いても、一覧に戻さない
    calls[0]?.reply.resolve([
      { ok: false, kind: "unauthorized", message: "ログインし直したので送らなかった" },
    ]);
    await flush();
    expect(queue.returned).toEqual([]);
    expect(calls).toHaveLength(1);

    // 新しいユーザーで押した分は送る
    queue.push("exclude", candidate("click"));
    await flush();
    expect(calls[1]?.actions).toEqual([{ kind: "exclude", key: "click", label: "CLICK" }]);
    calls[1]?.reply.resolve([OK]);
    await flush();
    expect(queue.remaining).toBe(0);
    expect(reloadGuard.held).toBe(false);
    close();
  });

  test("結果が届いたときに手元のユーザーがいなければ（知らせより先に結果が来た）、一覧に戻さない", async () => {
    const { fake, calls } = client();
    const queue = new TagCandidateQueue(fake);
    const close = queue.open();
    queue.push("promote", candidate("rust"));
    // 手元の DB は消えたが、知らせはまだ届いていない
    (fake as unknown as { currentUser: () => Promise<User | null> }).currentUser = async () => null;
    calls[0]?.reply.resolve([
      { ok: false, kind: "unauthorized", message: "ログインし直したので送らなかった" },
    ]);
    await flush();
    expect(queue.returned).toEqual([]);
    expect(queue.remaining).toBe(0);
    expect(reloadGuard.held).toBe(false);
    close();
  });
});
