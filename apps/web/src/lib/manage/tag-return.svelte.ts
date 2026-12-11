import { ACCOUNT_CHANGED, ApiError, type Tag } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { reloadGuard } from "../app/reload-guard.svelte";
import { describeError } from "../errors";

/**
 * 候補に戻したタグの ID（docs/decisions/tags.md の 4）。タブのメモリーに置き、Manage semantic tags の Tags の
 * 一覧でその場で隠す。手元のタグの表からその行が消えるまで隠したままにする（消える前に、戻す前から流れていた
 * 同期の答えで行が書き直されても、出し直さない）。Manage semantic tags を離れても残し、ログアウトとユーザーの
 * 切り替えで捨てる
 */
export class ReturnedTags {
  #ids = $state<ReadonlySet<string>>(new Set());

  constructor(client: ReaderClient) {
    client.onCleared(() => this.clear());
  }

  /** 隠すタグか */
  has(id: string): boolean {
    return this.#ids.has(id);
  }

  add(id: string): void {
    if (this.#ids.has(id)) return;
    this.#ids = new Set([...this.#ids, id]);
  }

  /** 手元のタグの表を読んだ。行が消えたタグを、覚えから外す */
  tagsRead(tags: readonly Tag[]): void {
    const present = new Set(tags.map((tag) => tag.id));
    const kept = [...this.#ids].filter((id) => present.has(id));
    if (kept.length !== this.#ids.size) this.#ids = new Set(kept);
  }

  clear(): void {
    if (this.#ids.size > 0) this.#ids = new Set();
  }
}

const returnedByClient = new WeakMap<ReaderClient, ReturnedTags>();

/**
 * そのタブの、候補に戻したタグの覚え（Manage semantic tags を離れても残す）。窓口（reader.client）は、部品が直に
 * 持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export function returnedTags(reader: { readonly client: ReaderClient }): ReturnedTags {
  const client = reader.client;
  let returned = returnedByClient.get(client);
  if (returned === undefined) {
    returned = new ReturnedTags(client);
    returnedByClient.set(client, returned);
  }
  return returned;
}

/** 確かめの窓の文 */
export function returnConfirmText(tag: Tag): string {
  return `「${tag.name}」を候補に戻します。このタグで手で付け外しした記録は消え、作り直しても戻りません。`;
}

/** 戻したときの知らせ */
export function returnedNotice(tag: Tag): string {
  return `「${tag.name}」を候補に戻しました。直近 30 日の記事に多く出る語なら、1 分ほどたってから Reload すると候補の一覧に出ます。`;
}

/**
 * Manage semantic tags の Tags の一覧の、タグごとの Return to candidates（docs/decisions/tags.md の 4・8）。
 *
 * 押したら、いつも確かめの窓を出す。窓で戻したら窓を閉じ、答えを待って送る（操作キューには積まない）。送って
 * いる間は、そのタグの Return to candidates を押せなくする。
 *
 * - 戻せたら（204 か 404）、タグの ID を覚えて Tags の一覧で隠し（ReturnedTags）、onReturned を呼び（画面が、
 *   この画面でタグにした候補の鍵を、出さない集まりから外す）、Tags の一覧の上に知らせを 1 つ出す（続けて
 *   戻したら置き換える）。知らせは、次に作るか戻すか、候補の一覧を読み直すか（clearNotice）、Manage semantic
 *   tags を離れたら消す
 * - 戻せなかったら、タグは一覧に残し、そのタグの行の横に理由を出す。もう一度押すか、離れたら消す
 * - 確かめの窓を出している間と、戻している間は、読み込み直さない（reloadGuard。docs/decisions/ui.md の 5）
 * - ログアウトとユーザーの切り替え（onCleared か、core が返す account_changed の、先に届いたほう）では、
 *   送っている分の結果は使わず、窓、知らせ、理由を捨てる
 */
export class TagReturn {
  /** 確かめの窓で尋ねているタグ */
  confirming = $state<Tag | null>(null);
  #confirmOpen = $state(false);
  /** 送って、答えを待っているタグの ID */
  returning = $state<ReadonlySet<string>>(new Set());
  /** Tags の一覧の上に出す、戻した知らせ */
  notice = $state<string | null>(null);
  /** 戻せなかった理由（タグの ID ごと） */
  reasons = $state<ReadonlyMap<string, string>>(new Map());

  readonly #client: ReaderClient;
  readonly #returned: ReturnedTags;
  readonly #onReturned: (tagId: string) => void;
  /** ログアウトとユーザーの切り替えで上げる。上がったら、待っていた結果を捨てる */
  #generation = 0;
  #release: (() => void) | null = null;
  /** 部品を外した */
  #disposed = false;
  readonly #stopListening: () => void;

  /** 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs） */
  constructor(reader: { readonly client: ReaderClient }, onReturned: (tagId: string) => void) {
    const client = reader.client;
    this.#client = client;
    this.#returned = returnedTags(reader);
    this.#onReturned = onReturned;
    this.#stopListening = client.onCleared(() => this.#clear());
  }

  /** 確かめの窓を出しているか */
  get confirmOpen(): boolean {
    return this.#confirmOpen;
  }

  /** 確かめの窓を閉じた（Cancel、Esc、外側を押した）。何も送らない */
  set confirmOpen(open: boolean) {
    if (open) return;
    this.#confirmOpen = false;
    this.confirming = null;
    this.#guard();
  }

  /** Return to candidates を押した。確かめの窓を出し、そのタグの理由を消す */
  ask(tag: Tag): void {
    if (this.returning.has(tag.id)) return;
    this.#dropReason(tag.id);
    this.confirming = tag;
    this.#confirmOpen = true;
    this.#guard();
  }

  /** 確かめの窓で Return to candidates を押した（userId は押したときの手元のユーザー） */
  async confirm(userId: string): Promise<void> {
    const tag = this.confirming;
    this.#confirmOpen = false;
    this.confirming = null;
    if (tag === null || this.returning.has(tag.id)) {
      this.#guard();
      return;
    }
    this.notice = null;
    const generation = this.#generation;
    this.returning = new Set([...this.returning, tag.id]);
    this.#guard();
    try {
      await this.#client.returnTagToCandidates(userId, tag.id);
      if (generation !== this.#generation) return;
      this.#returned.add(tag.id);
      this.#onReturned(tag.id);
      if (!this.#disposed) this.notice = returnedNotice(tag);
    } catch (error) {
      if (generation !== this.#generation) return;
      if (error instanceof ApiError && error.code === ACCOUNT_CHANGED) {
        // 押したときのユーザーではなくなった。前のユーザーのタグの名前を、次のユーザーの画面に残さない
        this.#clear();
        return;
      }
      if (!this.#disposed) {
        this.reasons = new Map([
          ...this.reasons,
          [tag.id, `候補に戻せませんでした。${describeError(error)}`],
        ]);
      }
    } finally {
      if (generation === this.#generation) {
        const next = new Set(this.returning);
        next.delete(tag.id);
        this.returning = next;
        this.#guard();
      }
    }
  }

  /** 次に作るか、候補の一覧を読み直した。戻した知らせを消す */
  clearNotice(): void {
    this.notice = null;
  }

  /**
   * 部品を外した（Manage semantic tags を離れた）。知らせの受け取りと読み込み直しの印を外す。外したあとに
   * 戻せたら、隠す覚えと onReturned は使い（タブのメモリーのもの）、知らせと理由は出さない
   */
  dispose(): void {
    this.#disposed = true;
    this.#stopListening();
    this.#release?.();
    this.#release = null;
  }

  #dropReason(id: string): void {
    if (!this.reasons.has(id)) return;
    const next = new Map(this.reasons);
    next.delete(id);
    this.reasons = next;
  }

  /** 確かめの窓を出しているか、戻している間だけ、読み込み直しの印を付ける */
  #guard(): void {
    const holding = !this.#disposed && (this.#confirmOpen || this.returning.size > 0);
    if (holding) this.#release ??= reloadGuard.hold();
    else {
      this.#release?.();
      this.#release = null;
    }
  }

  #clear(): void {
    this.#generation += 1;
    this.confirming = null;
    this.#confirmOpen = false;
    this.returning = new Set();
    this.#returned.clear();
    this.notice = null;
    this.reasons = new Map();
    this.#guard();
  }
}
