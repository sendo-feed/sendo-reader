import {
  type Feed,
  type FeedFetchTimes,
  feedBell,
  feedBellChange,
  feedBellWordsChange,
  parseBellWords,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { BellList } from "../notifications/bells.svelte";
import { notificationSuggestion } from "../notifications/notification-suggestion.svelte";

/** 購読の管理の Feeds が読む窓口（reader.client）と手元の状態（ReaderState のうち、使うもの） */
export interface ManageFeedsReader {
  readonly client: Pick<
    ReaderClient,
    | "onChange"
    | "listBells"
    | "listLatestArticleDates"
    | "setFeedBell"
    | "setFeedBellWords"
    | "setFeedAutoTagging"
    | "getFeedFetchTimes"
    | "refreshFeedFetchTimes"
    | "moveFeed"
    | "moveFeedToWorkspace"
    | "unsubscribe"
  >;
  readonly user: { id: string } | null;
}

/** 取得時刻を読んでいるか（unavailable は sendo に届かなかった。手元の記録があれば、それを出す） */
export type FetchTimesStatus = "loading" | "ready" | "unavailable";

/** 言葉を決めた結果。invalid は sendo の上限を超えて積まなかった、unchanged はもうその組だった */
export type BellWordsResult = "invalid" | "unchanged" | "saved";

/**
 * 購読の管理の Feeds（components/manage/Feeds.svelte）の読み込みと購読ごとの操作。部品は、開いている窓や入力などの
 * 表示の状態を持ち、失敗の文を出す（ここの操作は失敗を投げる）。
 *
 * - 購読ごとの最新記事の日付は、手元の DB の記事か購読の表が変わったら読み直す。前の読み込みの答えは使わない
 * - ベル（lib/notifications/bells.svelte.ts）は押したらすぐ出し、手元の DB への書き込みはそのあとに待つ。sendo へは同期で送る。
 *   付けたら、この端末で通知を受けていなければ勧める（docs/decisions/notifications.md の 1。ベルの操作は待たせない）。
 *   確かめている間にもう一度押して外したら、勧めない
 * - 購読の窓を開いている間は、取得時刻を手元の記録から出し、sendo に聞き直して置き換える。窓を閉じるか購読を
 *   替えたら、前の答えは使わない
 * - 自動のタグを付けないの切り替え、フォルダとワークスペースの移動、購読をやめる操作は、手元に積んで同期で送る
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ManageFeeds {
  /** 手元に見えるベル */
  readonly bellList: BellList;
  /** 購読ごとの、同期済みの最新記事の日付（まだ読んでいなければ null） */
  latestArticleDates = $state.raw<Map<string, number> | null>(null);
  /** 開いている窓の購読の取得時刻 */
  fetchTimes = $state<FeedFetchTimes | null>(null);
  fetchTimesStatus = $state<FetchTimesStatus>("loading");

  readonly #reader: ManageFeedsReader;
  readonly #userId = $derived.by(() => this.#reader.user?.id);

  constructor(reader: ManageFeedsReader) {
    this.#reader = reader;
    this.bellList = new BellList(reader);
  }

  /**
   * 読み込みの effect を作る。部品の初期化の中で呼ぶ。opened は、窓を開いている購読の ID（開いていなければ null）
   */
  connect(opened: () => string | null): void {
    const client = this.#reader.client;

    $effect(() => {
      this.latestArticleDates = null;
      if (this.#userId === undefined) return;
      let active = true;
      let lastRead = 0;
      const readLatestArticles = () => {
        const read = ++lastRead;
        client.listLatestArticleDates().then(
          (dates) => {
            if (active && read === lastRead) this.latestArticleDates = dates;
          },
          () => {},
        );
      };
      const off = client.onChange((tables) => {
        if (tables.has("articles") || tables.has("feeds")) readLatestArticles();
      });
      readLatestArticles();
      return () => {
        active = false;
        off();
      };
    });

    $effect(() => {
      if (this.#userId === undefined) return;
      return this.bellList.watch();
    });

    $effect(() => {
      const feedId = opened();
      this.fetchTimes = null;
      this.fetchTimesStatus = "loading";
      if (feedId === null || this.#userId === undefined) return;
      let active = true;
      void (async () => {
        try {
          const cached = await client.getFeedFetchTimes(feedId);
          if (!active) return;
          this.fetchTimes = cached;
          const latest = await client.refreshFeedFetchTimes(feedId);
          if (!active) return;
          if (latest !== null) this.fetchTimes = latest;
          this.fetchTimesStatus = latest === null ? "unavailable" : "ready";
        } catch {
          if (active) this.fetchTimesStatus = "unavailable";
        }
      })();
      return () => {
        active = false;
      };
    });
  }

  /** ベルが付いているか（購読だけでも、購読 AND 言葉でも） */
  hasBell(feedId: string): boolean {
    return this.bellList.bells.some((bell) => bell.feedId === feedId);
  }

  /** 出している購読のベル（core の feedBell）の言葉。購読だけのベルなら空 */
  bellWords(feedId: string): string {
    return feedBell(this.bellList.bells, feedId)?.words ?? "";
  }

  /** 同じ購読に、出しているベルのほかにもベルがあるか（ほかのクライアントで付けたものなど） */
  hasOtherBells(feedId: string): boolean {
    return this.bellList.bells.filter((bell) => bell.feedId === feedId).length > 1;
  }

  /**
   * ベルを付け外しする。sendo に断られたら、同期のあとに手元の DB が戻り、読み直した表示も戻る。書けなければ
   * 失敗を投げる
   */
  async toggleBell(feedId: string): Promise<void> {
    const on = !this.hasBell(feedId);
    await this.bellList.change(
      (bells) => feedBellChange(bells, feedId, on),
      () => this.#reader.client.setFeedBell(feedId, on),
    );
    if (on) void notificationSuggestion.offer(() => this.hasBell(feedId));
  }

  /**
   * 出している購読のベルを、その言葉の購読 AND 言葉のベルにする（空なら購読だけのベル）。sendo の上限を超える
   * 言葉は積まない（invalid。理由は入力の下に出している）。もうその組なら（大文字と小文字だけ違うなど）積まない
   * （unchanged）。書けなければ失敗を投げる
   */
  async setBellWords(feedId: string, input: string): Promise<BellWordsResult> {
    const parsed = parseBellWords(input);
    if (typeof parsed === "string" && parsed !== "empty") return "invalid";
    const words = parsed === "empty" ? null : parsed;
    const { remove, add } = feedBellWordsChange(this.bellList.bells, feedId, words);
    if (remove.length === 0 && add === undefined) return "unchanged";
    await this.bellList.change(
      (bells) => feedBellWordsChange(bells, feedId, words),
      () => this.#reader.client.setFeedBellWords(feedId, input),
    );
    return "saved";
  }

  /**
   * 購読に自動のタグを付けないを切り替える（sendo の docs/decisions/auto-tagging.md の 9）。記事のタグは sendo が
   * 外す・付け直し、同期で届く
   */
  setAutoTagging(feedId: string, enabled: boolean): Promise<void> {
    return this.#reader.client.setFeedAutoTagging(feedId, enabled);
  }

  /** フォルダを移す（null はフォルダなし） */
  moveToFolder(feedId: string, folderId: string | null): Promise<void> {
    return this.#reader.client.moveFeed(feedId, folderId);
  }

  /**
   * 購読をワークスペースへ移す（null はワークスペースなし）。購読の ID がまだなければ何もせず false を返す
   */
  async moveToWorkspace(feed: Feed, workspaceId: string | null): Promise<boolean> {
    if (feed.subscriptionId === undefined) return false;
    await this.#reader.client.moveFeedToWorkspace(feed.id, feed.subscriptionId, workspaceId);
    return true;
  }

  unsubscribe(feedId: string): Promise<void> {
    return this.#reader.client.unsubscribe(feedId);
  }

  /** 最新記事の古い順（Oldest first）。まだ記事のない購読は後ろ */
  oldestFirst(feeds: readonly Feed[]): Feed[] {
    const dates = this.latestArticleDates;
    return [...feeds].sort((a, b) => {
      const first = dates?.get(a.id) ?? Infinity;
      const second = dates?.get(b.id) ?? Infinity;
      return first === second ? 0 : first - second;
    });
  }
}
