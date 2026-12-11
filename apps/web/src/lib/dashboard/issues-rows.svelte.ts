import {
  ApiError,
  type Bell,
  bellRemoval,
  type Feed,
  feedName,
  type UserHealthMetric,
  type UserHealthTarget,
} from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describeError } from "../errors";
import { BellList } from "../notifications/bells.svelte";
import {
  bellContent,
  formatIssueValue,
  formatMinutes,
  isCandidateSubscribed,
  isNoArticles,
  issueSection,
} from "./issues";
import type { IssuesLoader } from "./issues-loader.svelte";

/** Issues の行が読む窓口（reader.client）と手元の状態（ReaderState のうち、使うもの） */
export interface IssuesRowsReader {
  readonly client: Pick<
    ReaderClient,
    | "onChange"
    | "listBells"
    | "listLatestArticleDates"
    | "subscribe"
    | "syncNow"
    | "unsubscribe"
    | "removeBell"
  >;
  /** タブで選んでいるワークスペース（All なら undefined） */
  readonly workspaceIds: readonly string[] | undefined;
  readonly workspaceDataReady: boolean;
  /** 選んでいる範囲の購読 */
  readonly feeds: readonly Feed[];
  /** すべての購読（範囲の外も） */
  readonly allFeeds: readonly Feed[];
  readonly articlesVersion: number;
}

/** 行の操作が覚えさせる先（IssuesLoader のうち、使うもの） */
export type IssuesRowsLoader = Pick<
  IssuesLoader,
  "candidateSubscribed" | "hideBell" | "bellWritten" | "subscribedUrls"
>;

function setRow(
  map: ReadonlyMap<string, string>,
  id: string,
  text: string | null,
): ReadonlyMap<string, string> {
  const next = new Map(map);
  if (text === null) next.delete(id);
  else next.set(id, text);
  return next;
}

/**
 * Issues のタブの行（components/dashboard/IssuesContent.svelte。docs/decisions/dashboard-issues.md の 4・6）。
 * 対象の名前と中身を引く手元の購読・ベル・記事のあるフィードと、行の操作を持つ。
 *
 * - 手元の購読は、ワークスペースの範囲で手元の一覧を読み直している間（reader.feeds が空になる）は、前に読めた
 *   一覧のままにする（その間に、手元にある購読を「まだ手元にありません」と出さないため）
 * - 手元の購読・記事のあるフィード・ベルを読み終えるまで（ready が false）は、行とカードを出さない（読む前に
 *   「まだ手元にありません」や、記事のない購読を最後の記事からの長さで出さないため）。記事のあるフィードと
 *   ベルは、読めなかったときも読み終えたとする
 * - Subscribe は sendo に届かないとできない操作で、待っている間の表示と失敗の文を行に出す。移転先の候補を、元の
 *   購読と同じワークスペースに足し、元の購読はやめない。足せたら、応答の実際の所属が今の範囲の外なら知らせ、
 *   指標を読み直す。元の購読の所属先が sendo で消えていた（workspace_not_found）ら、同期で手元の所属を直す
 * - Unsubscribe と Remove bell は、購読の管理と Settings の Bells と同じ操作で、手元に反映して操作キューに積む。
 *   Unsubscribe は確かめの窓を出してから行う。Remove bell は行をすぐ消し、外す操作を送り終えたあとに始めた
 *   読み直しの答えが届くまで、行とカードの補足に出さない（loader の hideBell・bellWritten）
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class IssuesRows {
  /** 手元の購読（範囲の読み直しの間は、前に読めた一覧） */
  feeds = $state.raw<readonly Feed[]>([]);
  /** 記事が手元に 1 件でもあるフィード（記事のない購読の見分けに使う。4）。読めなければ null */
  withArticles = $state.raw<ReadonlySet<string> | null>(null);
  /** 移転先の候補を購読している途中の購読（フィード ID） */
  subscribing = $state.raw<ReadonlySet<string>>(new Set());
  /** 行ごとの、操作の失敗の文と知らせ（フィード ID かベルの ID ごと） */
  rowErrors = $state.raw<ReadonlyMap<string, string>>(new Map());
  rowNotices = $state.raw<ReadonlyMap<string, string>>(new Map());
  /** 購読をやめる確かめを出している購読 */
  confirming = $state.raw<Feed | null>(null);
  confirmOpen = $state(false);
  confirmError = $state<string | null>(null);

  readonly ready = $derived.by(
    () => this.#bellList.loaded && this.#articlesRead && this.#feedsRead,
  );

  readonly #reader: IssuesRowsReader;
  readonly #loader: () => IssuesRowsLoader;
  readonly #bellList: BellList;
  #feedsRead = $state(false);
  #articlesRead = $state(false);

  /** loader は、部品が受け取った IssuesLoader を読む関数 */
  constructor(reader: IssuesRowsReader, loader: () => IssuesRowsLoader) {
    this.#reader = reader;
    this.#loader = loader;
    this.#bellList = new BellList(reader);
  }

  /** 手元のベル */
  get bells(): readonly Bell[] {
    return this.#bellList.bells;
  }

  /** 手元の購読・ベル・記事のあるフィードを読む effect を作る。部品の初期化の中で呼ぶ */
  connect(): void {
    const reader = this.#reader;
    $effect(() => this.#bellList.watch());

    $effect(() => {
      if (reader.workspaceIds !== undefined && !reader.workspaceDataReady) return;
      this.feeds = reader.feeds;
      this.#feedsRead = true;
    });

    $effect(() => {
      void reader.articlesVersion;
      let active = true;
      reader.client.listLatestArticleDates().then(
        (dates) => {
          if (!active) return;
          this.withArticles = new Set(dates.keys());
          this.#articlesRead = true;
        },
        () => {
          if (!active) return;
          this.withArticles = null;
          this.#articlesRead = true;
        },
      );
      return () => {
        active = false;
      };
    });
  }

  feedOf(id: string): Feed | null {
    return this.feeds.find((feed) => feed.id === id) ?? null;
  }

  bellOf(id: string): Bell | null {
    return this.#bellList.bells.find((bell) => bell.id === id) ?? null;
  }

  /** 対象の名前。手元にない対象は null */
  targetName(metric: string, target: UserHealthTarget): string | null {
    if (issueSection(metric) === "bells") {
      const bell = this.bellOf(target.target);
      return bell === null ? null : bellContent(bell, this.feeds);
    }
    if (issueSection(metric) === "subscriptions") {
      const feed = this.feedOf(target.target);
      return feed === null ? null : feedName(feed);
    }
    // 知らない指標の対象は、名前を文字のまま出す（Health と同じ）
    return target.target;
  }

  /**
   * 行の値（4）。値が null なら出さない。長く記事のない購読（subscription-quiet）は、手元の購読（feed）があれば、
   * 記事が 1 件もなければ購読してからの長さ、あれば最後の記事からの長さにする
   */
  rowValue(metric: UserHealthMetric, target: UserHealthTarget, feed: Feed | null = null): string {
    if (target.value === null) return "";
    if (metric.metric === "subscription-quiet" && feed !== null) {
      const noArticles =
        this.withArticles !== null &&
        isNoArticles({
          value: target.value,
          unit: target.unit,
          subscribedAt: feed.createdAt,
          judgedAt: metric.judgedAt,
          hasArticles: this.withArticles.has(feed.id),
        });
      return noArticles
        ? `No articles · subscribed ${formatMinutes(target.value)}`
        : `Last article ${formatIssueValue(target.value, target.unit)}`;
    }
    if (metric.metric === "subscription-fetch-failure") {
      return `Failing ${formatIssueValue(target.value, target.unit)}`;
    }
    if (metric.metric === "bell-limited") return `${target.value.toLocaleString()} not sent`;
    if (metric.metric === "subscription-quiet") {
      return `Last article ${formatIssueValue(target.value, target.unit)}`;
    }
    return formatIssueValue(target.value, target.unit);
  }

  /** 移転先の候補を、もう購読しているか（この画面で足せたものも含む） */
  isSubscribed(url: string): boolean {
    return isCandidateSubscribed(url, this.#reader.allFeeds, this.#loader().subscribedUrls);
  }

  /** 移転先の候補を、元の購読と同じワークスペースに足す（6） */
  async subscribeCandidate(feed: Feed, url: string): Promise<void> {
    if (this.subscribing.has(feed.id)) return;
    const reader = this.#reader;
    this.subscribing = new Set([...this.subscribing, feed.id]);
    this.rowErrors = setRow(this.rowErrors, feed.id, null);
    this.rowNotices = setRow(this.rowNotices, feed.id, null);
    try {
      // 未割り当て（null）なら、購読の追加の画面と同じく、所属先を省いて sendo のデフォルトに入れる。所属を
      // 持たない手元の行（undefined。check-old-sendo: 手元に残った行）には、何も指定しない
      const added = await reader.client.subscribe(
        url,
        null,
        feed.workspaceId === undefined ? null : (feed.workspaceId ?? { useDefault: true }),
      );
      // 購読による読み直しの間も、利用者が選んだ範囲から判定する（購読の追加の画面と同じ）
      const scope = reader.workspaceIds;
      const actual = added?.workspaceId;
      const outside =
        scope !== undefined && actual !== undefined && (actual === null || !scope.includes(actual));
      this.rowNotices = setRow(
        this.rowNotices,
        feed.id,
        outside ? "購読しました。追加先は現在の閲覧範囲外です。" : "購読しました。",
      );
      this.#loader().candidateSubscribed(url);
    } catch (error) {
      // 元の購読の所属先が sendo で消えていた。同期で手元の所属を直す（購読の追加の画面と同じ）
      if (error instanceof ApiError && error.code === "workspace_not_found") {
        void reader.client.syncNow().catch(() => {});
      }
      this.rowErrors = setRow(this.rowErrors, feed.id, describeError(error));
    } finally {
      const next = new Set(this.subscribing);
      next.delete(feed.id);
      this.subscribing = next;
    }
  }

  /** 購読をやめる確かめの窓を出す */
  askUnsubscribe(feed: Feed): void {
    this.confirming = feed;
    this.confirmError = null;
    this.confirmOpen = true;
  }

  /**
   * 購読をやめる（購読の管理と同じ操作。6）。手元に反映して操作キューに積む。送り終えるまで指標は読まずに読み込み中に
   * する（Dashboard が、購読の所属を変える操作が残っている間は読まない）
   */
  async unsubscribe(): Promise<void> {
    const feed = this.confirming;
    if (feed === null) return;
    this.confirmError = null;
    try {
      await this.#reader.client.unsubscribe(feed.id);
      this.confirmOpen = false;
    } catch (error) {
      this.confirmError = describeError(error);
    }
  }

  /** ベルを外す（Settings の Bells と同じ操作。6） */
  async removeBell(bell: Bell): Promise<void> {
    this.rowErrors = setRow(this.rowErrors, bell.id, null);
    this.#loader().hideBell(bell.id);
    try {
      await this.#bellList.change(
        (bells) => bellRemoval(bells, bell.id),
        () => this.#reader.client.removeBell(bell.id),
      );
      this.#loader().bellWritten(bell.id, true);
    } catch (error) {
      this.#loader().bellWritten(bell.id, false);
      this.rowErrors = setRow(this.rowErrors, bell.id, describeError(error));
    }
  }
}
