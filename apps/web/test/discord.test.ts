import { describe, expect, test } from "vitest";
import { DiscordActions } from "../src/lib/settings/discord";
import { requestSync, syncNow } from "../src/lib/sync";

/** Settings の Discord の操作（lib/settings/discord.ts）と、部品から同期を頼む口（lib/sync.ts） */

describe("DiscordActions", () => {
  test("連携の解除とチャンネルの購読の解除を、そのユーザーで窓口に頼む。失敗はそのまま投げる", async () => {
    const calls: string[] = [];
    let failure: Error | null = null;
    const actions = new DiscordActions({
      client: {
        disconnectDiscord: async (userId) => {
          if (failure !== null) throw failure;
          calls.push(`disconnect ${userId}`);
        },
        unsubscribeDiscord: async (userId, feedId) => {
          if (failure !== null) throw failure;
          calls.push(`unsubscribe ${userId} ${feedId}`);
        },
      },
    });
    await actions.unsubscribe("u1", "feed-1");
    await actions.disconnect("u1");
    expect(calls).toEqual(["unsubscribe u1 feed-1", "disconnect u1"]);

    failure = new Error("届かない");
    await expect(actions.unsubscribe("u1", "feed-2")).rejects.toBe(failure);
    await expect(actions.disconnect("u1")).rejects.toBe(failure);
  });
});

describe("同期を頼む口", () => {
  test("syncNow は終わるまで待ち、届かなければ投げる", async () => {
    let finish: () => void = () => {};
    let done = false;
    const waiting = syncNow({
      client: {
        syncNow: () =>
          new Promise((resolve) => {
            finish = () => resolve({} as never);
          }),
      },
    }).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    finish();
    await waiting;
    expect(done).toBe(true);

    const error = new Error("届かない");
    await expect(syncNow({ client: { syncNow: () => Promise.reject(error) } })).rejects.toBe(error);
  });

  test("requestSync は待たず、届かなくても投げない", async () => {
    let calls = 0;
    requestSync({
      client: {
        syncNow: () => {
          calls += 1;
          return Promise.reject(new Error("届かない"));
        },
      },
    });
    expect(calls).toBe(1);
    // 拒否を捨てていなければ、未処理の拒否で落ちる
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
