import type { Article } from "@sendo-reader/core";

/** 楽観的に書き換える項目 */
export type WrittenFields = Partial<Pick<Article, "readAt" | "starredAt">>;

/**
 * 楽観的な更新と、手元の DB の読み直しの順番を見張る（#583）。
 *
 * 既読・スターを切り替えると、画面はすぐ書き換え（楽観的な更新）、手元の DB への書き込みはそのあとに
 * 終わる。その間に、書き込みの前に頼んだ読み直し（変更の知らせで始まる）の結果が届くと、古い状態で
 * 表示を戻してしまう。戻った表示から次の切り替えを決めると、逆の操作になったり、押したいボタンが
 * なくなったりして、最後の操作が sendo に届かない。
 *
 * 読み直しは read() で包み、結果を出す前に記事ごとに確かめる。次の結果はその記事について
 * 古いので、書き換えた項目（楽観的な値）を重ねて出す。ほかの項目は読んだものを出す：
 * - 頼んだあとに、その記事を書き換えた（書き込みを始めた、または終えた）
 * - 結果が届いたときに、その記事の書き込みが終わっていない
 * 書き込みを終えたあとに頼んだ読み直しは、書いた内容を読むのでそのまま出す。
 *
 * 記事ごとの記録は、書き終えて、それより前に頼んだ読み直しが残っていなければ消す（増え続けない）。
 */
export class WriteGuard {
  /** 読み直しを頼んだ、書き込みを始めた・終えたの通し番号 */
  #seq = 0;
  /** 結果を待っている読み直しの番号 */
  readonly #reading = new Set<number>();
  /**
   * 記事ごとの、終わっていない書き込みの数、最後に書き換えた番号、書き込みごとの書き換えた項目（始めた
   * 番号の順。書けなかった書き込みの分は外す）
   */
  readonly #articles = new Map<
    string,
    { pending: number; changedAt: number; writes: Map<number, WrittenFields> }
  >();

  /**
   * 手元の DB を読み、結果を apply で出す形にする。apply には、記事ごとに重ねる項目を返す written を渡す
   * （読み終えたところで呼ぶので、その間に記録を消さない）。返す ticket は読み直しを頼んだ順の番号
   */
  async read<T, R>(
    fn: () => Promise<T>,
    apply: (value: T, written: (id: string) => WrittenFields | null) => R,
  ): Promise<{ value: R; ticket: number }> {
    this.#seq += 1;
    const ticket = this.#seq;
    this.#reading.add(ticket);
    try {
      const value = await fn();
      return { value: apply(value, (id) => this.#written(id, ticket)), ticket };
    } finally {
      this.#reading.delete(ticket);
      this.#prune();
    }
  }

  /**
   * 記事を楽観的に書き換えて（fields）、手元の DB に書く。書き終えるか失敗するまで、その記事の読み直しの
   * 結果には fields を重ねる
   */
  async write<T>(ids: Iterable<string>, fields: WrittenFields, fn: () => Promise<T>): Promise<T> {
    const targets = [...new Set(ids)];
    this.#seq += 1;
    const started = this.#seq;
    for (const id of targets) {
      const entry = this.#articles.get(id) ?? { pending: 0, changedAt: 0, writes: new Map() };
      entry.pending += 1;
      entry.changedAt = started;
      entry.writes.set(started, fields);
      this.#articles.set(id, entry);
    }
    let failed = false;
    try {
      return await fn();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      this.#seq += 1;
      for (const id of targets) {
        const entry = this.#articles.get(id);
        if (entry === undefined) continue;
        entry.pending -= 1;
        entry.changedAt = this.#seq;
        // 書けなかったら、手元の DB はこの書き込みの前のまま。この書き込みの項目は重ねない
        if (failed) entry.writes.delete(started);
      }
      this.#prune();
    }
  }

  /** ticket の読み直しの結果が、その記事について古ければ、重ねる項目を返す（古くなければ null） */
  #written(id: string, ticket: number): WrittenFields | null {
    const entry = this.#articles.get(id);
    if (entry === undefined || (entry.pending === 0 && entry.changedAt < ticket)) return null;
    return Object.assign({}, ...entry.writes.values()) as WrittenFields;
  }

  /** 古い結果を待つ読み直しが残っていない、書き終えた記事の記録を消す */
  #prune(): void {
    const oldest = Math.min(...this.#reading);
    for (const [id, entry] of this.#articles) {
      if (entry.pending === 0 && entry.changedAt < oldest) this.#articles.delete(id);
    }
  }
}
