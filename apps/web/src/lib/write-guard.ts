/**
 * 楽観的な更新と、手元の DB の読み直しの順番を見張る（#583）。
 *
 * 既読・スターを切り替えると、画面はすぐ書き換え（楽観的な更新）、手元の DB への書き込みはそのあとに
 * 終わる。その間に、書き込みの前に頼んだ読み直し（変更の知らせで始まる）の結果が届くと、古い状態で
 * 表示を戻してしまう。戻った表示から次の切り替えを決めると、逆の操作になったり、押したいボタンが
 * なくなったりして、最後の操作が sendo に届かない。
 *
 * 読み直しは頼むときに begin() で番号を取り、結果を出す前に fresh() で記事ごとに確かめる。次の結果は
 * その記事について古いので、出さずに楽観的な表示を残す：
 * - 頼んだあとに、その記事を書き換えた（書き込みを始めた、または終えた）
 * - 結果が届いたときに、その記事の書き込みが終わっていない
 * 書き込みを終えたあとに頼んだ読み直しは、書いた内容を読むので出してよい。
 */
export class WriteGuard {
  /** 読み直しを頼んだ、書き込みを始めた・終えたの通し番号 */
  #seq = 0;
  /** 記事ごとの、終わっていない書き込みの数と、最後に書き換えた番号 */
  readonly #articles = new Map<string, { pending: number; changedAt: number }>();

  /** 読み直しを頼む前に呼ぶ。返した番号を fresh() に渡す */
  begin(): number {
    this.#seq += 1;
    return this.#seq;
  }

  /**
   * 記事を楽観的に書き換えて、手元の DB に書く。書き終えるか失敗するまで、その記事の読み直しの
   * 結果を出さない
   */
  async write<T>(ids: Iterable<string>, fn: () => Promise<T>): Promise<T> {
    const targets = [...new Set(ids)];
    this.#seq += 1;
    for (const id of targets) {
      const entry = this.#articles.get(id) ?? { pending: 0, changedAt: 0 };
      entry.pending += 1;
      entry.changedAt = this.#seq;
      this.#articles.set(id, entry);
    }
    try {
      return await fn();
    } finally {
      this.#seq += 1;
      for (const id of targets) {
        const entry = this.#articles.get(id);
        if (entry === undefined) continue;
        entry.pending -= 1;
        entry.changedAt = this.#seq;
      }
    }
  }

  /** begin() で取った番号の読み直しの結果を、その記事に出してよいか */
  fresh(id: string, ticket: number): boolean {
    const entry = this.#articles.get(id);
    return entry === undefined || (entry.pending === 0 && entry.changedAt < ticket);
  }
}
