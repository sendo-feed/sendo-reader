/**
 * 手元の DB と同期を持つワーカー（db.worker.ts）を起こす。ワーカーの URL は、lib/app/trusted.ts の
 * Trusted Types の sendo-worker のポリシーを通し、自分のオリジンの URL だけを許す（Service Worker の
 * 登録も同じ。lib/app/service-worker.ts）。
 */
import { connectReader, type ReaderClient } from "@sendo-reader/core/web";
import workerUrl from "../db.worker.ts?worker&url";
import { trustedScriptUrl } from "./app/trusted";

/** 手元の DB と同期を持つワーカー */
export interface StartedReader {
  client: ReaderClient;
  /** ワーカーを止める。代表のロックと DB を離し、そのあと client は答えない */
  stop: () => void;
}

/** 手元の DB と同期を持つワーカーを起こし、その窓口を返す */
export function startReader(): StartedReader {
  const worker = new Worker(trustedScriptUrl(workerUrl), { type: "module", name: "sendo-reader" });
  const client = connectReader(worker);
  return { client, stop: () => client.stop() };
}
