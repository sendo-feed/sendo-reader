import { ACCOUNT_CHANGED, ApiError, createAccountApi } from "@sendo-reader/core";
import { describe, expect, test, vi } from "vitest";
import { connectSendoUser, sendoUser } from "../src/lib/app/sendo-user";
import { describeError } from "../src/lib/errors";
import { readInEffect } from "./sendo-user-effects.svelte";

// errors.ts が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * 画面のスレッドの窓口が、画面の手元のユーザーを名乗り、断られたら代表に確かめ直しを頼む
 * （docs/decisions/local-first.md の 6）。main.ts と同じく connectSendoUser でつなぎ、窓口には sendoUser を渡す
 */
describe("画面のスレッドの名乗り", () => {
  /** 名乗った ID を覚え、session のユーザーと違えば 409 の user_mismatch で断る sendo */
  function sendo(session: { id: string }) {
    const named: (string | null)[] = [];
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const userId = request.headers.get("Sendo-User-Id");
      named.push(userId);
      if (userId !== null && userId !== session.id) {
        return Response.json(
          { error: { code: "user_mismatch", message: "the named user is not the signed-in user" } },
          { status: 409 },
        );
      }
      return Response.json({ items: [] });
    };
    return { named, fetch };
  }

  test("手元のユーザーを名乗り、つなぐ前と手元にユーザーがないときは名乗らない", async () => {
    const session = { id: "user-1" };
    const { named, fetch } = sendo(session);
    const account = createAccountApi({
      baseUrl: "https://reader.test/api/v1",
      fetch,
      ...sendoUser,
    });
    await account.listTokens();
    let user: string | null = "user-1";
    connectSendoUser({ userId: () => user, reconfirm: async () => false });
    await account.listTokens();
    user = null;
    await account.listTokens();
    expect(named).toEqual([null, "user-1", null]);
  });

  test("断られたら代表に確かめ直しを頼み、手元が替わっていれば account_changed、同じならユーザーの断りを日本語で出す", async () => {
    const session = { id: "user-2" };
    const { fetch } = sendo(session);
    const account = createAccountApi({
      baseUrl: "https://reader.test/api/v1",
      fetch,
      ...sendoUser,
    });
    const asked: string[] = [];
    let switched = true;
    connectSendoUser({
      userId: () => "user-1",
      reconfirm: async (userId) => {
        asked.push(userId);
        return switched;
      },
    });
    const changed = await account.listTokens().catch((e: unknown) => e);
    expect(changed).toBeInstanceOf(ApiError);
    expect(changed).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    // ログインは切れていないので、ログインし直しは促さない
    expect(describeError(changed)).toContain("別のアカウントでログインしていた");

    switched = false;
    const same = await account.listTokens().catch((e: unknown) => e);
    expect(same).toMatchObject({ kind: "user_mismatch" });
    expect(describeError(same)).toContain("ログインしているアカウントと合わなかった");
    expect(asked).toEqual(["user-1", "user-1"]);
  });
});

test("名乗りを読んでも、画面の effect は手元のユーザーの状態に結び付かない（同期の様子のたびに読み直さない）", () => {
  const { runs, setUser, stop } = readInEffect();
  expect(runs()).toBe(1);
  setUser("user-1");
  setUser("user-2");
  expect(runs()).toBe(1);
  stop();
});
