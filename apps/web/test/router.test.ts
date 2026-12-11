import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "https://reader.example";

/**
 * ブラウザーの履歴の代わり。back は、ブラウザーと同じく、あとで popstate を知らせる
 */
class FakeHistory {
  entries: { state: unknown; url: string }[];
  index = 0;
  readonly #listeners: (() => void)[];

  constructor(url: string, listeners: (() => void)[]) {
    this.entries = [{ state: null, url: new URL(url, ORIGIN).href }];
    this.#listeners = listeners;
  }

  get state(): unknown {
    return this.current.state;
  }

  get length(): number {
    return this.entries.length;
  }

  get current() {
    const entry = this.entries[this.index];
    if (entry === undefined) throw new Error("履歴の項目がない");
    return entry;
  }

  pushState(state: unknown, _title: string, url?: string | URL | null): void {
    this.entries.splice(this.index + 1);
    this.entries.push({ state: structuredClone(state), url: this.#resolve(url) });
    this.index += 1;
  }

  replaceState(state: unknown, _title: string, url?: string | URL | null): void {
    this.entries[this.index] = { state: structuredClone(state), url: this.#resolve(url) };
  }

  back(): void {
    this.go(-1);
  }

  forward(): void {
    this.go(1);
  }

  go(delta: number): void {
    const target = this.index + delta;
    if (target < 0 || target >= this.entries.length) return;
    setTimeout(() => {
      this.index = target;
      for (const listener of this.#listeners) listener();
    }, 0);
  }

  #resolve(url: string | URL | null | undefined): string {
    return url === undefined || url === null ? this.current.url : new URL(url, ORIGIN).href;
  }
}

/** url を開いたタブで、ルーターを作る（モジュールごとに 1 つなので、読み込み直す） */
async function open(url: string) {
  const listeners: (() => void)[] = [];
  return boot(new FakeHistory(url, listeners), listeners);
}

/** いまの履歴の項目で、文書を読み込む（ルーターを作り直す。前の文書の popstate の聞き手は外す） */
async function boot(history: FakeHistory, listeners: (() => void)[]) {
  listeners.length = 0;
  const location = {
    get href() {
      return history.current.url;
    },
    get origin() {
      return ORIGIN;
    },
    get pathname() {
      return new URL(history.current.url).pathname;
    },
  };
  vi.stubGlobal("history", history);
  vi.stubGlobal("location", location);
  const pageshow: ((event: { persisted: boolean }) => void)[] = [];
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: (event: { persisted: boolean }) => void) => {
      if (type === "popstate") listeners.push(() => listener({ persisted: false }));
      if (type === "pageshow") pageshow.push(listener);
    },
  });
  vi.resetModules();
  const { router, positionOf } = await import("../src/lib/router.svelte");
  // ルーターと同じモジュールの覚え（読み込み直したので、ルーターのあとに読む）
  const notified = await import("../src/lib/notifications/notification-open");
  /** bfcache から戻った（文書は読み込み直さず、pageshow だけが届く） */
  const restore = () => {
    for (const listener of pageshow) listener({ persisted: true });
  };
  return { router, history, positionOf, notified, listeners, restore };
}

/** sessionStorage と Navigation API の代わりを置く（項目の鍵は、履歴の中の位置で決める） */
function stubNavigation(history: FakeHistory, navigationApi = true) {
  const stored = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (name: string) => stored.get(name) ?? null,
    setItem: (name: string, value: string) => void stored.set(name, value),
    removeItem: (name: string) => void stored.delete(name),
  });
  if (navigationApi) {
    vi.stubGlobal("navigation", {
      get currentEntry() {
        return { key: `entry-${history.index}`, index: history.index };
      },
      // ほかの文書の項目の URL は読めない（Referrer-Policy が no-referrer）
      entries: () => history.entries.map((_, i) => ({ key: `entry-${i}`, url: null })),
    });
  }
  return stored;
}

/** popstate が届くまで待つ */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openNotified：通知から記事を開く", () => {
  it("同じ記事を 2 回開いても、項目は 1 つだけ足し、戻るで一覧に戻る", async () => {
    const { router, history } = await open("/");
    // Service Worker の知らせと、消えた通知の見分けの両方から来た
    router.openNotified("a1");
    router.openNotified("a1");
    expect(history.length).toBe(2);
    expect(router.articleId).toBe("a1");

    // 左端からの OS の「戻る」
    history.back();
    await settle();
    expect(router.articleId).toBeNull();
    expect(history.index).toBe(0);
  });

  it("同じ記事をもう一度開くときも覚え直し、画面に確かめ直させる（履歴は足さない）", async () => {
    const { router, history, notified } = await open("/");
    router.openNotified("a1");
    const opened = router.notified;
    // 範囲の中の記事を出したら、画面（Reader.svelte）が覚えを終える
    expect(notified.takeNotificationOpen("a1")).toBe(true);

    // 遅れて届いた 2 回目。URL は変わらないので、画面は router.notified で確かめ直す。出していれば、
    // そこで覚えを終える。まだ待っているなら、範囲の外と分かったときに通知の記事として知らせる
    router.openNotified("a1");
    expect(history.length).toBe(2);
    expect(router.notified).toBeGreaterThan(opened);
    expect(notified.takeNotificationOpen("a1")).toBe(true);

    // 別の記事なら、覚えて移る（項目は置き換える）
    router.openNotified("a2");
    expect(history.length).toBe(2);
    expect(router.articleId).toBe("a2");
    expect(notified.takeNotificationOpen("a2")).toBe(true);
  });

  it("印のない記事の URL で開いて待っている記事を、通知から開くと、通知の記事として覚える", async () => {
    const { router, history, notified } = await open("/?article=a1");
    router.openNotified("a1");
    expect(history.length).toBe(1);
    expect(notified.takeNotificationOpen("a1")).toBe(true);
  });

  it("同じ記事を 2 回開いたあとに閉じて戻っても、同じ記事に戻らない", async () => {
    const { router, history } = await open("/");
    router.openNotified("a1");
    router.openNotified("a1");
    router.openArticle(null);
    expect(history.length).toBe(2);

    history.back();
    await settle();
    expect(router.articleId).toBeNull();
    expect(history.index).toBe(0);
  });

  it("記事を出していないときは、今までどおり項目を 1 つ足す", async () => {
    const { router, history } = await open("/manage");
    router.openNotified("a1");
    expect(history.length).toBe(2);
    expect(router.url.href).toBe(`${ORIGIN}/?article=a1`);

    history.back();
    await settle();
    expect(router.view).toEqual({ kind: "manage" });
  });

  it("通知の記事を出しているときに別の記事を開くと、項目を置き換え、戻る 1 回で一覧に戻る", async () => {
    const { router, history } = await open("/");
    router.openNotified("a1");
    router.openNotified("a2");
    expect(history.length).toBe(2);
    expect(router.articleId).toBe("a2");

    history.back();
    await settle();
    expect(router.articleId).toBeNull();
    expect(history.index).toBe(0);
  });

  it("一覧から開いた記事を出しているときに別の記事を開くと、項目を置き換え、戻る 1 回で元の一覧に戻る", async () => {
    const { router, history } = await open("/feeds/f1");
    router.openArticle("a1");
    router.openNotified("a2");
    expect(history.length).toBe(2);
    expect(router.url.href).toBe(`${ORIGIN}/?article=a2`);

    // 左端からの OS の「戻る」
    history.back();
    await settle();
    expect(router.url.href).toBe(`${ORIGIN}/feeds/f1`);
    expect(history.index).toBe(0);
  });

  it("一覧から開いた記事を置き換えた通知の記事は、閉じると履歴を戻って元の一覧に戻る", async () => {
    const { router, history } = await open("/feeds/f1");
    router.openArticle("a1");
    router.openNotified("a2");

    router.openArticle(null);
    await settle();
    expect(router.url.href).toBe(`${ORIGIN}/feeds/f1`);
    expect(history.index).toBe(0);
    expect(history.length).toBe(2);
  });

  it("PDF の読書位置（ページと、その中の割合）を項目に書き、読み込み直したら返す。形の違うものは捨てる", async () => {
    const first = await open("/");
    const { history, listeners, positionOf } = first;
    first.router.openArticle("a1");
    const pdf = { page: 3, offset: 0.25 };
    first.router.remember({ article: { id: "a1", top: 2400, pdf } });
    expect(positionOf(history.state).article).toEqual({ id: "a1", top: 2400, pdf });
    expect((await boot(history, listeners)).router.takeArticle("a1")).toEqual({
      id: "a1",
      top: 2400,
      pdf,
    });
    for (const broken of [
      { page: -1, offset: 0 },
      { page: 1.5, offset: 0 },
      { page: 1, offset: 1.5 },
      { page: 1, offset: Number.NaN },
      { page: "1", offset: 0 },
      null,
    ]) {
      expect(positionOf({ article: { id: "a1", top: 10, pdf: broken } }).article).toEqual({
        id: "a1",
        top: 10,
      });
    }
  });

  it("置き換えた項目に、前の記事の位置を残さない", async () => {
    const { router, history, positionOf } = await open("/");
    router.openArticle("a1");
    router.remember({ article: { id: "a1", top: 320 } });
    router.beforeLeave = () => ({ article: { id: "a1", top: 640 } });

    router.openNotified("a2");
    expect(positionOf(history.state).article).toBeUndefined();
    expect(router.takeArticle("a1")).toBeNull();
    expect(router.takeArticle("a2")).toBeNull();
  });

  it("一覧から開いた項目を置き換えても、一覧の位置は引き継ぎ、読み込み直しても戻る", async () => {
    const first = await open("/");
    const { history, listeners } = first;
    const list = { key: "all", anchor: { id: "a9", publishedAt: 100, offset: 12 } };
    // 一覧を動かしてから記事を開く（Reader.svelte が、離れる前に一覧の位置を書く）
    first.router.remember({ list });
    first.router.openArticle("a1");
    first.router.remember({ article: { id: "a1", top: 320 } });

    first.router.openNotified("a2");
    expect(first.positionOf(history.state)).toEqual({ list });

    const reloaded = await boot(history, listeners);
    expect(reloaded.router.articleId).toBe("a2");
    expect(reloaded.router.takeList("all")).toEqual(list.anchor);
    // 違う一覧には当てない
    expect((await boot(history, listeners)).router.takeList("starred")).toBeNull();
  });

  it("一覧を動かした直後で、まだ項目に書いていない位置も引き継ぐ（記事の位置は引き継がない）", async () => {
    const { router, history, positionOf } = await open("/");
    const written = { key: "all", anchor: { id: "a9", publishedAt: 100, offset: 12 } };
    const live = { key: "all", anchor: { id: "a5", publishedAt: 60, offset: 4 } };
    router.remember({ list: written });
    router.openArticle("a1");
    // 広い画面：一覧を動かしたが、書く前（Reader.svelte は、動かし終えて少ししてから書く）
    router.beforeLeave = () => ({ list: live, article: { id: "a1", top: 640 } });

    router.openNotified("a2");
    expect(positionOf(history.state)).toEqual({ list: live });
    expect(router.takeArticle("a1")).toBeNull();
  });

  it("画面が一覧の位置を返さないとき（狭い画面）は、項目に書いてある一覧の位置を引き継ぐ", async () => {
    const { router, history, positionOf } = await open("/");
    const written = { key: "all", anchor: { id: "a9", publishedAt: 100, offset: 12 } };
    router.remember({ list: written });
    router.openArticle("a1");
    router.beforeLeave = () => ({ article: { id: "a1", top: 640 } });

    router.openNotified("a2");
    expect(positionOf(history.state)).toEqual({ list: written });
  });

  it("一覧から開いた記事を出しているときに同じ記事を開いても、項目を足さず、閉じると履歴を戻る", async () => {
    const { router, history } = await open("/");
    router.openArticle("a1");
    router.openNotified("a1");
    expect(history.length).toBe(2);

    router.openArticle(null);
    await settle();
    expect(router.articleId).toBeNull();
    expect(history.index).toBe(0);
  });
});

describe("通知の URL で読み込んだ文書（iPhone のホーム画面のアプリで、前に出ているときに押した通知）", () => {
  /** OS が、通知の navigate の URL を同じ窓で読み込む */
  async function loadNotified(history: FakeHistory, listeners: (() => void)[], id: string) {
    history.pushState(null, "", `/?article=${id}&from=notification`);
    return boot(history, listeners);
  }

  /** 左端からの OS の「戻る」で、前の文書の項目に来る（文書を読み込み直す） */
  async function backToPreviousDocument(history: FakeHistory, listeners: (() => void)[]) {
    history.index -= 1;
    return boot(history, listeners);
  }

  it("一覧から開いた記事の上に読み込んだあと、戻る 1 回で元の一覧に戻る", async () => {
    const first = await open("/feeds/f1");
    const { history, listeners } = first;
    stubNavigation(history);
    first.router.openArticle("a1");

    const notified = await loadNotified(history, listeners, "a2");
    expect(notified.router.url.href).toBe(`${ORIGIN}/?article=a2`);
    expect(history.length).toBe(3);

    const back = await backToPreviousDocument(history, listeners);
    await settle();
    expect(back.router.url.href).toBe(`${ORIGIN}/feeds/f1`);
    expect(history.index).toBe(0);
  });

  it("記事の URL を開いただけの項目の上に読み込んだあと、戻ると、その項目が一覧に置き換わる", async () => {
    const first = await open("/?article=a1");
    const { history, listeners } = first;
    stubNavigation(history);
    await loadNotified(history, listeners, "a2");

    const back = await backToPreviousDocument(history, listeners);
    expect(back.router.articleId).toBeNull();
    expect(history.index).toBe(0);
    expect(history.current.url).toBe(`${ORIGIN}/`);

    // 一覧にした項目を読み込み直しても、何もしない
    const again = await boot(history, listeners);
    expect(again.router.url.href).toBe(`${ORIGIN}/`);
  });

  it("前の文書が bfcache から戻ったときも、記事を閉じて元の一覧に戻る", async () => {
    const first = await open("/feeds/f1");
    const { history, listeners } = first;
    stubNavigation(history);
    first.router.openArticle("a1");
    const kept = [...listeners];
    await loadNotified(history, listeners, "a2");

    // 前の文書のルーターは作り直されず、pageshow だけが届く
    history.index -= 1;
    listeners.length = 0;
    listeners.push(...kept);
    first.restore();
    await settle();
    expect(first.router.url.href).toBe(`${ORIGIN}/feeds/f1`);
    expect(history.index).toBe(0);
  });

  it("戻って一覧にしたあとに開いた記事は、bfcache から戻っても閉じない", async () => {
    const first = await open("/feeds/f1");
    const { history, listeners } = first;
    stubNavigation(history);
    first.router.openArticle("a1");
    await loadNotified(history, listeners, "a2");
    const back = await backToPreviousDocument(history, listeners);
    await settle();
    // 一覧に戻ったあと、もう一度記事を開く。覚えは消えているので、bfcache から戻っても閉じない
    back.router.openArticle("a3");
    back.restore();
    await settle();
    expect(back.router.articleId).toBe("a3");
  });

  it("戻って閉じたあと、進むで前の記事に戻って読み込み直しても、記事は閉じない", async () => {
    const first = await open("/feeds/f1");
    const { history, listeners } = first;
    stubNavigation(history);
    first.router.openArticle("a1");
    await loadNotified(history, listeners, "a2");
    const back = await backToPreviousDocument(history, listeners);
    await settle();
    expect(history.index).toBe(0);

    // 同じ文書の中の「進む」で、前の記事の項目に戻る
    history.forward();
    await settle();
    expect(back.router.articleId).toBe("a1");

    // 新しい版への切り替えなどで、その項目を読み込み直す
    const reloaded = await boot(history, listeners);
    await settle();
    expect(reloaded.router.articleId).toBe("a1");
    expect(history.index).toBe(1);
  });

  it("通知の文書そのものを読み込み直しても、記事は閉じない", async () => {
    const first = await open("/");
    const { history, listeners } = first;
    stubNavigation(history);
    first.router.openArticle("a1");
    await loadNotified(history, listeners, "a2");

    const reloaded = await boot(history, listeners);
    expect(reloaded.router.articleId).toBe("a2");
    expect(history.index).toBe(2);
  });

  it("1 つ前の項目が記事でなければ、戻るとそのままその画面に戻る", async () => {
    const first = await open("/starred");
    const { history, listeners } = first;
    stubNavigation(history);
    await loadNotified(history, listeners, "a2");

    const back = await backToPreviousDocument(history, listeners);
    expect(back.router.view).toEqual({ kind: "starred" });
    expect(history.length).toBe(2);
  });

  it("印のない記事の URL を読み込んだだけでは、1 つ前の記事を覚えない", async () => {
    const first = await open("/?article=a1");
    const { history, listeners } = first;
    const stored = stubNavigation(history);
    history.pushState(null, "", "/?article=a2");
    await boot(history, listeners);
    expect(stored.size).toBe(0);

    const back = await backToPreviousDocument(history, listeners);
    expect(back.router.articleId).toBe("a1");
  });

  it("Navigation API のないブラウザーでは、今までどおり前の記事に戻る", async () => {
    const first = await open("/");
    const { history, listeners } = first;
    stubNavigation(history, false);
    first.router.openArticle("a1");
    await loadNotified(history, listeners, "a2");

    const back = await backToPreviousDocument(history, listeners);
    await settle();
    expect(back.router.articleId).toBe("a1");
  });
});

describe("openArticle(null)：記事を閉じる", () => {
  it("通知と同じ道（openNotified）で開いた記事は、項目を一覧に置き換え、戻るで閉じた記事に戻らない", async () => {
    const { router, history } = await open("/");
    // main.ts の open と同じ道
    router.openNotified("a1");
    expect(history.length).toBe(2);

    router.openArticle(null);
    expect(router.url.href).toBe(`${ORIGIN}/`);
    expect(router.articleId).toBeNull();
    expect(history.length).toBe(2);
    expect(history.current.url).toBe(`${ORIGIN}/`);

    // OS の「戻る」（左端からのスワイプ）。閉じた記事ではなく、開く前の一覧に戻る
    history.back();
    await settle();
    expect(router.url.href).toBe(`${ORIGIN}/`);
    expect(router.articleId).toBeNull();
    expect(history.index).toBe(0);
  });

  it("記事の URL を開いた項目の上に通知の記事を開いて閉じると、どちらの記事にも戻らない", async () => {
    const { router, history } = await open("/?article=a1");
    router.openNotified("a2");
    expect(history.length).toBe(1);
    expect(router.articleId).toBe("a2");

    router.openArticle(null);
    expect(history.length).toBe(1);
    expect(history.current.url).toBe(`${ORIGIN}/`);
    expect(router.articleId).toBeNull();
  });

  it("記事の URL を開いただけの項目は、その項目を一覧に置き換える", async () => {
    const { router, history } = await open("/feeds/f1?article=a1");
    router.openArticle(null);
    expect(history.length).toBe(1);
    expect(history.current.url).toBe(`${ORIGIN}/feeds/f1`);
    expect(router.view).toEqual({ kind: "feed", id: "f1" });
  });

  it("一覧から開いた記事は、今までどおり履歴を戻って閉じる", async () => {
    const { router, history } = await open("/");
    router.openArticle("a1");
    expect(history.length).toBe(2);

    router.openArticle(null);
    // history.back() は popstate が届くまで URL を変えない
    expect(router.articleId).toBe("a1");
    await settle();
    expect(router.articleId).toBeNull();
    expect(history.index).toBe(0);
    expect(history.length).toBe(2);

    // 進むで、また記事が開く
    history.forward();
    await settle();
    expect(router.articleId).toBe("a1");
  });

  it("置き換えた項目に、閉じた記事の位置を残さない", async () => {
    const { router, history, positionOf } = await open("/");
    router.openNotified("a1");
    router.remember({ article: { id: "a1", top: 320 } });
    // 記事を読んでいる間の位置は、項目を移る直前にも書く
    router.beforeLeave = () => ({ article: { id: "a1", top: 640 } });

    router.openArticle(null);
    expect(positionOf(history.state)).toEqual({});
    expect(router.takeArticle("a1")).toBeNull();

    // 戻ってから進んで、置き換えた項目に来ても、記事の位置は戻さない
    router.beforeLeave = null;
    history.back();
    await settle();
    history.forward();
    await settle();
    expect(router.articleId).toBeNull();
    expect(router.takeArticle("a1")).toBeNull();
  });

  it("記事を開いていないときは、何もしない", async () => {
    const { router, history } = await open("/starred");
    router.openArticle(null);
    expect(history.length).toBe(1);
    expect(history.current.url).toBe(`${ORIGIN}/starred`);
  });
});
