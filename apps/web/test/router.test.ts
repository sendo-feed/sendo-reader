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
  const history = new FakeHistory(url, listeners);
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
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: () => void) => {
      if (type === "popstate") listeners.push(listener);
    },
  });
  vi.resetModules();
  const { router, positionOf } = await import("../src/lib/router.svelte");
  // ルーターと同じモジュールの覚え（読み込み直したので、ルーターのあとに読む）
  const notified = await import("../src/lib/notification-open");
  return { router, history, positionOf, notified };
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

    // 別の記事なら、今までどおり覚えて移る
    router.openNotified("a2");
    expect(history.length).toBe(3);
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

  it("別の記事を出しているときは、今までどおり項目を足す", async () => {
    const { router, history } = await open("/");
    router.openNotified("a1");
    router.openNotified("a2");
    expect(history.length).toBe(3);
    expect(router.articleId).toBe("a2");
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

  it("通知の記事の上に通知の記事を開いても、閉じたあとの戻るで同じ記事に戻らない", async () => {
    const { router, history } = await open("/?article=a1");
    router.openNotified("a2");
    router.openArticle(null);
    expect(history.length).toBe(2);
    expect(router.articleId).toBeNull();

    // 1 つ前は、前に開いた別の記事（置き換えた記事 a2 ではない）
    history.back();
    await settle();
    expect(router.articleId).toBe("a1");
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
