import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ACCOUNT_CHANGED, type ApiError, createAccountApi } from "../src";
import {
  PERIODIC_SYNC_MS,
  SyncScheduler,
  type SyncStatus,
  WRITE_DEBOUNCE_MS,
} from "../src/sync/scheduler";
import { USER } from "./fake-sendo";
import { setup } from "./helpers";

/**
 * 求めごとに手元のユーザーを名乗り、違うと断られたら /me で確かめ直す（docs/decisions/local-first.md の 6）。
 * 偽の sendo は、本物と同じく認証のすぐあとに Sendo-User-Id を比べ、違えば 409 の user_mismatch で断る
 */

const USER_B = { id: "user-b", email: "b@example.com" };

const TODAY = {
  since: "2026-12-01T00:00:00+09:00",
  until: "2026-12-02T00:00:00+09:00",
  timeZone: "Asia/Tokyo",
};

/** 1 つめの GET /me（同期の前の確かめ）に答えたあと、次の求めの前にセッションを B に替える */
function switchAfterFirstMe(server: Awaited<ReturnType<typeof setup>>["server"]): void {
  let seenMe = false;
  let switched = false;
  server.onRequest = async (path) => {
    if (seenMe && !switched) {
      switched = true;
      server.signInAs(USER_B);
    }
    if (path === "GET /me") seenMe = true;
  };
}

describe("名乗る求めと名乗らない求め", () => {
  test("手元のユーザーがあれば同期と操作に名乗り、/me とログアウトと、ユーザーがないときには名乗らない", async () => {
    const { server, core } = await setup({ signIn: false });
    server.signInAs();
    await core.restoreSession();
    // 手元にユーザーがないときの /me には名乗らない
    expect(server.requests).toEqual(["GET /me"]);
    expect(server.userIdHeaders).toEqual([null]);

    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    await core.sync();
    await core.setStarred(article.id, true);
    server.requests.length = 0;
    server.userIdHeaders.length = 0;
    await core.sync();
    await core.signOut();
    await core.sendPendingSignOut();
    expect(server.requests).toEqual([
      "GET /me",
      `PATCH /articles/${article.id}`,
      expect.stringMatching(/^GET \/sync/),
      "POST /auth/logout",
    ]);
    expect(server.userIdHeaders).toEqual([null, USER.id, USER.id, null]);
  });
});

describe("同期の途中でユーザーが替わったとき", () => {
  test("/me を確かめたあと、操作を送る前に B に替わると、A の操作は B に書かれず、B の差分も入らず、手元を消して B に替わる", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    await core.sync();
    await core.setStarred(article.id, true);
    // B の受信箱には、この記事がない（偽の sendo は行を分けないので、消した記録を残さずに消して見立てる）
    server.inbox.delete(article.id);
    switchAfterFirstMe(server);
    server.requests.length = 0;

    await core.sync();
    server.onRequest = null;
    // 送ろうとした操作は名乗りで断られ、B のアカウントには書かれない
    expect(server.userMismatches).toEqual([`PATCH /articles/${article.id}`]);
    expect(server.requests.filter((request) => request.startsWith("PATCH"))).toHaveLength(1);
    // 確かめ直しで B と分かり、手元を消して B で最初から同期した
    expect(core.currentUser()).toEqual(USER_B);
    expect(await core.listArticles()).toEqual([]);
    expect(await core.countPending()).toBe(0);
  });

  test("差分のページのあいだで替わっても、B の差分を A の手元に入れず、B で最初から同期し直す", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const first = server.deliver(feed.id);
    const second = server.deliver(feed.id);
    server.pageSize = 1;
    let pages = 0;
    server.onRequest = async (path) => {
      if (!path.startsWith("GET /sync")) return;
      pages += 1;
      // 1 ページ目を受けたあと、2 ページ目の前に B に替わる（B の受信箱には 2 つめだけがある）
      if (pages === 2) {
        server.signInAs(USER_B);
        server.inbox.delete(first.id);
      }
    };
    const cleared: string[] = [];
    core.onChange((tables) => {
      if (tables.size > 3) cleared.push(core.currentUser()?.id ?? "none");
    });

    await core.sync();
    server.onRequest = null;
    expect(server.userMismatches).toEqual(["GET /sync"]);
    expect(core.currentUser()).toEqual(USER_B);
    expect(cleared).toEqual([USER_B.id]);
    // A の 1 ページ目は消え、B の差分だけが入る
    expect((await core.listArticles()).map(({ id }) => id)).toEqual([second.id]);
  });

  test("ユーザーが替わらなければ、今までどおり送り、断られない", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    await core.sync();
    await core.setStarred(article.id, true);
    await core.sync();
    expect(server.userMismatches).toEqual([]);
    expect(server.inbox.get(article.id)?.starredAt).not.toBeNull();
    expect(await core.countPending()).toBe(0);
  });
});

describe("断られたあと、同じユーザーだったとき", () => {
  test("断りが届いて確かめ直したら同じユーザーなら、手元を消さず、操作を残して捨てず、次の同期で送る", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    await core.sync();
    await core.setStarred(article.id, true);
    // 送る操作が断られ、確かめ直すまでに元のユーザーに戻った
    let refused = false;
    server.onRequest = async (path) => {
      if (path.startsWith("PATCH") && !refused) {
        refused = true;
        server.signInAs(USER_B);
      } else if (path === "GET /me" && refused) {
        server.signInAs(USER);
      }
    };
    server.requests.length = 0;
    const error = await core.sync().catch((e: unknown) => e);
    server.onRequest = null;
    expect((error as ApiError).kind).toBe("user_mismatch");
    // 確かめ直しの /me は 1 回だけ
    expect(server.requests).toEqual(["GET /me", `PATCH /articles/${article.id}`, "GET /me"]);
    expect(core.currentUser()).toEqual(USER);
    // 操作も手元の反映も残る（ほかの 409 のように捨てて戻さない）
    expect(await core.countPending()).toBe(1);
    expect((await core.getArticle(article.id))?.starredAt).not.toBeNull();

    await core.sync();
    expect(server.inbox.get(article.id)?.starredAt).not.toBeNull();
    expect(await core.countPending()).toBe(0);
  });

  test("確かめ直している間に別の断りが届いても、/me をもう 1 つ聞かない", async () => {
    const { server, core } = await setup();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.onRequest = async (path) => {
      if (path === "GET /me") await held;
    };
    server.requests.length = 0;
    const first = core.reconfirmUser(USER.id);
    const second = core.reconfirmUser(USER.id);
    release();
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(server.requests).toEqual(["GET /me"]);
  });

  test("手元にユーザーがないとき（ログアウトのあと）は、確かめ直さず、手元のユーザーが替わったことにする", async () => {
    const { server, core } = await setup();
    await core.signOut();
    server.requests.length = 0;
    expect(await core.reconfirmUser(USER.id)).toBe(true);
    expect(server.requests).toEqual([]);
    expect(core.currentUser()).toBeNull();
  });
});

describe("スケジューラー：同じユーザーなのに続けて断られる間", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("止めた状態のまま操作を残し、書き込みのあとには送らず、5 分の間隔で試し、同期の失敗として出す。通れば戻る", async () => {
    const { server, core } = await setup();
    const statuses: SyncStatus[] = [];
    const scheduler = new SyncScheduler(core, { onStatus: (status) => statuses.push(status) });
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    const other = server.deliver(feed.id);
    await core.sync();
    await core.setStarred(article.id, true);
    // 操作の送信が、名乗りの不具合などで断られ続ける（確かめ直しの /me は同じユーザーを答える）
    const refuse = { status: 409, code: "user_mismatch" };
    server.failNext(null, refuse);
    server.requests.length = 0;
    scheduler.requestNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toMatchObject({ error: "user_mismatch", syncing: false });
    expect(core.currentUser()).toEqual(USER);
    expect(await core.countPending()).toBe(1);
    // 1 回だけなら止めず、書き込んだら待たずに送る。また断られた（続けて断られた）
    server.failNext(null, refuse);
    await core.setRead(other.id, false);
    scheduler.requestSoon();
    const beforeRetry = server.requests.length;
    await vi.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(server.requests.length).toBeGreaterThan(beforeRetry);
    expect(statuses.at(-1)).toMatchObject({ error: "user_mismatch", syncing: false });
    expect(core.currentUser()).toEqual(USER);
    const afterRefusal = server.requests.length;

    // 書き込みのあとには送らない
    await core.setRead(other.id, true);
    scheduler.requestSoon();
    await vi.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS * 4);
    expect(server.requests.length).toBe(afterRefusal);
    // 手元を消して最初の同期を繰り返さない
    expect(await core.countPending()).toBe(2);

    // 5 分の間隔で試し、通れば止めた状態を解いて残した操作を送る
    await vi.advanceTimersByTimeAsync(PERIODIC_SYNC_MS);
    expect(statuses.at(-1)).toMatchObject({ error: null });
    expect(await core.countPending()).toBe(0);
    expect(server.inbox.get(article.id)?.starredAt).not.toBeNull();
    scheduler.stop();
  });

  test("止めたあとに別のユーザーに替わったら、そのユーザーの書き込みは待たずに送る", async () => {
    const { server, core } = await setup();
    const statuses: SyncStatus[] = [];
    const scheduler = new SyncScheduler(core, { onStatus: (status) => statuses.push(status) });
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    await core.sync();
    await core.setStarred(article.id, true);
    const refuse = { status: 409, code: "user_mismatch" };
    server.failNext(null, refuse);
    scheduler.requestNow();
    await vi.advanceTimersByTimeAsync(0);
    server.failNext(null, refuse);
    scheduler.requestNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toMatchObject({ error: "user_mismatch" });

    // ログアウトして B でログインし直した
    await core.signOut();
    scheduler.requestNow();
    await vi.advanceTimersByTimeAsync(0);
    server.signInAs(USER_B);
    await core.restoreSession();
    scheduler.requestNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toMatchObject({ error: null, user: USER_B });
    await core.setStarred(article.id, false);
    scheduler.requestSoon();
    await vi.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(await core.countPending()).toBe(0);
    scheduler.stop();
  });
});

describe("同期のほかの、通信の前に /me を確かめる操作", () => {
  test("購読（通信が要る操作）は、確かめたあとに B に替わっても B に書かない", async () => {
    const { server, core } = await setup();
    server.fetchable.set("https://example.com/feed.xml", "Feed");
    switchAfterFirstMe(server);
    const error = await core.subscribe("https://example.com/feed.xml").catch((e: unknown) => e);
    server.onRequest = null;
    expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    expect(server.feeds.size).toBe(0);
    expect(server.userMismatches).toEqual(["POST /feeds"]);
    expect(core.currentUser()).toEqual(USER_B);
  });

  test("名前からタグを作るのは、確かめたあとに B に替わっても B に書かない", async () => {
    const { server, core } = await setup();
    switchAfterFirstMe(server);
    const error = await core.createNamedTag(USER.id, "AI", "").catch((e: unknown) => e);
    server.onRequest = null;
    expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
    expect([...server.tags.values()]).toEqual([]);
    expect(core.currentUser()).toEqual(USER_B);
  });

  test("Dashboard の集計と利用者の指標は、確かめたあとに B に替わったら、B の答えを返さない", async () => {
    for (const read of [
      (core: Awaited<ReturnType<typeof setup>>["core"]) => core.summarizeReading(USER.id, TODAY),
      (core: Awaited<ReturnType<typeof setup>>["core"]) => core.checkUserHealth(USER.id, {}),
    ]) {
      const { server, core } = await setup();
      switchAfterFirstMe(server);
      const error = await read(core).catch((e: unknown) => e);
      server.onRequest = null;
      expect(error).toMatchObject({ kind: "unauthorized", code: ACCOUNT_CHANGED });
      expect(server.userMismatches.length).toBeGreaterThan(0);
      // 確かめ直しの /me は、同時に断られても 1 回（setup のログインと、読む前の確かめと合わせて 3 回）
      expect(server.requests.filter((request) => request === "GET /me")).toHaveLength(3);
      expect(core.currentUser()).toEqual(USER_B);
    }
  });
});

describe("画面のスレッドの窓口", () => {
  test("名乗り、断られたら確かめ直しを頼む。替わっていれば account_changed、同じなら user_mismatch で失敗する", async () => {
    const { server } = await setup();
    let local: string | null = USER.id;
    const asked: string[] = [];
    let changed = true;
    const account = createAccountApi({
      baseUrl: "https://sendo.test/api/v1",
      fetch: server.fetch,
      userId: () => local,
      onUserMismatch: async (userId) => {
        asked.push(userId);
        return changed;
      },
    });
    server.userIdHeaders.length = 0;
    await account.listTokens();
    await account.me();
    expect(server.userIdHeaders).toEqual([USER.id, null]);

    server.signInAs(USER_B);
    await expect(account.listTokens()).rejects.toMatchObject({
      kind: "unauthorized",
      code: ACCOUNT_CHANGED,
    });
    changed = false;
    await expect(account.createToken({ name: "x", purpose: "reader" })).rejects.toMatchObject({
      kind: "user_mismatch",
    });
    expect(asked).toEqual([USER.id, USER.id]);
    expect(await account.listTokens().catch(() => null)).toBeNull();
    // 手元にユーザーがなければ名乗らない
    local = null;
    await account.listTokens();
    expect(server.userIdHeaders.at(-1)).toBeNull();
  });
});

describe("前の版の sendo", () => {
  test("名乗りを読まない前の版の sendo とは、版の確かめで止まり、操作を残す", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://example.com/feed" });
    const article = server.deliver(feed.id);
    await core.sync();
    await core.setStarred(article.id, true);
    server.apiVersion = 3;
    const error = await core.sync().catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "api_version", code: "server_outdated" });
    expect(await core.countPending()).toBe(1);
  });
});
