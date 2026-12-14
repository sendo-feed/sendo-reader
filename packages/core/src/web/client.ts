import type { Table } from "../models";
import type { LinkOpenInput, ReaderCore } from "../reader";
import type { SyncStatus } from "../sync/scheduler";
import {
  deserializeError,
  type Method,
  READER_METHODS,
  type ReaderMethod,
  type TabMessage,
  type WorkerMessage,
} from "./protocol";

export { leaderLockName, PROTOCOL_VERSION, ProtocolMismatchError } from "./protocol";

type Remote<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};

/**
 * 画面から使う、sendo-reader の中核の窓口。中身は自分のタブのワーカーにあり、すべて Promise で返す。
 * 一覧の読み出しは手元の DB だけを読むので、ネットワークを待たない。
 *
 * 画面は `@sendo-reader/core/web` としてこのファイルを読む。src/web/ は Web の実装で、UI には依存しない。
 */
export type ReaderClient = Remote<Pick<ReaderCore, ReaderMethod>> & {
  /** 今すぐ同期し、終わったときの様子を返す */
  syncNow(): Promise<SyncStatus>;
  /** 今の同期の様子 */
  status(): Promise<SyncStatus>;
  /** 手元の表が変わったら呼ぶ（どのタブで変えても届く）。やめるときは返した関数を呼ぶ */
  onChange(listener: (tables: ReadonlySet<Table>) => void): () => void;
  /** 同期の様子が変わったら呼ぶ */
  onStatus(listener: (status: SyncStatus) => void): () => void;
  /**
   * ログアウトしたか、手元にいたユーザーが別のユーザーに替わって、手元の DB を消したら呼ぶ（どのタブで
   * 起きても届く。docs/decisions/notifications.md の 4）
   */
  onCleared(listener: () => void): () => void;
  /** タブが前に出たことを知らせる（しばらく同期していなければ同期する） */
  notifyVisible(): void;
  /**
   * 今の代表（sendo に送っているタブ）。自分のワーカーが最後に知らせたもので、待たずに返す。まだ分からない
   * 間と、代表のロックを取って DB を開いている間は null
   */
  leader(): ReaderLeader | null;
  /**
   * ワーカーを止める（代表のロックと DB を離す）。そのあと窓口は答えず、leader は null を返す（ページが
   * 残っても、代表として扱わない）
   */
  stop(): void;
};

/** 自分のタブのワーカーが知っている代表。id は代表のワーカーの ID、self はこのタブが代表か */
export interface ReaderLeader {
  id: string;
  self: boolean;
}

/** 自分のタブのワーカー（runReaderWorker を動かすもの）につなぐ */
export function connectReader(worker: Worker): ReaderClient {
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (e: Error) => void }
  >();
  const changeListeners = new Set<(tables: ReadonlySet<Table>) => void>();
  const statusListeners = new Set<(status: SyncStatus) => void>();
  const clearedListeners = new Set<() => void>();
  let leader: ReaderLeader | null = null;

  const post = (message: TabMessage) => worker.postMessage(message);

  worker.addEventListener("message", (event: MessageEvent<WorkerMessage>) => {
    const message = event.data;
    if (message.type === "result") {
      const waiter = pending.get(message.id);
      if (waiter === undefined) return;
      pending.delete(message.id);
      if (message.result.ok) waiter.resolve(message.result.value);
      else waiter.reject(deserializeError(message.result.error));
    } else if (message.type === "changed") {
      const tables = new Set(message.tables);
      for (const listener of changeListeners) listener(tables);
    } else if (message.type === "status") {
      for (const listener of statusListeners) listener(message.status);
    } else if (message.type === "cleared") {
      for (const listener of clearedListeners) listener();
    } else if (message.type === "leader") {
      leader = message.leaderId === null ? null : { id: message.leaderId, self: message.self };
    }
  });

  function call(method: Method, args: unknown[]): Promise<unknown> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      post({ type: "call", id, method, args });
    });
  }

  const client: Record<string, unknown> = {};
  for (const method of READER_METHODS) {
    client[method] = (...args: unknown[]) => call(method, args);
  }
  // 代表が入れ替わって同じ呼び出しを送り直すときも同じ ID で作る。
  client.createFolder = (name: string) => call("createFolder", [name, crypto.randomUUID()]);
  client.createWorkspace = (name: string) => call("createWorkspace", [name, crypto.randomUUID()]);
  // 代表が入れ替わって送り直すときも、同じイベント ID で始める（覚えがなければ、この ID で作る）
  client.beginArticleView = (articleId: string) =>
    call("beginArticleView", [articleId, crypto.randomUUID()]);
  // 閲覧のないリンクも、送り直すときに同じイベント ID にする
  client.recordLinkOpen = (input: LinkOpenInput) =>
    call("recordLinkOpen", [input, crypto.randomUUID()]);
  client.syncNow = () => call("syncNow", []);
  client.status = () => call("status", []);
  client.onChange = (listener: (tables: ReadonlySet<Table>) => void) => {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  };
  client.onStatus = (listener: (status: SyncStatus) => void) => {
    statusListeners.add(listener);
    return () => statusListeners.delete(listener);
  };
  client.onCleared = (listener: () => void) => {
    clearedListeners.add(listener);
    return () => clearedListeners.delete(listener);
  };
  client.notifyVisible = () => post({ type: "visible" });
  client.leader = () => leader;
  client.stop = () => {
    leader = null;
    worker.terminate();
  };
  return client as ReaderClient;
}
