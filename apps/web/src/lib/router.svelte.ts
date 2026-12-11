import { parseXPostSizes, type XPostSize } from "./embeds/x-post-size";
import { CAPTURE_PATH } from "./manage/bookmarklet";
import { articlePath, SYSTEM_PATH, takeNotificationMark } from "./notifications/notification";
import { noteNotificationOpen } from "./notifications/notification-open";

/**
 * 小さな自前のルーター（History API。docs/decisions/ui.md）。
 *
 * - /                All（すべてのフィードの記事。未読だけにするかは、一覧の絞り込みで選ぶ）
 * - /recently-read   最近既読にした記事
 * - /starred         保存済み
 * - /search?q=<言葉> 検索（手元の記事を探す）
 * - /feeds/:id       フィード
 * - /folders/:id     フォルダ
 * - /tags/:id        タグで絞った一覧（docs/decisions/tags.md の 6）
 * - /manage          購読の管理（追加、フォルダ、OPML の取り込み）
 * - /manage/tags     Manage semantic tags（タグの候補。docs/decisions/tags.md の 8）
 * - /dashboard?period=<期間>&tab=issues Dashboard（読書のふり返りと、対処の要る問題。docs/decisions/dashboard.md。
 *                    Today は期間を、Reading はタブを付けない）
 * - /system          System（sendo の管理者だけ。docs/decisions/system.md）
 * - /add             ブックマークレットから渡されたページを追加
 * - /settings        設定（アクセストークンと OAuth の許可。docs/decisions/account.md）
 * 開いている記事は ?article=<id> に持つ（Dashboard の記事は、一覧を持たない記事の画面）。
 *
 * 画面の状態のうち、共有しても意味のあるもの（どの画面か、探す言葉、開いている記事）は URL に、
 * その画面のどこを見ていたか（一覧と記事の位置）は履歴の項目（history.state）に持つ。どちらも、
 * 読み込み直しても、戻る・進むでも残るので、同じ画面の同じ位置に戻れる。
 * 一覧の表示の設定（未読だけ、並び順）は、一覧ごとの設定として手元の DB に持つ（prefs.svelte.ts）。
 * docs/decisions/ui.md の 1
 *
 * 通知から記事を開くとき（openNotified）は、記事を出していれば、その履歴の項目を置き換える。通知の URL で
 * 読み込んだ文書は、1 つ前の履歴の項目を覚え（Navigation API の鍵を sessionStorage に置く）、「戻る」で
 * そこに来たときに記事を出していれば、閉じて一覧にする（docs/decisions/push-receive.md の 3）
 */
export type View =
  | { kind: "all" }
  | { kind: "recentlyRead" }
  | { kind: "starred" }
  | { kind: "search" }
  | { kind: "feed"; id: string }
  | { kind: "folder"; id: string }
  | { kind: "tag"; id: string }
  | { kind: "manage" }
  | { kind: "manageTags" }
  | { kind: "dashboard" }
  | { kind: "system" }
  | { kind: "add" }
  | { kind: "settings" };

/** 一覧のどこを見ていたか。見出しのすぐ下に出ていた行の記事と、その行の上の端のずれ（px） */
export interface ListAnchor {
  id: string;
  publishedAt: number;
  readAt?: number | null;
  offset: number;
}

/** 履歴の項目に持つ、その画面のどこを見ていたか */
export interface Position {
  /** 一覧の位置。key は一覧の条件（条件が替わったら、前の位置には戻さない） */
  list?: { key: string; anchor: ListAnchor } | undefined;
  /** 記事の位置 */
  article?: ArticlePosition | undefined;
}

/**
 * 記事のどこを見ていたか。top は位置（px）。xPosts は、出した X の投稿の大きさ（ないときは書かない。
 * docs/decisions/embeds.md の 5）
 */
export interface ArticlePosition {
  id: string;
  top: number;
  xPosts?: XPostSize[];
  /** 訳文ではなく原文を出していた（docs/decisions/translation.md の 3。訳文のときは書かない） */
  original?: true;
  /**
   * PDF を出していた位置。何ページ目（0 から）と、そのページの中の割合（0〜1）。PDF を出していないとき、
   * 見ていたのが最初のページより上のときは書かない（docs/decisions/pdf.md の 8）
   */
  pdf?: { page: number; offset: number };
}

class Router {
  url = $state(new URL(location.href));

  /**
   * いまの履歴の項目に入ったときに、その項目に残っていた位置（読み込み直した、戻る・進むで来た）。
   * 戻したら消す（そのあとに一覧を読み直しても、また戻さない）
   */
  #entered: Position;

  /** いまの履歴の項目の鍵（項目ごとに付ける） */
  #key: string;

  /**
   * 項目ごとの位置の写し。戻る・進むでは、移ったあとにしか知らせが来ず、移る前の項目には書けない
   * ので、移る前の位置はここに残す（その項目に戻ったときは、history.state よりこちらを使う）
   */
  readonly #memory = new Map<string, Position>();

  /** 履歴の項目を移る直前に呼び、見ている位置を返してもらう（戻る・進むでは、まだ前の画面のまま） */
  beforeLeave: (() => Position | null) | null = null;

  constructor() {
    // 通知から開いた URL の印は、読んだら外す（読み込み直しや戻る・進むで、知らせを繰り返さない。
    // docs/decisions/push-receive.md の 3・5）。履歴の項目は置き換える
    const marked = takeNotificationMark(this.url);
    if (marked !== null) {
      history.replaceState(history.state, "", marked.url);
      this.url = marked.url;
      if (marked.articleId !== null) {
        noteNotificationOpen(marked.articleId);
        noteCoveredArticle();
      }
    }
    this.#key = keyOf(history.state) ?? this.#stamp();
    this.#entered = positionOf(history.state);
    window.addEventListener("popstate", () => {
      const left = this.beforeLeave?.() ?? null;
      if (left !== null) this.#memory.set(this.#key, { ...this.#memory.get(this.#key), ...left });
      this.#key = keyOf(history.state) ?? this.#stamp();
      this.#entered = { ...positionOf(history.state), ...this.#memory.get(this.#key) };
      this.url = new URL(location.href);
      // 同じ文書の中を移ったら、覚えを終える（あとでその項目を読み込み直しても、記事を閉じない）
      forgetCoveredArticle();
    });
    // 通知の URL で読み込んだ文書の下になった記事の項目に、「戻る」で来た。記事を閉じて一覧にする。
    // 読み込み直して来たときはここで、bfcache から戻ったときは pageshow で確かめる。覚えはここでは
    // 消さない（Safari は bfcache から戻るとすぐ読み込み直すので、そのあとの起動でも確かめる）
    const closeCovered = () => {
      if (this.articleId !== null && isCoveredArticle()) this.openArticle(null);
    };
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) closeCovered();
    });
    closeCovered();
  }

  /** 鍵のない項目（前の版が足した項目）に、鍵を付ける */
  #stamp(): string {
    const key = crypto.randomUUID();
    const state: unknown = history.state;
    history.replaceState({ ...(isRecord(state) ? state : {}), key }, "");
    return key;
  }

  /** いまの履歴の項目に、見ている位置を書く（URL は変えない） */
  remember(position: Position): void {
    const state: unknown = history.state;
    history.replaceState({ ...(isRecord(state) ? state : {}), ...position }, "");
    this.#memory.set(this.#key, { ...this.#memory.get(this.#key), ...position });
  }

  /** 別の項目を足す前に、いまの項目に見ている位置を書く */
  #leave(): void {
    const position = this.beforeLeave?.() ?? null;
    if (position !== null) this.remember(position);
  }

  /** 新しい項目を足す */
  #push(state: Record<string, unknown>, url: URL): void {
    this.#key = crypto.randomUUID();
    history.pushState({ ...state, key: this.#key }, "", url);
    this.#entered = {};
    this.url = url;
  }

  /**
   * いまの項目を、別の画面の新しい項目として置き換える。鍵を替えるので、前の画面の位置
   * （history.state と #memory の写し）は引き継がない
   */
  #replaceWith(url: URL, state: Record<string, unknown> = {}): void {
    this.#memory.delete(this.#key);
    this.#key = crypto.randomUUID();
    history.replaceState({ ...state, key: this.#key }, "", url);
    this.#entered = {};
    this.url = url;
  }

  /** この項目に入ったときの一覧の位置（一覧の条件が同じときだけ）。一度だけ返す */
  takeList(key: string): ListAnchor | null {
    const list = this.#entered.list;
    this.#entered.list = undefined;
    return list?.key === key ? list.anchor : null;
  }

  /** この項目に入ったときの記事の位置（同じ記事のときだけ）。一度だけ返す */
  takeArticle(id: string): ArticlePosition | null {
    const article = this.#entered.article;
    this.#entered.article = undefined;
    return article?.id === id ? article : null;
  }

  get view(): View {
    const path = this.url.pathname;
    if (path === "/recently-read") return { kind: "recentlyRead" };
    if (path === "/starred") return { kind: "starred" };
    if (path === "/search") return { kind: "search" };
    if (path === "/manage") return { kind: "manage" };
    if (path === "/manage/tags") return { kind: "manageTags" };
    if (path === "/dashboard") return { kind: "dashboard" };
    if (path === "/system") return { kind: "system" };
    if (path === CAPTURE_PATH) return { kind: "add" };
    // sendo は OAuth の state が無効だと、returnTo を使わず / に戻す。
    if (
      path === "/settings" ||
      (path === "/" && this.url.searchParams.get("discord") === "invalid_state")
    ) {
      return { kind: "settings" };
    }
    const feed = /^\/feeds\/([^/]+)$/.exec(path);
    if (feed?.[1] !== undefined) return { kind: "feed", id: decodeURIComponent(feed[1]) };
    const folder = /^\/folders\/([^/]+)$/.exec(path);
    if (folder?.[1] !== undefined) return { kind: "folder", id: decodeURIComponent(folder[1]) };
    const tag = /^\/tags\/([^/]+)$/.exec(path);
    if (tag?.[1] !== undefined) return { kind: "tag", id: decodeURIComponent(tag[1]) };
    // 前にあった /all（既読も出す画面）も、ここに来る。未読だけにするかは、一覧の絞り込みで選ぶ
    return { kind: "all" };
  }

  /** 検索の画面で探している言葉 */
  get searchQuery(): string {
    return this.url.searchParams.get("q") ?? "";
  }

  /** 探す言葉を替える。打つたびに履歴を足さないように、置き換える（開いていた記事は閉じる） */
  setSearchQuery(query: string): void {
    const next = new URL("/search", location.href);
    if (query !== "") next.searchParams.set("q", query);
    history.replaceState({ key: this.#key }, "", next);
    this.#entered = {};
    this.url = next;
  }

  /**
   * Dashboard の期間を替える（docs/decisions/dashboard.md の 4）。null は Today で、クエリに付けない。打つたびに
   * 履歴を足さないよう、探す言葉と同じく置き換える。選んでいるタブは残す
   */
  setDashboardPeriod(period: string | null): void {
    this.#replaceDashboard(period, this.url.searchParams.get("tab"));
  }

  /**
   * Dashboard のタブを替える（docs/decisions/dashboard.md の 1）。null は Reading で、クエリに付けない。期間と同じく
   * 今の履歴の項目を置き換え、期間は残す
   */
  setDashboardTab(tab: string | null): void {
    this.#replaceDashboard(this.url.searchParams.get("period"), tab);
  }

  #replaceDashboard(period: string | null, tab: string | null): void {
    const next = new URL("/dashboard", location.href);
    if (period !== null) next.searchParams.set("period", period);
    if (tab !== null) next.searchParams.set("tab", tab);
    history.replaceState({ key: this.#key }, "", next);
    this.#entered = {};
    this.url = next;
  }

  get articleId(): string | null {
    return this.url.searchParams.get("article");
  }

  /** ログインのエラーから戻るときなど、今の履歴だけを書き換える。 */
  replace(href: string): void {
    const next = new URL(href, location.href);
    if (next.origin !== location.origin) return;
    history.replaceState(history.state, "", next);
    this.url = next;
  }

  navigate(href: string): void {
    const next = new URL(href, location.href);
    if (next.origin !== location.origin) return;
    this.#leave();
    this.#push({}, next);
  }

  /**
   * 通知から記事を開いた回数。その記事をもう URL に持っていて、履歴を足さずに覚えだけを置き直したときも
   * 増やし、画面（lib/reader/article-scope.svelte.ts の ArticleScope）に範囲の確かめをやり直させる
   */
  notified = $state(0);

  /**
   * 管理者への知らせから System の画面を開いた回数（docs/decisions/push-receive.md の 7）。画面（Reader.svelte）は
   * これを鍵にして System の画面を作り直し、開き直したときと同じ状態から始める（もう出していても、止めた
   * 読み直しを解き、期間を 24h に戻し、すべての区画を読み直す）
   */
  systemNotified = $state(0);

  /**
   * 管理者への知らせから System の画面を開く。出していなければ、サイドバーの入口から開くときと同じく履歴の
   * 項目を足して移る。もう出していれば移らず、作り直させる
   */
  openSystemNotified(): void {
    this.systemNotified += 1;
    if (this.view.kind !== "system") this.navigate(SYSTEM_PATH);
  }

  /**
   * 通知から記事を開く（通知から開こうとした記事として覚えてから、記事の URL へ移る。
   * docs/decisions/push-receive.md の 3〜5）。
   * その記事をもう URL に持っていれば、履歴を足さない。Service Worker の知らせと消えた通知の見分けが
   * 重なって、同じ記事を 2 回開こうとすることがあり、2 回とも項目を足すと、「戻る」で同じ記事が出るため。
   * 覚えは置き直し、画面に確かめ直させる。記事を出していれば、確かめ直しで覚えを終える（あとで範囲を
   * 狭めても知らせない）。まだ待っている（印のない記事の URL で開いて、記事が届いていない）なら、
   * 範囲の外と分かったときに、通知の記事として知らせる。
   * 別の記事を出しているときも、履歴を足さず、その記事の項目を置き換える（一覧の中で記事から記事へ
   * 移るときと同じ）。足すと「一覧 → 前の記事 → 通知の記事」になり、最初の「戻る」で一覧に戻らない
   * ため。一覧から開いた印と一覧の位置は引き継ぎ（閉じると、元の一覧に履歴を戻る）、前の記事の位置は
   * 引き継がない
   */
  openNotified(id: string): void {
    noteNotificationOpen(id);
    this.notified += 1;
    if (this.articleId === id) return;
    if (this.articleId === null) {
      this.navigate(articlePath(id));
      return;
    }
    const opened = (history.state as { opened?: unknown } | null)?.opened === true;
    // 一覧から開いた項目が持つ一覧の位置も引き継ぐ（読み込み直しても、広い画面の一覧の位置が戻る。
    // 位置は一覧の鍵を持つので、違う一覧には当たらない）。動かした直後で、まだ項目に書いていない
    // 位置もあるので、いま見ている位置を先に聞く。画面が一覧の位置を返さないとき（狭い画面で記事を
    // 出している間）は、項目に書いてある位置を使う
    const live = this.beforeLeave?.() ?? null;
    const list = live !== null && "list" in live ? live.list : positionOf(history.state).list;
    const state = opened ? { opened: true, list } : {};
    this.#replaceWith(new URL(articlePath(id), location.href), state);
  }

  /**
   * 開いている一覧のまま、記事を開く（null なら閉じる）。
   * 一覧から開いたときだけ履歴を足し、記事から記事へ移るときは置き換える（「戻る」で、読んだ記事を
   * 1 つずつ戻らずに一覧に戻る）。閉じるときは、一覧から開いていたなら履歴を戻る。
   * 一覧から開いていない（通知から開いた、記事の URL を開いた）なら、いまの項目を一覧に置き換える。
   * 一覧を足すと、そのあとの「戻る」（iPhone の左端からのスワイプなど）が、閉じた記事に戻るため
   */
  openArticle(id: string | null): void {
    const next = new URL(this.url);
    if (id === null) next.searchParams.delete("article");
    else next.searchParams.set("article", id);
    const opened = (history.state as { opened?: unknown } | null)?.opened === true;
    if (id === null) {
      if (this.articleId === null) return;
      if (opened) history.back();
      else this.#replaceWith(next);
    } else if (this.articleId !== null) {
      history.replaceState(history.state, "", next);
      this.url = next;
    } else {
      // 一覧はそのままなので、一覧の位置は引き継ぐ（記事を開いたまま読み込み直しても、広い画面の
      // 一覧の位置が戻る）
      this.#leave();
      this.#push({ opened: true, list: positionOf(history.state).list }, next);
    }
  }
}

/**
 * 通知の URL で読み込んだ文書の、1 つ前の履歴の項目（Navigation API の鍵）を覚える名前。
 * iPhone のホーム画面のアプリでは、前に出ているときに通知を押すと、OS が通知の navigate の URL を
 * 同じ窓で読み込む（docs/decisions/push-receive.md の 3）。記事を出していたなら、履歴は
 * 「一覧 → 前の記事 → 通知の記事（新しい文書）」になり、前の文書の項目は、新しい文書からは置き換え
 * られない。そこで、1 つ前の項目を覚えておき、「戻る」でその項目に来たときに記事を出していれば、
 * 記事を閉じて一覧にする。Navigation API のないブラウザーでは何もしない（前の記事に戻る）
 */
const COVERED_ENTRY = "sendo-reader:notification-covered-entry";

/** Navigation API のうち、使うところ */
interface NavigationLike {
  readonly currentEntry: { readonly key: string; readonly index: number } | null;
  entries(): { readonly key: string }[];
}

function navigationApi(): NavigationLike | null {
  const api = (globalThis as { navigation?: NavigationLike }).navigation;
  return api !== undefined && typeof api.entries === "function" ? api : null;
}

/**
 * 通知の URL で読み込んだ文書の 1 つ前の項目を覚える（なければ、覚えを消す）。ほかの文書の項目の URL は
 * 読めない（Referrer-Policy が no-referrer の文書の項目は、url が null になる）ので、記事の項目かは、
 * その項目に来たときに確かめる
 */
function noteCoveredArticle(): void {
  try {
    const api = navigationApi();
    const current = api?.currentEntry ?? null;
    if (api === null || current === null) return;
    const previous = api.entries()[current.index - 1];
    if (previous !== undefined) sessionStorage.setItem(COVERED_ENTRY, previous.key);
    else sessionStorage.removeItem(COVERED_ENTRY);
  } catch {
    // 覚えられなければ、「戻る」で前の記事に戻る
  }
}

/** いまの項目が、覚えた項目なら true */
function isCoveredArticle(): boolean {
  try {
    const key = sessionStorage.getItem(COVERED_ENTRY);
    return key !== null && navigationApi()?.currentEntry?.key === key;
  } catch {
    return false;
  }
}

function forgetCoveredArticle(): void {
  try {
    sessionStorage.removeItem(COVERED_ENTRY);
  } catch {
    // 消せなくても、記事を出していない項目では何もしない
  }
}

export const router = new Router();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function keyOf(state: unknown): string | null {
  return isRecord(state) && typeof state.key === "string" ? state.key : null;
}

/** 履歴の項目の状態から、位置を取り出す（前の版が書いた、形の違う状態は捨てる） */
export function positionOf(state: unknown): Position {
  if (!isRecord(state)) return {};
  const position: Position = {};
  const list = state.list;
  if (isRecord(list) && typeof list.key === "string" && isRecord(list.anchor)) {
    const { id, publishedAt, readAt, offset } = list.anchor;
    if (typeof id === "string" && typeof publishedAt === "number" && typeof offset === "number") {
      position.list = {
        key: list.key,
        anchor: { id, publishedAt, offset, ...(typeof readAt === "number" ? { readAt } : {}) },
      };
    }
  }
  const article = state.article;
  if (isRecord(article) && typeof article.id === "string" && typeof article.top === "number") {
    const xPosts = parseXPostSizes(article.xPosts);
    const pdf = parsePdfPosition(article.pdf);
    position.article = {
      id: article.id,
      top: article.top,
      ...(xPosts.length > 0 ? { xPosts } : {}),
      ...(article.original === true ? { original: true as const } : {}),
      ...(pdf !== null ? { pdf } : {}),
    };
  }
  return position;
}

/** PDF の読書位置（形が違えば null） */
function parsePdfPosition(value: unknown): { page: number; offset: number } | null {
  if (!isRecord(value)) return null;
  const { page, offset } = value;
  if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 0) return null;
  if (typeof offset !== "number" || !(offset >= 0 && offset <= 1)) return null;
  return { page, offset };
}

export function viewHref(view: View): string {
  switch (view.kind) {
    case "all":
      return "/";
    case "recentlyRead":
      return "/recently-read";
    case "starred":
      return "/starred";
    case "search":
      return "/search";
    case "feed":
      return `/feeds/${encodeURIComponent(view.id)}`;
    case "folder":
      return `/folders/${encodeURIComponent(view.id)}`;
    case "tag":
      return `/tags/${encodeURIComponent(view.id)}`;
    case "manage":
      return "/manage";
    case "manageTags":
      return "/manage/tags";
    case "dashboard":
      return "/dashboard";
    case "system":
      return "/system";
    case "add":
      return CAPTURE_PATH;
    case "settings":
      return "/settings";
  }
}

/** ふつうのクリックだけをルーターで扱う（新しいタブで開くなどはブラウザに任せる） */
export function handleLink(event: MouseEvent, href: string): void {
  if (!isPlainClick(event)) return;
  event.preventDefault();
  router.navigate(href);
}

export function isPlainClick(event: MouseEvent): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  return !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
}
