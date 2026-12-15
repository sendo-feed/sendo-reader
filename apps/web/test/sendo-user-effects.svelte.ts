import { flushSync } from "svelte";
import { connectSendoUser, sendoUser } from "../src/lib/app/sendo-user";

/**
 * 画面の手元のユーザーを $state に持ち（ReaderState の user と同じ）、$effect の中で名乗りを読む（System の画面の
 * 実行の記録のように、effect の中で窓口を呼ぶのと同じ）。effect が走った回数と、ユーザーを替える関数を返す
 */
export function readInEffect(): {
  runs: () => number;
  setUser: (id: string) => void;
  stop: () => void;
} {
  let user = $state<{ id: string } | null>({ id: "user-1" });
  connectSendoUser({ userId: () => user?.id ?? null, reconfirm: async () => false });
  let runs = 0;
  const stop = $effect.root(() => {
    $effect(() => {
      sendoUser.userId();
      runs += 1;
    });
  });
  flushSync();
  return {
    runs: () => runs,
    setUser: (id) => {
      user = { id };
      flushSync();
    },
    stop,
  };
}
