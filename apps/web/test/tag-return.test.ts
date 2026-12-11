import { ACCOUNT_CHANGED, ApiError, type Tag } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test, vi } from "vitest";
import { reloadGuard } from "../src/lib/app/reload-guard.svelte";
import {
  returnConfirmText,
  returnedNotice,
  returnedTags,
  TagReturn,
} from "../src/lib/manage/tag-return.svelte";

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
  tagId: string;
  reply: ReturnType<typeof deferred<void>>;
}

/**
 * 代表のワーカーの窓口のにせもの。returnTagToCandidates は、テストが答えるまで返さない。clear() は
 * ログアウトとユーザーの切り替え（onCleared の知らせ）
 */
function client() {
  const calls: Call[] = [];
  const cleared = new Set<() => void>();
  const fake = {
    returnTagToCandidates: (userId: string, tagId: string) => {
      const reply = deferred<void>();
      calls.push({ userId, tagId, reply });
      return reply.promise;
    },
    onCleared: (listener: () => void) => {
      cleared.add(listener);
      return () => cleared.delete(listener);
    },
  } as unknown as ReaderClient;
  return {
    fake,
    calls,
    clear() {
      for (const listener of cleared) listener();
    },
  };
}

function tag(name: string): Tag {
  return { id: `tag-${name}`, name, description: "", createdAt: 0 };
}

/** 待っている Promise の続きを流す */
async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function setup() {
  const c = client();
  const onReturned = vi.fn();
  const returner = new TagReturn({ client: c.fake }, onReturned);
  return { ...c, returner, onReturned, returned: returnedTags({ client: c.fake }) };
}

const K8S = tag("Kubernetes");

describe("タグを消して候補に戻す", () => {
  test("確かめの文は、名前と、手で付け外しした記録が消えて戻らないことを出す", () => {
    expect(returnConfirmText(K8S)).toBe(
      "「Kubernetes」を候補に戻します。このタグで手で付け外しした記録は消え、作り直しても戻りません。",
    );
  });

  test("押すと確かめの窓を出し、取りやめると何も送らない", () => {
    const { returner, calls } = setup();
    returner.ask(K8S);
    expect(returner.confirmOpen).toBe(true);
    expect(returner.confirming).toEqual(K8S);
    expect(reloadGuard.held).toBe(true);
    // Cancel、Esc、外側を押した（Dialog が open を false にする）
    returner.confirmOpen = false;
    expect(returner.confirming).toBeNull();
    expect(calls).toEqual([]);
    expect(reloadGuard.held).toBe(false);
    returner.dispose();
  });

  test("窓で戻すと窓を閉じて送り、送っている間は押せない。戻せたら隠し、onReturned を呼んで知らせを出す", async () => {
    const { returner, calls, onReturned, returned } = setup();
    returner.ask(K8S);
    const confirming = returner.confirm(ME);
    expect(returner.confirmOpen).toBe(false);
    expect(calls.map((c) => [c.userId, c.tagId])).toEqual([[ME, K8S.id]]);
    expect(returner.returning.has(K8S.id)).toBe(true);
    expect(reloadGuard.held).toBe(true);
    // 送っている間にもう一度押しても、窓を出さない
    returner.ask(K8S);
    expect(returner.confirmOpen).toBe(false);
    // 送り終えるまでは、一覧から隠さない
    expect(returned.has(K8S.id)).toBe(false);

    calls[0]?.reply.resolve();
    await confirming;
    expect(returner.returning.size).toBe(0);
    expect(reloadGuard.held).toBe(false);
    expect(returned.has(K8S.id)).toBe(true);
    expect(onReturned).toHaveBeenCalledWith(K8S.id);
    expect(returner.notice).toBe(returnedNotice(K8S));
    expect(returner.notice).toContain("1 分ほどたってから Reload");
    // 次に作るか、候補の一覧を読み直したら消す
    returner.clearNotice();
    expect(returner.notice).toBeNull();
    returner.dispose();
  });

  test("続けて戻したら、知らせを置き換える", async () => {
    const { returner, calls } = setup();
    returner.ask(K8S);
    const first = returner.confirm(ME);
    calls[0]?.reply.resolve();
    await first;
    const go = tag("Go");
    returner.ask(go);
    const second = returner.confirm(ME);
    // 次に戻すと、前の知らせは消える
    expect(returner.notice).toBeNull();
    calls[1]?.reply.resolve();
    await second;
    expect(returner.notice).toBe(returnedNotice(go));
    returner.dispose();
  });

  test("届かなければ隠さずに理由をそのタグに出し、もう一度押すと理由を消す", async () => {
    const { returner, calls, returned, onReturned } = setup();
    returner.ask(K8S);
    const confirming = returner.confirm(ME);
    calls[0]?.reply.reject(new ApiError("network", "fetch failed"));
    await confirming;
    expect(returned.has(K8S.id)).toBe(false);
    expect(onReturned).not.toHaveBeenCalled();
    expect(returner.notice).toBeNull();
    expect(returner.reasons.get(K8S.id)).toBe(
      "候補に戻せませんでした。sendo に届きません。通信を確かめてください。",
    );
    expect(reloadGuard.held).toBe(false);
    returner.ask(K8S);
    expect(returner.reasons.has(K8S.id)).toBe(false);
    returner.confirmOpen = false;
    returner.dispose();
  });

  test("セッションが切れたら（401）ログインし直すよう出す", async () => {
    const { returner, calls } = setup();
    returner.ask(K8S);
    const confirming = returner.confirm(ME);
    calls[0]?.reply.reject(new ApiError("unauthorized", "401"));
    await confirming;
    expect(returner.reasons.get(K8S.id)).toBe(
      "候補に戻せませんでした。ログインが切れました。ログインし直してください。",
    );
    returner.dispose();
  });

  test("送っている間にログアウトしたら（onCleared）、戻せても結果を使わず、隠す覚えも捨てる", async () => {
    const { returner, calls, clear, returned, onReturned } = setup();
    returned.add("tag-before");
    returner.ask(K8S);
    const confirming = returner.confirm(ME);
    clear();
    expect(returner.returning.size).toBe(0);
    expect(reloadGuard.held).toBe(false);
    expect(returned.has("tag-before")).toBe(false);
    calls[0]?.reply.resolve();
    await confirming;
    expect(returned.has(K8S.id)).toBe(false);
    expect(onReturned).not.toHaveBeenCalled();
    expect(returner.notice).toBeNull();
    returner.dispose();
  });

  test("押したときのユーザーではなくなった（account_changed）ら、窓・知らせ・理由と隠す覚えを捨てる", async () => {
    const { returner, calls, returned } = setup();
    returner.ask(tag("Go"));
    const first = returner.confirm(ME);
    calls[0]?.reply.reject(new ApiError("network", "fetch failed"));
    await first;
    returned.add("tag-before");
    returner.ask(K8S);
    const confirming = returner.confirm(ME);
    calls[1]?.reply.reject(new ApiError("unauthorized", "changed", undefined, ACCOUNT_CHANGED));
    await confirming;
    expect(returner.reasons.size).toBe(0);
    expect(returner.notice).toBeNull();
    expect(returned.has("tag-before")).toBe(false);
    expect(returned.has(K8S.id)).toBe(false);
    returner.dispose();
  });

  test("確かめの窓を出したままログアウトしたら、窓を閉じる", () => {
    const { returner, clear } = setup();
    returner.ask(K8S);
    clear();
    expect(returner.confirmOpen).toBe(false);
    expect(returner.confirming).toBeNull();
    expect(reloadGuard.held).toBe(false);
    returner.dispose();
  });

  test("離れたあとに戻せたら、隠して onReturned を呼ぶが、知らせは出さず、読み込み直しの印も付けない", async () => {
    const { returner, calls, returned, onReturned } = setup();
    returner.ask(K8S);
    const confirming = returner.confirm(ME);
    returner.dispose();
    expect(reloadGuard.held).toBe(false);
    calls[0]?.reply.resolve();
    await confirming;
    expect(returned.has(K8S.id)).toBe(true);
    expect(onReturned).toHaveBeenCalledWith(K8S.id);
    expect(returner.notice).toBeNull();
    expect(reloadGuard.held).toBe(false);
  });
});

describe("候補に戻したタグの覚え", () => {
  test("手元のタグの表から行が消えるまで隠し、行が残っている間は読み直しても隠したまま", () => {
    const { fake } = client();
    const returned = returnedTags({ client: fake });
    returned.add(K8S.id);
    // 戻す前から流れていた同期の答えで、行が書き直されて残っている
    returned.tagsRead([K8S, tag("Go")]);
    expect(returned.has(K8S.id)).toBe(true);
    // 同期で sendo の消した印を受けて、行が消えた
    returned.tagsRead([tag("Go")]);
    expect(returned.has(K8S.id)).toBe(false);
  });

  test("タブごとに 1 つで、Manage semantic tags を離れても残る", async () => {
    const { fake, calls } = client();
    const first = new TagReturn({ client: fake }, () => {});
    first.ask(K8S);
    const confirming = first.confirm(ME);
    calls[0]?.reply.resolve();
    await confirming;
    first.dispose();
    await flush();
    expect(returnedTags({ client: fake }).has(K8S.id)).toBe(true);
  });
});
