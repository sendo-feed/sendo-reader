import { flushSync } from "svelte";
import type { StatusPoller, StatusUpdatesConnection } from "../src/lib/system-status.svelte";

/**
 * System の画面（routes/System.svelte）と同じ順と同じ effect で、読み直しと状態の通知を始める。effect の
 * 依存の取り違え（読み直しの中で読む状態で effect が走り直す）を、本番と同じ道で確かめるため。
 * System.svelte の effect（読み直し、状態の通知、画面全体を替える失敗）を足すか並べ替えたら、ここも直す
 */
export function startLikeSystemPage(
  poller: StatusPoller<unknown>,
  health: StatusPoller<unknown>,
  connection: StatusUpdatesConnection,
): () => void {
  const destroy = $effect.root(() => {
    $effect(() => poller.start());
    $effect(() => health.start());
    $effect(() => connection.start());
    $effect(() => {
      if (health.fatal !== null) poller.fail(health.fatal);
    });
    $effect(() => {
      if (poller.fatal !== null) {
        health.fail(poller.fatal);
        connection.stop();
      }
    });
  });
  flushSync();
  return destroy;
}

/** 状態が変わったあとの effect を、本番と同じく走らせる */
export function flushEffects(): void {
  flushSync();
}
