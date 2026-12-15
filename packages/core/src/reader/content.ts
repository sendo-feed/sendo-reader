/**
 * 記事の本文（sendo の docs/decisions/content.md の 6。差分同期には載らず、記事ごとに取る）。ReaderCore の窓口から
 * 呼ぶ。手元の本文と訳した本文を読み、sendo から取って手元に置き、未読の記事の本文を先に取っておき（先読み）、
 * 手元に置く量の上限を守る（docs/decisions/local-first.md の「記事の本文」、docs/decisions/translation.md の 8〜10）。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。取っている途中の
 * 本文と先読みの状態は、ログアウトとユーザーの切り替えで消す（onSessionEnd）。
 */
import { ApiError } from "../api/client";
import { hasVisibleContent, parseContent } from "../content/parse";
import {
  CONTENT_STORAGE_LIMITS,
  type ContentStorage,
  parseContentStorageLimit,
} from "../content/storage";
import {
  type ContentSource,
  clearPageMissing,
  evictContents,
  getStoredContent,
  markContentMissing,
  markPageMissing,
  nextContentToPrefetch,
  type PrefetchList,
  type PrefetchTarget,
  putStoredContent,
  type StoredContent,
  storedContentBytes,
} from "../db/content";
import type { Executor } from "../db/database";
import { type ArticleScope, searchTerms } from "../db/queries";
import { getSetting, setSetting } from "../db/settings";
import {
  getStoredTranslatedContent,
  putStoredTranslatedContent,
  type StoredTranslatedContent,
} from "../db/translated-content";
import type { ArticleContent, LocalArticleContent, Table, TranslatedContent } from "../models";
import { type CoreContext, throwIfSessionEnded } from "./context";

/**
 * 手元に置く本文の量の上限（バイト）を置く設定の鍵。端末ごとの設定なので、sendo に預けず、
 * ログアウトしても消さない（docs/decisions/settings.md の 4）
 */
export const CONTENT_STORAGE_LIMIT_KEY = "content.storageLimit";

/**
 * 最後に開いた記事（いま開いている記事）の ID を置く設定の鍵。閲覧を始めたとき（beginArticleView）に覚え、
 * その記事の本文は上限のために消さない（docs/decisions/local-first.md の「記事の本文」）。
 * sendo には預けず、ログアウトで消える
 */
export const LAST_OPENED_KEY = "content.lastOpened";

/**
 * 1 回の同期のあとに先に取る全文の数（Web の既定）。全文をまだ抜いていない記事は、sendo が
 * そのリクエストの中で元のサイトに取りにいくので、まとめて頼まない。残りは次の同期のあとに取る。
 * 本文の中の画像は、表示するまで取らない
 */
export const DEFAULT_PREFETCH_CONTENTS = 30;

/** 先読みで、sendo がこれだけ続けて失敗したら（5xx など）、その回はやめる */
const MAX_PREFETCH_FAILURES = 3;

/** 先読みで、同じ記事で sendo がこれだけ失敗したら、しばらくその記事を頼まない */
const MAX_PREFETCH_ATTEMPTS = 3;

/**
 * 先読みで何度も失敗した記事を頼まない時間（ミリ秒）。記事だけの失敗なら、この間隔で 3 回ずつ
 * 頼み直すだけで済み、sendo 全体の一時的な失敗なら、この時間がたてば元に戻る
 */
const PREFETCH_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;

/** 一覧を開いた時刻を覚えておくタブの数（開いているタブの数より十分に多く） */
const MAX_OPEN_TABS = 32;

/** タブの識別子の長さの上限 */
const MAX_TAB_ID_LENGTH = 200;

/**
 * 先読みで、その記事を飛ばして続けてよい失敗か。届かない（network）、ログインの問題（unauthorized）、
 * 版が合わない断り（api_version。docs/decisions/local-first.md の 7）と、名乗ったユーザーと違う断り（user_mismatch。
 * 同じ 6）は、ほかの記事でも同じなのでやめる。
 * DB などの ApiError でない失敗もやめる
 */
function isSkippablePrefetchError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.kind !== "network" &&
    error.kind !== "unauthorized" &&
    error.kind !== "api_version" &&
    error.kind !== "user_mismatch"
  );
}

export class ArticleContents {
  readonly #ctx: CoreContext;
  /**
   * 同期のあとに先に取る全文の数（ReaderCoreOptions の prefetchContents）。0 なら、同期のあとには取らない
   * （開いたときに取る）
   */
  readonly #prefetchContents: number;
  /** 取りにいっている本文（出どころと記事の ID ごと）。同じ本文を同時に 2 回取らない */
  readonly #contentFetches = new Map<string, Promise<StoredContent | null>>();
  /**
   * 取っている訳した本文（記事ごと。同じ記事を続けて頼まれても、1 回だけ取る）。ReaderCore から分ける前と同じく、
   * ログインが終わっても消さない（前のログインの取得は、手元に書かずに失敗で終わる）
   */
  readonly #translationFetches = new Map<string, Promise<StoredTranslatedContent | null>>();
  #prefetching: Promise<number> | null = null;
  /** 先読みが走っている間に、また頼まれた（終わったあとに、もう一度だけ回す） */
  #prefetchAgain = false;
  /**
   * 先読みで sendo が失敗した（5xx など）記事と、その回数。MAX_PREFETCH_ATTEMPTS 回失敗したら、
   * PREFETCH_RETRY_AFTER_MS のあいだ先読みで頼まない（開いたときは取りにいく）。sendo 全体の
   * 一時的な失敗でも、時間がたてば頼み直す。メモリーにだけ持つ
   */
  readonly #prefetchFailures = new Map<string, { count: number; until: number }>();
  /**
   * 画面がいま開いている一覧（先に取る順を決める）。メモリーにだけ持ち、ログアウトとユーザーの
   * 切り替えで消す
   */
  #openList: PrefetchList | null = null;
  /**
   * タブごとに、最後に開いた一覧（開いた回の番号と範囲）と、それを開いた時刻。タブが前に出て
   * 知らせ直したときに、開いた時刻を変えないために覚える。最近知らせたタブから残し、古いタブから
   * 捨てる
   */
  readonly #openedAt = new Map<string, { seq: number; key: string; since: number }>();

  constructor(ctx: CoreContext, prefetchContents: number) {
    this.#ctx = ctx;
    this.#prefetchContents = prefetchContents;
    ctx.onSessionEnd(() => {
      this.#contentFetches.clear();
      this.#prefetching = null;
      this.#prefetchAgain = false;
      this.#prefetchFailures.clear();
      this.#openList = null;
      this.#openedAt.clear();
    });
  }

  /** 同期（running）を終えたら、裏で、未読の記事の全文を取っておく（同期の結果は待たせない） */
  prefetchAfterSync(running: Promise<unknown>): void {
    if (this.#prefetchContents <= 0) return;
    running.then(
      () => void this.prefetchArticleContents(this.#prefetchContents).catch(() => undefined),
      () => undefined,
    );
  }

  /**
   * 手元の本文を読む（ネットワークを待たない）。手元になければ、sendo にあるか（missing）、
   * 本文のない記事か（none）を返す。本文は、通すタグと属性だけの木にして返す（HTML の文字列は、
   * 画面に渡さない）
   * source=page は hasContent によらず、手元に全文がなければ missing
   */
  async getArticleContent(
    articleId: string,
    source: ContentSource = "feed",
  ): Promise<LocalArticleContent> {
    const found = await getStoredContent(this.#ctx.db, articleId, source);
    if (found === null || !found.hasContent) return { status: "none" };
    if (found.stored === null) return { status: "missing" };
    const content = toArticleContent(found.stored);
    return content === null ? { status: "none" } : { status: "ready", content };
  }

  /**
   * 本文を返す。手元にあれば、ネットワークを待たない。なければ sendo から取り、手元に置く
   * （本文は、記事を取り込んだあとは変わらないので、取り直さない）。本文のない記事と、sendo に
   * 本文がなかった記事は null。届かなければ ApiError（network など）を投げる。
   *
   * 画面は、これを待っている間、要約を出しておく。
   * source=page の 404 は、フィード本文の hasContent を変えない（あとで再試行できる）
   */
  async fetchArticleContent(
    articleId: string,
    source: ContentSource = "feed",
  ): Promise<ArticleContent | null> {
    this.#ctx.requireSignedIn();
    // 待つ前に、今のログインの合図を取る（待っている間のログアウトで中断されるように）
    const session = this.#ctx.session;
    const found = await getStoredContent(this.#ctx.db, articleId, source);
    if (found === null || !found.hasContent) return null;
    let stored: StoredContent | null;
    try {
      stored = found.stored ?? (await this.#fetchContent(articleId, session, false, source));
    } catch (error) {
      // 版が合わないと断られたら、同期と同じく止める（docs/decisions/local-first.md の 7）
      this.#ctx.noteApiVersionRefusal(error);
      throw error;
    }
    return stored === null ? null : toArticleContent(stored);
  }

  /**
   * 手元の訳した本文を読む（ネットワークを待たない。docs/decisions/translation.md の 8）。
   * translatedAt は、画面が出している訳文の訳した時刻で、その時刻の本文だけを使う（ready か none。
   * なければ missing）。本文は、通すタグと属性だけの木にして返す
   */
  async getTranslatedContent(articleId: string, translatedAt: number): Promise<TranslatedContent> {
    const found = await getStoredTranslatedContent(this.#ctx.db, articleId);
    const stored = found?.stored;
    if (stored == null || stored.translatedAt !== translatedAt) return { status: "missing" };
    return toTranslatedContent(stored);
  }

  /**
   * 訳した本文を返す（docs/decisions/translation.md の 8、9）。手元に translatedAt の本文か、本文を
   * 訳さなかった印があれば、ネットワークを待たない。なければ sendo から取り、手元に置いてある
   * ものより新しければ置く。sendo の訳文が translatedAt のものでなければ（訳し直した、なくなった）、
   * stale（新しい本文は置いておき、同期で時刻が届いたら使う）。届かなければ ApiError を投げる
   */
  async fetchTranslatedContent(
    articleId: string,
    translatedAt: number,
  ): Promise<TranslatedContent> {
    this.#ctx.requireSignedIn();
    // 待つ前に、今のログインの合図を取る（待っている間のログアウトで中断されるように）
    const session = this.#ctx.session;
    const found = await getStoredTranslatedContent(this.#ctx.db, articleId);
    if (found === null) return { status: "stale" };
    if (found.stored?.translatedAt === translatedAt) return toTranslatedContent(found.stored);
    let fetched: StoredTranslatedContent | null;
    try {
      fetched = await this.#fetchTranslatedContent(articleId, session);
      // 前の時刻を頼んだ取得に合流して、頼んだ時刻より古い訳文が返った（取っている間に、同期で
      // 新しい時刻が届いた）。その取得は終わったので、一度だけ取り直す
      if (fetched !== null && fetched.translatedAt < translatedAt) {
        fetched = await this.#fetchTranslatedContent(articleId, session);
      }
    } catch (error) {
      // 版が合わないと断られたら、同期と同じく止める（docs/decisions/local-first.md の 7）
      this.#ctx.noteApiVersionRefusal(error);
      throw error;
    }
    if (fetched === null || fetched.translatedAt !== translatedAt) return { status: "stale" };
    return toTranslatedContent(fetched);
  }

  /**
   * 画面がいま開いている一覧を知らせる（docs/decisions/local-first.md の「記事の本文」）。先読みは、
   * この一覧の、読んでいる位置のすぐ下から先に取る。一覧を出さない画面、言葉が空の Search、
   * Recently Read では null を渡す（すべての未読から新しい順に取る）。最後に知らせたものに従い、
   * 走っている先読みも、次の 1 件から従う。
   *
   * opened は、知らせたタブ（tab）と、そのタブで一覧を開いた回の番号（seq。一覧を開くたびに替える）。
   * 同じタブが同じ回のまま知らせ直したとき（タブが前に出た）は、開いた時刻を、その回に最初に
   * 知らせた時刻のままにする
   */
  setOpenList(scope: ArticleScope | null, opened: OpenedList): void {
    if (
      typeof opened !== "object" ||
      opened === null ||
      typeof opened.tab !== "string" ||
      opened.tab.length > MAX_TAB_ID_LENGTH ||
      !Number.isSafeInteger(opened.seq)
    ) {
      throw new TypeError("一覧を開いたタブと回の番号の形が違う");
    }
    const normalized = normalizeOpenList(scope);
    if (normalized === null) {
      this.#openList = null;
      return;
    }
    const key = JSON.stringify(normalized);
    const last = this.#openedAt.get(opened.tab);
    const since =
      last !== undefined && last.seq === opened.seq && last.key === key
        ? last.since
        : this.#ctx.now();
    // 最近知らせたタブを後ろに並べ直し、多すぎたら一番前（長く知らせていないタブ）から捨てる
    this.#openedAt.delete(opened.tab);
    this.#openedAt.set(opened.tab, { seq: opened.seq, key, since });
    if (this.#openedAt.size > MAX_OPEN_TABS) {
      const oldest = this.#openedAt.keys().next().value;
      if (oldest !== undefined) this.#openedAt.delete(oldest);
    }
    this.#openList = { scope: normalized, since };
  }

  /**
   * 未読で手元に全文がない記事の全文を、1 件ずつ選び直しながら limit 件まで取っておく
   * （docs/decisions/local-first.md の「記事の本文」）。訳文のある記事は、全文ではなく訳した本文を
   * 取る（手元に今の訳した時刻の訳した本文がなければ、全文があっても選ぶ。sendo が本文を訳さなかった
   * 記事は全文を取る。docs/decisions/translation.md の 10）。開いている一覧（setOpenList）があれば、その
   * 一覧の、読んでいる位置のすぐ下から先に取る。全文が取れなかった記事は印を置いて先読みでは
   * 取り直さず、フィード本文があれば代わりに取っておく。リンクのない記事は全文を頼まない。手元の
   * 本文が上限に届いたら、既読の分を消して空け、空かなければやめる。上限が Off なら取らない。
   *
   * 新しく置けた本文の数を返す。届かない（network）かログインの問題（unauthorized）ならそこで
   * やめて投げる（次の同期のあとに続きを取る）。そのほかの失敗（sendo の 5xx など）はその記事を
   * 飛ばして続け、続けて何件も失敗したらやめる（飛ばした記事は、次の同期のあとにまた頼む。同じ
   * 記事が何度も失敗したら、しばらく頼まない）。
   * 1 回に頼むのは limit 件まで（試した記事の数で数え、途中の同期で届いた記事もその中に入る）。
   * 走っている最中に頼まれたら、その結果を返す。選び直しで、途中で届いた記事は同じ回に入るが、
   * 回が終わる間際に頼まれたときは、件数が残っていれば同じ回の続きとしてもう一度回す
   */
  prefetchArticleContents(limit: number = DEFAULT_PREFETCH_CONTENTS): Promise<number> {
    if (this.#prefetching !== null) {
      this.#prefetchAgain = true;
      return this.#prefetching;
    }
    return this.#startPrefetch(limit, []);
  }

  /**
   * 先読みの回を始める。tried は、この回で試した記事（回し直しにも引き継ぎ、選び直さない。頼んだ
   * 数もここで数えるので、回し直しても limit 件を超えない）
   */
  #startPrefetch(limit: number, tried: string[]): Promise<number> {
    const session = this.#ctx.session;
    let failed = false;
    const running = (async () => {
      let fetched = 0;
      do {
        this.#prefetchAgain = false;
        fetched += await this.#prefetchOnce(limit, session, tried);
      } while (this.#prefetchAgain && !session.aborted && tried.length < limit);
      return fetched;
    })()
      .catch((error: unknown) => {
        failed = true;
        // 版が合わないと断られたら、同期と同じく止める（docs/decisions/local-first.md の 7）
        this.#ctx.noteApiVersionRefusal(error);
        throw error;
      })
      .finally(() => {
        if (this.#prefetching !== running) return;
        this.#prefetching = null;
        // ループが最後に見たあとに頼まれていたら、同じ回の続きとして回し直す（件数と試した記事を
        // 引き継ぐ。失敗して抜けたときと、件数を使い切ったときは、次の同期に任せる）
        const again = this.#prefetchAgain && !failed && !session.aborted && tried.length < limit;
        this.#prefetchAgain = false;
        if (again) void this.#startPrefetch(limit, tried).catch(() => undefined);
      });
    this.#prefetching = running;
    return running;
  }

  /**
   * 先読みを 1 回回す。1 件取るたびに、手元から次の 1 件を選び直す（docs/decisions/local-first.md の
   * 「記事の本文」）。既読になった記事は選ばれず、途中の同期で届いた記事も同じ回に入る。頼むのは
   * limit 件まで（頼んだ数で数える）。この回で試した記事は、この回では選び直さない。新しく置けた
   * 本文の数を返す
   */
  async #prefetchOnce(limit: number, session: AbortSignal, tried: string[]): Promise<number> {
    if (this.#ctx.user === null) return 0;
    if ((await this.#contentStorageLimit()) === 0) return 0;
    const giveUp = this.#prefetchGiveUp();
    let confirmed = false;
    let fetched = 0;
    let failures = 0;
    while (tried.length < limit) {
      if (session.aborted) break;
      const target = await nextContentToPrefetch(
        this.#ctx.db,
        [...giveUp, ...tried],
        this.#openList,
      );
      if (target === null) break;
      if (!confirmed) {
        // 取る前に、一度だけユーザーを確かめる（記事ごとには確かめない）
        await this.#ctx.confirmSameUser(session);
        confirmed = true;
      }
      if (!(await this.#makeContentRoom())) break;
      tried.push(target.id);
      try {
        if (await this.#prefetchContent(target, session)) fetched += 1;
        failures = 0;
        this.#prefetchFailures.delete(target.id);
      } catch (error) {
        if (!isSkippablePrefetchError(error)) throw error;
        // ログインが替わっていたら、前のログインの記事を数えない
        if (session.aborted) break;
        // sendo がこの記事で失敗した。飛ばして続け、続けて何件も失敗したらやめる。同じ記事が
        // 何度も失敗したら、しばらく頼まない（その記事が古い記事の先読みを止めないように）
        const count = (this.#prefetchFailures.get(target.id)?.count ?? 0) + 1;
        this.#prefetchFailures.set(target.id, {
          count,
          until: count >= MAX_PREFETCH_ATTEMPTS ? this.#ctx.now() + PREFETCH_RETRY_AFTER_MS : 0,
        });
        failures += 1;
        if (failures >= MAX_PREFETCH_FAILURES) break;
      }
    }
    return fetched;
  }

  /** 何度も失敗して、しばらく先読みで頼まない記事（頼まない期間が過ぎた記録は、ここで消す） */
  #prefetchGiveUp(): string[] {
    const now = this.#ctx.now();
    const giveUp: string[] = [];
    for (const [id, failure] of this.#prefetchFailures) {
      if (failure.until !== 0 && failure.until <= now) this.#prefetchFailures.delete(id);
      else if (failure.until !== 0) giveUp.push(id);
    }
    return giveUp;
  }

  /**
   * 1 件の本文を取っておく。訳文のある記事は訳した本文を取る（docs/decisions/translation.md の
   * 10）。sendo が本文を訳さなかったら、原文の本文を取る。sendo の訳文の時刻が選んだときと違えば
   * （取る間に訳し直した）、この回では取らない。原文の本文は、全文を頼める記事は全文を取り、取れ
   * なければ、フィード本文があれば代わりに取る。新しく本文を置けたら true（選んでから順番が来るまで
   * に、開いて取っていた記事は取り直さず false）
   */
  async #prefetchContent(target: PrefetchTarget, session: AbortSignal): Promise<boolean> {
    const articleId = target.id;
    if (target.translatedAt !== null) {
      const found = await getStoredTranslatedContent(this.#ctx.db, articleId);
      if (found?.stored?.translatedAt === target.translatedAt) return false;
      const fetched = await this.#fetchTranslatedContent(articleId, session, true);
      if (fetched === null || fetched.translatedAt !== target.translatedAt) return false;
      if (fetched.html !== null) return true;
    }
    if (!target.feedOnly) {
      // 選んでから順番が来るまでに、開いて取っていたら、取り直さない
      const page = await getStoredContent(this.#ctx.db, articleId, "page");
      if (page?.stored != null) return false;
      if ((await this.#fetchContent(articleId, session, true, "page")) !== null) return true;
    }
    const feed = await getStoredContent(this.#ctx.db, articleId, "feed");
    if (feed === null || !feed.hasContent || feed.stored !== null) return false;
    return (await this.#fetchContent(articleId, session, true, "feed")) !== null;
  }

  /**
   * 手元の本文が上限に届いていたら、既読の分を消して空ける。上限より少なくなれば true（Off なら
   * false）。最後に開いた記事（いま開いている記事）の本文は消さない
   */
  async #makeContentRoom(): Promise<boolean> {
    return this.#ctx.db.transaction(async (tx) => {
      const limit = await this.#contentStorageLimit(tx);
      // 上限ちょうどでも空きはないので、上限より少なくなるまで消す
      return limit > 0 && (await evictContents(tx, limit - 1, await protectedArticles(tx))) < limit;
    });
  }

  async #contentStorageLimit(db: Executor = this.#ctx.db): Promise<number> {
    return parseContentStorageLimit(await getSetting(db, CONTENT_STORAGE_LIMIT_KEY));
  }

  /** 手元に置いた本文の量と、その上限（端末ごとの設定。sendo には預けない） */
  async getContentStorage(): Promise<ContentStorage> {
    const [limit, used] = await Promise.all([
      this.#contentStorageLimit(),
      storedContentBytes(this.#ctx.db),
    ]);
    return { limit, used };
  }

  /**
   * 手元に置く本文の量の上限を変える（CONTENT_STORAGE_LIMITS のどれか。0 は Off）。超えていれば、
   * 既読の分を消す。先に取れるようになったら、続きを取りにいく（待たない）
   */
  async setContentStorageLimit(limit: number): Promise<ContentStorage> {
    if (!CONTENT_STORAGE_LIMITS.includes(limit)) {
      throw new RangeError("本文を置く量の上限は、決めた値のどれか");
    }
    const used = await this.#ctx.db.transaction(async (tx) => {
      await setSetting(tx, CONTENT_STORAGE_LIMIT_KEY, String(limit));
      return limit > 0
        ? evictContents(tx, limit, await protectedArticles(tx))
        : storedContentBytes(tx);
    });
    if (limit > 0 && this.#prefetchContents > 0 && this.#ctx.user !== null) {
      void this.prefetchArticleContents(this.#prefetchContents).catch(() => undefined);
    }
    return { limit, used };
  }

  /**
   * sendo から本文を取り、手元に置く。フィード本文がなければ、記事を本文なしにして null。
   * ページの全文がなければ、フィード本文は変えずに、全文が取れなかった印を置いて null（先読みでは
   * 取り直さない。開いたときは取りにいく）。全文が取れたら、その印を消す。
   * 取る前に、セッションのユーザーを確かめる（confirmed なら、呼ぶ側が確かめてある）。別の
   * ユーザーのセッションで聞くと、その人の受信箱にない記事は 404 になり、本文なしと取り違える
   */
  #fetchContent(
    articleId: string,
    session: AbortSignal,
    confirmed = false,
    source: ContentSource = "feed",
  ): Promise<StoredContent | null> {
    if (session.aborted) {
      return Promise.reject(new ApiError("unauthorized", "ログインし直したので取らなかった"));
    }
    const key = `${source}:${articleId}`;
    const existing = this.#contentFetches.get(key);
    if (existing !== undefined) return existing;
    const running = (async () => {
      if (!confirmed) await this.#ctx.confirmSameUser(session);
      const content = await this.#ctx.api.articleContent(articleId, session, source);
      const changed = await this.#ctx.db.transaction(async (tx) => {
        // 取っている間にログアウトしたり、ユーザーが替わったりしたら、置かない
        throwIfSessionEnded(session);
        if (content === null) {
          if (source === "feed") return markContentMissing(tx, articleId);
          // 全文が取れなかった。先読みでは取り直さない（開いたときは取りにいく）
          await markPageMissing(tx, articleId, this.#ctx.now());
          return false;
        }
        await putStoredContent(tx, articleId, content, this.#ctx.now(), source);
        // 全文が取れたら、前に取れなかった印を消す
        if (source === "page") await clearPageMissing(tx, articleId);
        // 上限を超えたら、既読の分を消す。いま置いた本文と、最後に開いた記事（いま開いている
        // 記事）の本文は消さない（開いて取った本文は、超えていても置く）
        const limit = await this.#contentStorageLimit(tx);
        if (limit > 0) await evictContents(tx, limit, await protectedArticles(tx, articleId));
        return false;
      });
      // 本文なしに変えたら、記事を読み直してもらう
      if (changed) this.#ctx.emit(new Set<Table>(["articles"]));
      return content;
    })().finally(() => {
      if (this.#contentFetches.get(key) === running) this.#contentFetches.delete(key);
    });
    this.#contentFetches.set(key, running);
    return running;
  }

  /**
   * sendo から訳した本文を取り、手元に置いてあるものより新しければ置く。sendo に訳文がなければ
   * null。取る前に、セッションのユーザーを確かめる（confirmed なら、呼ぶ側が確かめてある。
   * #fetchContent と同じ）
   */
  #fetchTranslatedContent(
    articleId: string,
    session: AbortSignal,
    confirmed = false,
  ): Promise<StoredTranslatedContent | null> {
    if (session.aborted) {
      return Promise.reject(new ApiError("unauthorized", "ログインし直したので取らなかった"));
    }
    const existing = this.#translationFetches.get(articleId);
    if (existing !== undefined) return existing;
    const running = (async () => {
      if (!confirmed) await this.#ctx.confirmSameUser(session);
      const received = await this.#ctx.api.articleTranslation(articleId, session);
      if (received === null) return null;
      // 木にして出すもの（文字か画像）が残らない本文は、本文を訳さなかった印として置く（原文の
      // 本文を出し、先読みでは全文を取る。docs/decisions/translation.md の 8、10）
      const fetched: StoredTranslatedContent =
        received.html !== null && !hasVisibleContent(parseContent(received.html))
          ? { html: null, source: null, translatedAt: received.translatedAt }
          : received;
      await this.#ctx.db.transaction(async (tx) => {
        // 取っている間にログアウトしたり、ユーザーが替わったりしたら、置かない
        throwIfSessionEnded(session);
        if (!(await putStoredTranslatedContent(tx, articleId, fetched, this.#ctx.now()))) return;
        // 上限を超えたら、既読の分を消す。いま置いた本文と、最後に開いた記事の本文は消さない
        const limit = await this.#contentStorageLimit(tx);
        if (limit > 0) await evictContents(tx, limit, await protectedArticles(tx, articleId));
      });
      return fetched;
    })().finally(() => {
      if (this.#translationFetches.get(articleId) === running) {
        this.#translationFetches.delete(articleId);
      }
    });
    this.#translationFetches.set(articleId, running);
    return running;
  }
}

/** 一覧を開いたタブと、そのタブで一覧を開いた回の番号（setOpenList） */
export interface OpenedList {
  tab: string;
  seq: number;
}

/**
 * 画面が知らせた一覧を、決まった形にする（キーの順をそろえ、ないものは入れない）。言葉が空の
 * 検索は、一覧を開いていないのと同じ（null）。形が違えば TypeError
 */
function normalizeOpenList(scope: ArticleScope | null): ArticleScope | null {
  if (scope === null) return null;
  if (typeof scope !== "object") throw new TypeError("開いている一覧は、オブジェクトか null");
  const optionalString = (value: unknown) => value === undefined || typeof value === "string";
  if (
    !optionalString(scope.feedId) ||
    !optionalString(scope.folderId) ||
    !optionalString(scope.search) ||
    !(scope.starred === undefined || typeof scope.starred === "boolean") ||
    !(
      scope.workspaceIds === undefined ||
      (Array.isArray(scope.workspaceIds) &&
        scope.workspaceIds.every((id) => typeof id === "string"))
    )
  ) {
    throw new TypeError("開いている一覧の形が違う");
  }
  if (scope.search !== undefined && searchTerms(scope.search).length === 0) return null;
  // タグの一覧は、先読みの順の一覧に入れない（docs/decisions/local-first.md の「記事の本文」）
  if (scope.tagId !== undefined) return null;
  const normalized: ArticleScope = {};
  if (scope.workspaceIds !== undefined) normalized.workspaceIds = [...new Set(scope.workspaceIds)];
  if (scope.feedId !== undefined) normalized.feedId = scope.feedId;
  if (scope.folderId !== undefined) normalized.folderId = scope.folderId;
  if (scope.starred === true) normalized.starred = true;
  if (scope.search !== undefined) normalized.search = searchTerms(scope.search).join(" ");
  return normalized;
}

/**
 * 手元に置いた本文（信頼できない HTML）を、画面に渡す木にする。出すもの（文字か画像）が
 * 残らなければ null（要約を出す）。PDF の記事の全文は、残らなくても pdf の印を付けて返す
 */
function toArticleContent(stored: StoredContent): ArticleContent | null {
  const nodes = parseContent(stored.html);
  const visible = hasVisibleContent(nodes);
  // PDF の記事は、抜いた文字が空でも全文として返す（画面は PDF を出す。docs/decisions/pdf.md の 1）
  if (stored.hasPdf === true) {
    return { nodes: visible ? nodes : [], source: stored.source, pdf: true };
  }
  return visible ? { nodes, source: stored.source } : null;
}

/**
 * 手元に置いた訳した本文を、画面に渡す形にする。本文を訳さなかった印か、出すもの（文字か画像）が
 * 残らなければ none（原文の本文を出す）
 */
function toTranslatedContent(stored: StoredTranslatedContent): TranslatedContent {
  if (stored.html === null) return { status: "none" };
  const nodes = parseContent(stored.html);
  return hasVisibleContent(nodes)
    ? { status: "ready", content: { nodes, source: stored.source ?? "feed" } }
    : { status: "none" };
}

/**
 * 上限のために本文を消さない記事（未読とスターのほかに）。最後に開いた記事（いま開いている記事）
 * と、keep（いま本文を置いた記事。開封の記録より先に本文が届くことがある）
 */
async function protectedArticles(tx: Executor, keep?: string): Promise<string[]> {
  const opened = await getSetting(tx, LAST_OPENED_KEY);
  return [opened, keep].filter((id): id is string => typeof id === "string");
}
