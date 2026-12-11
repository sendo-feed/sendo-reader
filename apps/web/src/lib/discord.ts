import type { ReaderClient } from "@sendo-reader/core/web";

/** Settings の Discord が呼ぶ窓口（reader.client） */
export interface DiscordActionsReader {
  readonly client: Pick<ReaderClient, "disconnectDiscord" | "unsubscribeDiscord">;
}

/**
 * Settings の Discord（components/settings/Discord.svelte）の、連携の解除とチャンネルの購読の解除。どちらも
 * sendo に届かないとできない（core の窓口が sendo に送り、手元の購読も直す）。失敗は投げ、部品が理由を出す。
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class DiscordActions {
  readonly #client: DiscordActionsReader["client"];

  constructor(reader: DiscordActionsReader) {
    this.#client = reader.client;
  }

  /** Discord の連携を解除する */
  async disconnect(userId: string): Promise<void> {
    await this.#client.disconnectDiscord(userId);
  }

  /** チャンネルの購読を解除する */
  async unsubscribe(userId: string, feedId: string): Promise<void> {
    await this.#client.unsubscribeDiscord(userId, feedId);
  }
}
