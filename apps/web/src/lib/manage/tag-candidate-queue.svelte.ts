import {
  ACCOUNT_CHANGED,
  ApiError,
  type TagCandidate,
  type TagCandidateAction,
  type TagCandidateResult,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { apiVersionNotice, refusalOf } from "../app/api-version-notice.svelte";
import { reloadGuard } from "../app/reload-guard.svelte";
import { describeError } from "../errors";

/** 押した候補と、その操作と、押したときの手元のユーザー */
export interface QueuedCandidate {
  candidate: TagCandidate;
  kind: TagCandidateAction["kind"];
  userId: string;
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
 * 同じ人かを確かめて順に送る。押したときのユーザーと違えば送らない）。Manage semantic tags を離れても
 * 残り、並びが空になるまで送る。送り終えていない分があるうちは、読み込み直さない（reloadGuard。
 * docs/decisions/ui.md の 5）。
 *
 * - ログアウトとユーザーの切り替えでは、並びも戻した候補も捨てる（onCleared か、core が返す
 *   account_changed の、先に届いたほうで）
 * - 401（セッションが切れた）なら、まとまりの残りと並んでいる分を送らずに戻し、ログインし直すまで
 *   （候補の一覧を読めるか、読み込み直すか、手元を消すまで）押した分もその場で戻す
 * - 版で断られた（412。docs/decisions/local-first.md の 7）ときも 401 と同じに止め、どれが古いかを見分けて
 *   知らせる。止めたのを解くのも同じ（候補の一覧を読めるか、同期が通ったとき）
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
  /**
   * そのうちタグにした候補の、応答のタグの ID → 候補の鍵（docs/decisions/tags.md の 4）。そのタグをこの画面で
   * 候補に戻したら、鍵を #sent から外す
   */
  #promoted = new Map<string, string>();
  /**
   * 候補に戻したタグの鍵。次に候補の一覧を読み直す（Reload）までは出さない（手元の一覧は戻す前に読んだもので、
   * 自動では読み直さない。docs/decisions/tags.md の 4）
   */
  #awaitingReread = new Set<string>();
  /**
   * 開いてから候補に戻したタグの ID。タグにした結果が届く前に（先に作れたタグが同期で一覧に出て）戻したときも、
   * 結果が届いたら、その鍵を送り終えた候補の集まりに入れない
   */
  #returnedTags = new Set<string>();
  /** 開いている Manage semantic tags の数 */
  #open = 0;
  /** ログアウトとユーザーの切り替えで上げる。上がったら、待っていた結果を捨てる */
  #generation = 0;
  /** 401 か、版の断りを受けた理由。ある間は送らない */
  #stopped: string | null = null;
  #draining = false;
  #release: (() => void) | null = null;

  /** 最後に同期できた時刻（同期の様子で知る） */
  #lastSyncedAt: number | null = null;

  constructor(client: ReaderClient) {
    this.#client = client;
    client.onCleared(() => this.#clear());
    client.onStatus((status) => {
      // 同期が通ったのはセッションが有効だからなので、401 で止めていたら解く（別のタブで同じユーザーで
      // ログインし直したとき。候補の一覧は同期では読み直さないので、ここで知る）
      const synced = status.lastSyncedAt;
      if (synced !== null && (this.#lastSyncedAt === null || synced > this.#lastSyncedAt)) {
        if (this.#lastSyncedAt !== null && status.error === null) this.#stopped = null;
        this.#lastSyncedAt = synced;
      }
    });
  }

  /** 送り終えていない数（並び ＋ 送っている分） */
  get remaining(): number {
    return this.queued.length + this.sending.length;
  }

  /** 候補の一覧に出さない鍵か（並んでいる、送っている、開いてから送り終えた） */
  hides(key: string): boolean {
    return (
      this.#sent.has(key) ||
      this.#awaitingReread.has(key) ||
      this.queued.some((item) => item.candidate.key === key) ||
      this.sending.some((item) => item.candidate.key === key)
    );
  }

  /** 候補を押した（userId は押したときの手元のユーザー）。その場で一覧から消え、裏で送る */
  push(kind: QueuedCandidate["kind"], candidate: TagCandidate, userId: string): void {
    if (this.hides(candidate.key)) return;
    this.returned = this.returned.filter((item) => item.candidate.key !== candidate.key);
    if (this.#stopped !== null) {
      this.#giveBack([{ candidate, kind, userId }], this.#stopped);
      return;
    }
    this.queued = [...this.queued, { candidate, kind, userId }];
    // 前のまとまりの答えを待っている間も、押した分を読み込み直しで失わない
    this.#release ??= reloadGuard.hold();
    void this.#drain();
  }

  /**
   * Manage semantic tags を開いた。開いてから送り終えた候補の集まりを作り直す。返した関数で閉じる
   * （戻した候補の理由を捨てる。離れている間に送れなかった候補は、開き直すと sendo の一覧に出る）
   */
  open(): () => void {
    this.#open += 1;
    this.#sent = new Set();
    this.#promoted = new Map();
    this.#awaitingReread = new Set();
    this.#returnedTags = new Set();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.#open -= 1;
      if (this.#open === 0) this.returned = [];
    };
  }

  /**
   * 候補の一覧を読めた。戻した候補の理由を捨てる（送れていないので、読み直した一覧に出る）。読めた
   * のはセッションが有効だからなので、401 で止めていたら解く（別のタブで同じユーザーでログインし
   * 直したとき。手元は消えないので onCleared は来ない）
   */
  candidatesRead(): void {
    this.#awaitingReread = new Set();
    this.returned = [];
    this.#stopped = null;
  }

  /**
   * タグを候補に戻した。この画面でタグにした候補のタグなら、その鍵を開いてから送り終えた候補の集まりから外し、
   * 次の読み直し（Reload）で sendo が返せば出す。読み直すまでは、手元の古い一覧から出さない
   * （docs/decisions/tags.md の 4）
   */
  tagReturned(tagId: string): void {
    this.#returnedTags.add(tagId);
    const key = this.#promoted.get(tagId);
    if (key === undefined) return;
    this.#promoted.delete(tagId);
    this.#sent.delete(key);
    this.#awaitingReread.add(key);
  }

  async #drain(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.queued.length > 0 && this.#stopped === null) {
        const generation = this.#generation;
        // 同じユーザーが押した分を、まとめて渡す
        const userId = this.queued[0]?.userId ?? "";
        const end = this.queued.findIndex((item) => item.userId !== userId);
        const batch = end === -1 ? this.queued : this.queued.slice(0, end);
        this.queued = end === -1 ? [] : this.queued.slice(end);
        this.sending = batch;
        const results = await this.#send(userId, batch);
        // 送っている間にログアウトしたか、ユーザーが替わった。前のユーザーの候補は出さない
        if (generation !== this.#generation) return;
        if (results.some((result) => !result.ok && result.code === ACCOUNT_CHANGED)) {
          // 押したときのユーザーではなくなった。そのユーザーの分だけを捨てる（全部を捨てるのは
          // onCleared。替わったあとのユーザーが押した分は送る）
          this.sending = [];
          this.queued = this.queued.filter((item) => item.userId !== userId);
          continue;
        }
        // 1 件でも通れば、版の知らせを消す（docs/decisions/ui.md の 5）
        if (results.some((result) => result.ok)) apiVersionNotice.passed();
        const failed: { item: QueuedCandidate; reason: string }[] = [];
        batch.forEach((item, i) => {
          const result = results[i];
          if (result?.ok === true) {
            const tagId = item.kind === "promote" ? result.tagId : undefined;
            if (tagId !== undefined && this.#returnedTags.has(tagId)) {
              // 結果が届く前に、そのタグを候補に戻していた
              this.#awaitingReread.add(item.candidate.key);
            } else {
              this.#sent.add(item.candidate.key);
              if (tagId !== undefined) this.#promoted.set(tagId, item.candidate.key);
            }
          } else failed.push({ item, reason: describeFailure(result) });
        });
        this.sending = [];
        for (const { item, reason } of failed) this.#giveBack([item], reason);
        const expired = results.find(
          (result) =>
            !result.ok && (result.kind === "unauthorized" || result.kind === "api_version"),
        );
        if (expired !== undefined) {
          // セッションが切れたか、版で断られた。並んでいる分も送らずに戻す
          if (!expired.ok && expired.kind === "api_version")
            void apiVersionNotice.refused(refusalOf(expired.code));
          this.#stopped = describeFailure(expired);
          const rest = this.queued;
          this.queued = [];
          this.#giveBack(rest, this.#stopped);
        }
      }
    } finally {
      this.#draining = false;
      // 捨てたあとに押された分は、続けて送る
      if (this.queued.length > 0 && this.#stopped === null) void this.#drain();
      else this.#settle();
    }
  }

  /** 並びを渡して、1 件ごとの結果を受け取る。呼び出しごと失敗したら、どれも同じ失敗にする */
  async #send(userId: string, batch: readonly QueuedCandidate[]): Promise<TagCandidateResult[]> {
    const actions = batch.map(({ candidate, kind }) => ({
      kind,
      key: candidate.key,
      label: candidate.label,
    }));
    try {
      return await this.#client.applyTagCandidates(userId, actions);
    } catch (error) {
      // 版の違うタブの代表に当たったときなど。文は describeError で作り、そのまま出す（invalid は、
      // code がなければ message をそのまま出す）
      const reason = describeError(error);
      return actions.map(() => ({ ok: false, kind: "invalid", message: reason }) as const);
    }
  }

  /** 送れなかった候補を、開いていれば理由と一緒に一覧に戻す（離れていれば、開き直すと出る） */
  #giveBack(items: readonly QueuedCandidate[], reason: string): void {
    if (this.#open === 0 || items.length === 0) return;
    this.returned = [...this.returned, ...items.map(({ candidate }) => ({ candidate, reason }))];
  }

  /** 送り終えたら、読み込み直しの印を外す */
  #settle(): void {
    if (this.remaining > 0) return;
    this.#release?.();
    this.#release = null;
  }

  #clear(): void {
    this.#generation += 1;
    this.#stopped = null;
    this.queued = [];
    this.sending = [];
    this.returned = [];
    this.#sent = new Set();
    this.#promoted = new Map();
    this.#awaitingReread = new Set();
    this.#returnedTags = new Set();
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

/**
 * そのタブの並び（Manage semantic tags を離れても残す）。窓口（reader.client）は、部品が直に持たないように
 * reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export function tagCandidateQueue(reader: { readonly client: ReaderClient }): TagCandidateQueue {
  const client = reader.client;
  let queue = queues.get(client);
  if (queue === undefined) {
    queue = new TagCandidateQueue(client);
    queues.set(client, queue);
  }
  return queue;
}
