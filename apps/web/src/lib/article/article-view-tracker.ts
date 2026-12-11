import type {
  ArticleViewStart,
  ArticleViewValues,
  LinkKind,
  LinkOpenInput,
} from "@sendo-reader/core";

/**
 * 記事の閲覧の、読んでいた時間とどこまで読んだかを測って積む（docs/decisions/activity.md）。
 *
 * - 閲覧は、見えている記事の画面に記事を出している間（1）。始めたら core に知らせ、閲覧の覚え（4）を
 *   受け取る。読んでいた時間は「覚えの値＋ここで数えた分」、どこまで読んだかは「覚えの値と測った値の
 *   大きいほう」で積む
 * - 読んでいた時間は、見えていてフォーカスがあり、最後の操作から 60 秒以内の間だけ、単調な時計で
 *   数える（2）。操作のたびには時刻を覚えるだけで、DB に書かない
 * - 途中は 60 秒ごとに、終わりにも積む。値が増えていない 60 秒ごとは、覚えの更新した時刻だけを書く（4、5）
 * - 操作のない 10 分で終え、そのあとの操作で新しい閲覧を始める（1）
 *
 * DOM に触れるところ（操作の知らせ、見えているか、どこまで読んだか（本文のかたまりが画面に入ったか））は、
 * 呼び出し側（article-viewing.svelte.ts。記事の画面の DOM と出来事をつなぐ）が渡す。
 *
 * 元の記事と本文のリンクを開いたこと（linkOpened）も、閲覧と同じ列で、閲覧のイベント ID を付けて core に
 * 頼む。一覧から元の記事を開いたときは、閲覧なしで lib/reader/reader-moves.svelte.ts（ReaderMoves の openOriginal）が頼む。
 */

/** 最後の操作からこの長さの間だけ、読んでいた時間を数える */
export const ACTIVE_WINDOW_MS = 60_000;
/** 途中で積む間隔 */
export const FLUSH_INTERVAL_MS = 60_000;
/** 操作のない状態がこの長さ続いたら、閲覧を終える */
export const IDLE_END_MS = 10 * 60_000;

export interface ArticleViewClient {
  beginArticleView(articleId: string): Promise<ArticleViewStart>;
  touchArticleView(view: ArticleViewValues): Promise<void>;
  recordArticleView(view: ArticleViewValues): Promise<void>;
  recordLinkOpen(input: LinkOpenInput): Promise<void>;
}

export interface ArticleViewEnvironment {
  /** 単調な時計（performance.now） */
  monotonic(): number;
  /** 壁の時計（Date.now）。覚えの更新した時刻に使う */
  wall(): number;
  /** 文書が見えていて、フォーカスがあるか */
  attentive(): boolean;
  /**
   * いま画面に入っている本文のかたまりで測った、その記事のどこまで読んだか（0〜100）。閲覧を始めるときに
   * 読む。別の記事のかたまりしか見張っていなければ 0
   */
  currentDepth(articleId: string): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

interface ActiveView {
  articleId: string;
  /** begin の答えを待っている間は null */
  start: ArticleViewStart | null;
  /** この画面で数えた読んでいた時間（ミリ秒） */
  counted: number;
  /** 数え終えた時刻（単調な時計） */
  countedAt: number;
  /** 最後の操作の時刻（単調な時計と壁の時計） */
  lastOperation: number;
  lastOperationWall: number;
  depth: number;
  /** 最後に積んだ値（まだ積んでいなければ null） */
  recorded: { seconds: number; depth: number } | null;
  /** begin の答えを待っている */
  starting: boolean;
  /** 始めたときの世代 */
  generation: number;
}

export class ArticleViewTracker {
  readonly #client: ArticleViewClient;
  readonly #env: ArticleViewEnvironment;
  #view: ActiveView | null = null;
  /** 出している記事（閲覧が終わっても、操作があれば同じ記事で始め直す） */
  #shown: string | null = null;
  /** ログアウトとユーザーの切り替えで上げる。前の世代で積んだ頼みは、動くときに何もしない */
  #generation = 0;
  #timer: unknown = null;
  #attentive = false;
  /** 書き込みを 1 つずつ流す（積む順を入れ替えない） */
  #writes: Promise<void> = Promise.resolve();

  constructor(client: ArticleViewClient, env: ArticleViewEnvironment) {
    this.#client = client;
    this.#env = env;
  }

  /** 見えている記事の画面に記事を出した（前に戻った、読み込み直したときも）。null なら出していない */
  show(articleId: string | null): void {
    // 同じ記事を出し続けているなら何もしない。操作のない 10 分で終えたあとは、操作で始め直す（1）
    if (articleId === this.#shown) return;
    this.#end(false);
    this.#shown = articleId;
    if (articleId !== null) this.#begin(articleId);
  }

  /** 画面が裏に回った、ページを離れる。出している閲覧を終える */
  hide(): void {
    this.#end(false);
    this.#shown = null;
  }

  /** キー、ポインター、ホイール、タッチ、フォーカスが戻った */
  operation(): void {
    const now = this.#env.monotonic();
    // スリープから戻った直後の操作が 60 秒ごとの確かめより先に来ても、10 分を過ぎた閲覧は続けない
    if (this.#view !== null && this.#idle(this.#view, now)) this.#end(true);
    if (this.#view === null) {
      // 操作のない 10 分で終えたあとの操作は、新しい閲覧の始まり
      if (this.#shown !== null && this.#env.attentive()) this.#begin(this.#shown);
      return;
    }
    this.#account(now);
    this.#view.lastOperation = now;
    this.#view.lastOperationWall = this.#env.wall();
  }

  /** 見えているか、フォーカスがあるかが変わった */
  attentionChanged(): void {
    const attentive = this.#env.attentive();
    if (this.#view !== null) this.#account(this.#env.monotonic());
    const regained = attentive && !this.#attentive;
    this.#attentive = attentive;
    if (regained) this.operation();
  }

  /** 測ったどこまで読んだか（0〜100）。大きいほうを残す */
  depth(articleId: string, value: number): void {
    // 閲覧がない間の値と、別の記事の値（記事を替えた直後に、前の記事の見張りから届く）は捨てる。
    // 始めるときに、いま画面に入っているかたまりで測り直す
    if (this.#view === null || this.#view.articleId !== articleId) return;
    this.#view.depth = Math.max(this.#view.depth, clampDepth(value));
  }

  /**
   * 記事の画面で、元の記事を開いた、本文のリンクを押した（docs/decisions/activity.md の 6）。閲覧の
   * 中なら、閲覧のイベント ID を渡して同じリンクを同じ ID にする。頼みは閲覧の書き込みと同じ列で
   * 流すので、begin の答えを待っていれば、その答えを使う
   */
  linkOpened(articleId: string, kind: LinkKind, url: string): void {
    const view = this.#view?.articleId === articleId ? this.#view : null;
    const generation = this.#generation;
    this.#queue(async () => {
      if (generation !== this.#generation) return;
      // 閲覧の中なのに begin が失敗したままなら、やり直してから積む（同じリンクを同じ ID にするため）
      if (view !== null && view.start === null) {
        try {
          view.start = await this.#client.beginArticleView(view.articleId);
        } catch {
          // 始められなければ、閲覧なしとして積む
        }
        if (generation !== this.#generation) return;
      }
      const start = view?.start ?? null;
      await this.#client.recordLinkOpen({
        articleId,
        kind,
        url,
        viewEventId: start?.eventId ?? null,
        userId: start?.userId ?? null,
      });
    });
  }

  /** ログアウトとユーザーの切り替えで、出している閲覧を積まずに捨てる */
  discard(): void {
    this.#stopTimer();
    this.#view = null;
    this.#shown = null;
    this.#generation += 1;
  }

  /** 部品を外すとき */
  destroy(): void {
    this.hide();
  }

  /** 書き込みを待つ（テスト用） */
  settled(): Promise<void> {
    return this.#writes;
  }

  #begin(articleId: string): void {
    const now = this.#env.monotonic();
    const view: ActiveView = {
      articleId,
      start: null,
      counted: 0,
      countedAt: now,
      lastOperation: now,
      lastOperationWall: this.#env.wall(),
      depth: clampDepth(this.#env.currentDepth(articleId)),
      recorded: null,
      starting: false,
      generation: this.#generation,
    };
    this.#view = view;
    this.#attentive = this.#env.attentive();
    this.#stopTimer();
    this.#timer = this.#env.setInterval(() => this.#tick(), FLUSH_INTERVAL_MS);
    this.#requestStart(view);
  }

  /**
   * core に閲覧を始めてもらう。答えを待つ間に閲覧が終わっても、終わりの書き込みは同じ閲覧を見るので、
   * 答えはいつも使う。失敗したら、次の 60 秒ごとにやり直す
   */
  #requestStart(view: ActiveView): void {
    if (view.start !== null || view.starting) return;
    view.starting = true;
    this.#queue(async () => {
      // 頼みが動く前にログアウトしたら、次のユーザーで始めない
      if (view.generation !== this.#generation) return;
      try {
        view.start = await this.#client.beginArticleView(view.articleId);
      } finally {
        view.starting = false;
      }
    });
  }

  /** 最後の操作から 60 秒以内で、見えていてフォーカスがある間だけを数える */
  #account(now: number): void {
    const view = this.#view;
    if (view === null) return;
    if (this.#attentive) {
      const until = Math.min(now, view.lastOperation + ACTIVE_WINDOW_MS);
      view.counted += Math.max(0, until - view.countedAt);
    }
    view.countedAt = now;
  }

  #tick(): void {
    const view = this.#view;
    if (view === null) return;
    const now = this.#env.monotonic();
    if (this.#idle(view, now)) {
      // 操作のない 10 分で終える。更新した時刻は最後の操作の時刻（すぐあとの操作を続きにしない）
      this.#end(true);
      return;
    }
    this.#account(now);
    this.#requestStart(view);
    this.#write(view, this.#env.wall());
  }

  /** 最後の操作から 10 分たった。単調な時計はスリープの間に止まることがあるので、壁の時計でも見る */
  #idle(view: ActiveView, now: number): boolean {
    return (
      now - view.lastOperation >= IDLE_END_MS ||
      this.#env.wall() - view.lastOperationWall >= IDLE_END_MS
    );
  }

  #end(idle: boolean): void {
    const view = this.#view;
    this.#stopTimer();
    if (view === null) return;
    this.#account(this.#env.monotonic());
    this.#view = null;
    this.#write(view, idle ? view.lastOperationWall : this.#env.wall());
  }

  /** 値が増えたか、まだ積んでいないなら積む。そうでなければ、覚えの更新した時刻だけを書く */
  #write(view: ActiveView, touchedAt: number): void {
    this.#queue(async () => {
      if (view.generation !== this.#generation) return;
      // 頼みは順に流れるので、ここに来たときは先の begin の成否が決まっている。失敗していたら
      // ここでやり直す（答えを待つ間に閉じて、そのあと begin が失敗したときも、終わりの値を積む）
      if (view.start === null) {
        try {
          view.start = await this.#client.beginArticleView(view.articleId);
        } catch {
          return;
        }
        // 答えを待つ間にログアウトしたら、答えは次のユーザーの覚えなので積まない
        if (view.generation !== this.#generation) return;
      }
      const start = view.start;
      const values: ArticleViewValues = {
        userId: start.userId,
        articleId: start.articleId,
        eventId: start.eventId,
        startedAt: start.startedAt,
        activeMs: start.activeMs + view.counted,
        depth: Math.max(start.depth, view.depth),
        touchedAt,
      };
      const seconds = Math.floor(values.activeMs / 1000);
      const grown =
        view.recorded === null ||
        seconds > view.recorded.seconds ||
        values.depth > view.recorded.depth;
      if (grown) {
        await this.#client.recordArticleView(values);
        // 積めたときだけ覚える（失敗したら、次の 60 秒か終わりにもう一度積む）
        view.recorded = { seconds, depth: values.depth };
      } else {
        await this.#client.touchArticleView(values);
      }
    });
  }

  #queue(task: () => Promise<void>): void {
    this.#writes = this.#writes.then(task).catch(() => {
      // 書けなくても（ワーカーが止まった、ログアウトした）、画面は止めない
    });
  }

  #stopTimer(): void {
    if (this.#timer !== null) this.#env.clearInterval(this.#timer);
    this.#timer = null;
  }
}

function clampDepth(value: number): number {
  return Math.min(100, Math.max(0, Math.floor(value)));
}

/**
 * 本文のかたまりのうち、画面に一度でも入ったいちばん深いものまでの文字数の割合（0〜100。
 * docs/decisions/activity.md の 3）。いちばん最後のかたまりが入ったら 100。文字のない本文は、
 * 最後のかたまりが入ったら 100、それまでは 0
 */
export function depthOf(lengths: readonly number[], deepestSeen: number): number {
  if (deepestSeen < 0 || lengths.length === 0) return 0;
  if (deepestSeen >= lengths.length - 1) return 100;
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total === 0) return 0;
  let reached = 0;
  for (let index = 0; index <= deepestSeen; index++) reached += lengths[index] ?? 0;
  return Math.floor((reached / total) * 100);
}

/** 本文の入れ物の div に付ける印（ArticleBody.svelte） */
export const DEPTH_GROUP_ATTRIBUTE = "data-depth-group";

/** かたまりを選ぶのに使う、要素の形（テストで DOM なしに作れるように、使うところだけ） */
export interface DepthBlockElement {
  readonly children: ArrayLike<DepthBlockElement>;
  hasAttribute(name: string): boolean;
}

/**
 * どこまで読んだかを数えるかたまり（docs/decisions/activity.md の 3）。本文の根と、印の付いた入れ物の
 * div の中に降り、その子の要素（入れ物でないもの）を文書の順に並べる。入れ物の中の文字は、ArticleBody が
 * span で包んであるので、要素として並ぶ
 */
export function depthBlocks<T extends DepthBlockElement>(root: T): T[] {
  const blocks: T[] = [];
  const visit = (parent: DepthBlockElement) => {
    for (const child of Array.from(parent.children) as T[]) {
      if (child.hasAttribute(DEPTH_GROUP_ATTRIBUTE)) visit(child);
      else blocks.push(child);
    }
  };
  visit(root);
  return blocks;
}

/**
 * かたまりの文字数を、文字とは別に決めた要素に付ける印（ArticleBody.svelte の YouTube の動画と Speaker Deck の
 * スライド。リンクの文字は出さず「Open on …」に替えるが、文字数は元のリンクの文字で数える。activity.md の 3）
 */
export const DEPTH_LENGTH_ATTRIBUTE = "data-depth-length";

/** 文字数を数えるのに使う、DOM の節の形（テストで DOM なしに作れるように、使うところだけ） */
export interface DepthLengthNode {
  readonly nodeType: number;
  readonly textContent: string | null;
  readonly childNodes: ArrayLike<DepthLengthNode>;
  getAttribute?(name: string): string | null;
  querySelector?(selectors: string): unknown;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;

/**
 * かたまりの文字数（docs/decisions/activity.md の 3）。ふつうは文字の数（textContent）。中に印
 * （data-depth-length）の付いた要素があれば、その要素はその値で数える
 */
export function depthLength(block: DepthLengthNode): number {
  const marked = `[${DEPTH_LENGTH_ATTRIBUTE}]`;
  if (
    block.getAttribute?.(DEPTH_LENGTH_ATTRIBUTE) == null &&
    block.querySelector?.(marked) == null
  ) {
    return (block.textContent ?? "").length;
  }
  return countLength(block);
}

function countLength(node: DepthLengthNode): number {
  if (node.nodeType === TEXT_NODE || node.nodeType === CDATA_SECTION_NODE) {
    return (node.textContent ?? "").length;
  }
  if (node.nodeType !== ELEMENT_NODE) return 0;
  const declared = node.getAttribute?.(DEPTH_LENGTH_ATTRIBUTE);
  if (declared != null && /^\d{1,9}$/.test(declared)) return Number(declared);
  let length = 0;
  for (const child of Array.from(node.childNodes)) length += countLength(child);
  return length;
}
