import {
  ApiError,
  type TagCandidate,
  type TagCandidateAction,
  type TagCandidateResult,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describeError } from "./errors";
import { reloadGuard } from "./reload-guard.svelte";

/** 押した候補と、その操作 */
export interface QueuedCandidate {
  candidate: TagCandidate;
  kind: TagCandidateAction["kind"];
}

/** 送れずに一覧に戻した候補と、その理由 */
export interface ReturnedCandidate {
  candidate: TagCandidate;
  reason: string;
}

/**
 * Manage semantic tags で押した、候補の除外とタグにする操作の並び（docs/decisions/tags.md の 4）。
 *
 * 押した分はタブのメモリーに並べ、そのとき並んでいる分をまとめて core に渡す（core が 1 件ごとに
 * 同じ人かを確かめて順に送る）。Manage semantic tags を離れても残り、並びが空になるまで送る。送り
 * 終えていない分があるうちは、読み込み直さない（reloadGuard。docs/decisions/ui.md の 5）。
 * ログアウトとユーザーの切り替えでは、並びも戻した候補も捨てる
 */
export class TagCandidateQueue {
  /** 並んでいて、まだ core に渡していない分 */
  queued = $state<QueuedCandidate[]>([]);
  /** core に渡して、結果を待っている分 */
  sending = $state<QueuedCandidate[]>([]);
  /** 送れずに一覧に戻した候補（Manage semantic tags を開いている間だけ持つ） */
  returned = $state<ReturnedCandidate[]>([]);

  readonly #client: ReaderClient;
  /** Manage semantic tags を開いてから送り終えた候補の鍵（古い読み直しの答えで出さない） */
  #sent = new Set<string>();
  /** 開いている Manage semantic tags の数 */
  #open = 0;
  /** ログアウトとユーザーの切り替えで上げる。上がったら、待っていた結果を捨てる */
  #generation = 0;
  #draining = false;
  #release: (() => void) | null = null;

  constructor(client: ReaderClient) {
    this.#client = client;
    client.onCleared(() => this.#clear());
  }

  /** 送り終えていない数（並び ＋ 送っている分） */
  get remaining(): number {
    return this.queued.length + this.sending.length;
  }

  /** 候補の一覧に出さない鍵か（並んでいる、送っている、開いてから送り終えた） */
  hides(key: string): boolean {
    return (
      this.#sent.has(key) ||
      this.queued.some((item) => item.candidate.key === key) ||
      this.sending.some((item) => item.candidate.key === key)
    );
  }

  /** 候補を押した。その場で一覧から消え、裏で送る */
  push(kind: QueuedCandidate["kind"], candidate: TagCandidate): void {
    if (this.hides(candidate.key)) return;
    this.returned = this.returned.filter((item) => item.candidate.key !== candidate.key);
    this.queued = [...this.queued, { candidate, kind }];
    void this.#drain();
  }

  /**
   * Manage semantic tags を開いた。開いてから送り終えた候補の集まりを作り直す。返した関数で閉じる
   * （戻した候補の理由を捨てる。離れている間に送れなかった候補は、開き直すと sendo の一覧に出る）
   */
  open(): () => void {
    this.#open += 1;
    this.#sent = new Set();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.#open -= 1;
      if (this.#open === 0) this.returned = [];
    };
  }

  /** 候補の一覧を読み直した。戻した候補の理由を捨てる（送れていないので、読み直した一覧に出る） */
  dismissReturned(): void {
    this.returned = [];
  }

  async #drain(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    this.#release ??= reloadGuard.hold();
    try {
      while (this.queued.length > 0) {
        const generation = this.#generation;
        const batch = this.queued;
        this.queued = [];
        this.sending = batch;
        const results = await this.#send(batch);
        // 送っている間にログアウトしたか、ユーザーが替わった。前のユーザーの候補は出さない
        if (generation !== this.#generation) return;
        const user = await this.#client.currentUser().catch(() => undefined);
        if (generation !== this.#generation) return;
        // 手元のユーザーがいない（ログアウトの知らせより先に結果が届いた）。知らせと同じに捨てる
        if (user === null) {
          this.#clear();
          return;
        }
        const returned: ReturnedCandidate[] = [];
        batch.forEach((item, i) => {
          const result = results[i];
          if (result?.ok === true) this.#sent.add(item.candidate.key);
          else if (this.#open > 0) {
            returned.push({ candidate: item.candidate, reason: describeFailure(result) });
          }
        });
        this.sending = [];
        if (returned.length > 0) this.returned = [...this.returned, ...returned];
      }
    } finally {
      this.#draining = false;
      // 捨てたあとに押された分は、続けて送る
      if (this.queued.length > 0) void this.#drain();
      else this.#settle();
    }
  }

  /** 並びを渡して、1 件ごとの結果を受け取る。呼び出しごと失敗したら、どれも同じ失敗にする */
  async #send(batch: readonly QueuedCandidate[]): Promise<TagCandidateResult[]> {
    const actions = batch.map(({ candidate, kind }) => ({
      kind,
      key: candidate.key,
      label: candidate.label,
    }));
    try {
      return await this.#client.applyTagCandidates(actions);
    } catch (error) {
      // 版の違うタブの代表に当たったときなど。文は describeError で作り、そのまま出す（invalid は、
      // code がなければ message をそのまま出す）
      const reason = describeError(error);
      return actions.map(() => ({ ok: false, kind: "invalid", message: reason }) as const);
    }
  }

  /** 送り終えたら、読み込み直しの印を外す */
  #settle(): void {
    if (this.remaining > 0) return;
    this.#release?.();
    this.#release = null;
  }

  #clear(): void {
    this.#generation += 1;
    this.queued = [];
    this.sending = [];
    this.returned = [];
    this.#sent = new Set();
    this.#release?.();
    this.#release = null;
  }
}

/** 1 件の失敗を、画面に出す文にする */
function describeFailure(result: TagCandidateResult | undefined): string {
  if (result === undefined || result.ok) return describeError(undefined);
  return describeError(new ApiError(result.kind, result.message, undefined, result.code));
}

const queues = new WeakMap<ReaderClient, TagCandidateQueue>();

/** そのタブの並び（Manage semantic tags を離れても残す） */
export function tagCandidateQueue(client: ReaderClient): TagCandidateQueue {
  let queue = queues.get(client);
  if (queue === undefined) {
    queue = new TagCandidateQueue(client);
    queues.set(client, queue);
  }
  return queue;
}
