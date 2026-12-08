import { describe, expect, test } from "vitest";
import { ApiError, type Database, type Feed, ReaderCore } from "../src";
import type { Executor, Row, SqlValue } from "../src/db/database";
import { migrate, SCHEMA_VERSION } from "../src/db/schema";
import { breakSyncRows } from "./broken-response";
import { FakeSendo, USER } from "./fake-sendo";
import { openMemoryDb, setup } from "./helpers";

// 購読の取得の状態（status、lastErrorCode、relocationCandidate）を手元の購読に置く
// （docs/decisions/dashboard-issues.md の 5）

const USER_B = { id: "user-b", email: "b@example.com" };

/** 取得の状態の列を足す前の版 */
const BEFORE_FETCH_STATE = SCHEMA_VERSION - 1;

function feedListRequests(server: FakeSendo): number {
  return server.requests.filter((request) => request === "GET /feeds").length;
}

async function feedById(core: ReaderCore, id: string): Promise<Feed | undefined> {
  return (await core.listFeeds()).find((feed) => feed.id === id);
}

describe("同期で届いた取得の状態", () => {
  test("手元の購読に入り、値が変わった同期で変わる。候補が null になれば手元も null", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://old.example/feed", title: "Old" });
    await core.sync();
    expect((await feedById(core, feed.id))?.fetchState).toEqual({
      status: "active",
      lastErrorCode: null,
      relocationCandidate: null,
    });

    server.setFeedFetchState(feed.id, {
      status: "stalled",
      lastErrorCode: "dns",
      relocationCandidate: {
        url: "https://new.example/feed.xml",
        title: "New home",
        siteUrl: "https://new.example/",
      },
    });
    const result = await core.sync();
    expect(result.pull.changed.has("feeds")).toBe(true);
    expect((await feedById(core, feed.id))?.fetchState).toEqual({
      status: "stalled",
      lastErrorCode: "dns",
      relocationCandidate: {
        url: "https://new.example/feed.xml",
        title: "New home",
        siteUrl: "https://new.example/",
      },
    });

    server.setFeedFetchState(feed.id, {
      status: "failing",
      lastErrorCode: "timeout",
      relocationCandidate: null,
    });
    await core.sync();
    expect((await feedById(core, feed.id))?.fetchState).toEqual({
      status: "failing",
      lastErrorCode: "timeout",
      relocationCandidate: null,
    });
  });

  test("候補の URL が http ／ https でなければ候補ごと null、サイトの URL だけが通らなければサイトの URL だけ null", async () => {
    const { server, core } = await setup();
    const unsafe = server.subscribe({ url: "https://a.example/feed" });
    const site = server.subscribe({ url: "https://b.example/feed" });
    const noTitle = server.subscribe({ url: "https://c.example/feed" });
    server.setFeedFetchState(unsafe.id, {
      status: "stalled",
      lastErrorCode: "gone",
      relocationCandidate: {
        url: "javascript:alert(1)",
        title: "x",
        siteUrl: "https://x.example/",
      },
    });
    server.setFeedFetchState(site.id, {
      status: "stalled",
      lastErrorCode: "gone",
      relocationCandidate: {
        url: "https://b2.example/feed",
        title: "<script>alert(1)</script>",
        siteUrl: "data:text/html,hi",
      },
    });
    server.setFeedFetchState(noTitle.id, {
      status: "stalled",
      lastErrorCode: "gone",
      relocationCandidate: { url: "https://c2.example/feed", title: null, siteUrl: null },
    });
    await core.sync();
    expect((await feedById(core, unsafe.id))?.fetchState?.relocationCandidate).toBeNull();
    expect((await feedById(core, site.id))?.fetchState?.relocationCandidate).toEqual({
      url: "https://b2.example/feed",
      title: "<script>alert(1)</script>",
      siteUrl: null,
    });
    expect((await feedById(core, noTitle.id))?.fetchState?.relocationCandidate).toEqual({
      url: "https://c2.example/feed",
      title: null,
      siteUrl: null,
    });
  });

  test("知らない status とコードは、文字のまま入る", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://a.example/feed" });
    server.setFeedFetchState(feed.id, { status: "failing", lastErrorCode: "network" });
    // 知らない値は今の OpenAPI の外なので、応答を替えて渡す
    breakSyncRows(server, "feeds", {
      [feed.id]: { status: "paused", lastErrorCode: "new_reason" },
    });
    await core.sync();
    expect((await feedById(core, feed.id))?.fetchState).toEqual({
      status: "paused",
      lastErrorCode: "new_reason",
      relocationCandidate: null,
    });
  });

  test("形の違う取得の状態は、ほかの項目と同じく応答の形の誤りにし、手元を変えない", async () => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://a.example/feed" });
    await core.sync();
    server.setFeedFetchState(feed.id, { status: "failing" });
    breakSyncRows(server, "feeds", { [feed.id]: { status: 1 } });
    await expect(core.sync()).rejects.toMatchObject({ kind: "server" });
    expect((await feedById(core, feed.id))?.fetchState?.status).toBe("active");
  });

  test.each([
    [
      "必須の項目がない",
      { status: undefined },
      "sendo の購読の応答の形が正しくない：feeds[0].status",
    ],
    [
      "object のはずが文字列",
      { relocationCandidate: "none" },
      "sendo の購読の応答の形が正しくない：feeds[0].relocationCandidate",
    ],
  ])("形の違う応答の失敗の種類と文（api/shape.ts。%s）", async (_, patch, message) => {
    const { server, core } = await setup();
    const feed = server.subscribe({ url: "https://a.example/feed" });
    breakSyncRows(server, "feeds", { [feed.id]: patch });
    const error = await core.sync().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: "server", message });
  });

  test("購読したときの応答の取得の状態も入る", async () => {
    const { server, core } = await setup();
    await core.sync();
    server.fetchable.set("https://a.example/feed", "A");
    const feed = await core.subscribe("https://a.example/feed");
    expect(feed?.fetchState).toEqual({
      status: "active",
      lastErrorCode: null,
      relocationCandidate: null,
    });
  });
});

/**
 * 取得の状態の列を足す前の版で、ログインして最後まで同期し終え、購読の行を置いた手元の DB を作る（自動のタグを
 * 付けるかは受け取り済みにして、取得の状態の取り直しだけを見る）
 */
async function previousVersionDb(server: FakeSendo): Promise<Database> {
  const db = await openMemoryDb();
  await migrate(db, BEFORE_FETCH_STATE);
  // 前の版の reader も、今と同じ項目を頼んでいた（頼まない表の位置のないカーソルだと、sendo は購読を送り直す）
  const response = await server.fetch(
    "https://sendo.test/api/v1/sync?includeSaved=true&includeWorkspaces=true&includeBells=true&includeTags=true",
  );
  const page = (await response.json()) as {
    cursor: string;
    feeds: { id: string; url: string; title: string | null }[];
  };
  await db.run("insert into settings (key, value) values ('auth.user', ?), ('sync.cursor', ?)", [
    JSON.stringify(USER),
    page.cursor,
  ]);
  // 前の版でも、同期を受けたら置いていた印
  await db.run(
    `insert into settings (key, value) values ('sync.autoTaggingAvailable', '1'),
       ('sync.workspacesAvailable', '1'), ('sync.defaultWorkspaceOnSubscribe', '1')`,
  );
  for (const feed of page.feeds) {
    await db.run(
      "insert into feeds (id, url, title, created_at, auto_tagging) values (?, ?, ?, 1, 1)",
      [feed.id, feed.url, feed.title],
    );
  }
  return db;
}

async function openCore(server: FakeSendo, db: Database): Promise<ReaderCore> {
  const core = await ReaderCore.open({
    db,
    baseUrl: "https://sendo.test/api/v1",
    fetch: server.fetch,
    now: () => server.now,
  });
  await core.restoreSession();
  return core;
}

/** 止まった購読と、ふつうの購読がある sendo */
function seed() {
  const server = new FakeSendo();
  const broken = server.subscribe({ url: "https://broken.example/feed", title: "Broken" });
  const fine = server.subscribe({ url: "https://fine.example/feed", title: "Fine" });
  server.setFeedFetchState(broken.id, {
    status: "stalled",
    lastErrorCode: "dns",
    relocationCandidate: { url: "https://moved.example/feed", title: "Moved", siteUrl: null },
  });
  server.signInAs();
  return { server, broken, fine };
}

describe("取得の状態の列を足す前の版で置いた購読", () => {
  test("マイグレーションは列を足すだけで、すでにある購読は残り、受け取っていない印の null になる", async () => {
    const db = await openMemoryDb();
    await migrate(db, BEFORE_FETCH_STATE);
    await db.run(
      "insert into feeds (id, url, title, created_at, auto_tagging) values ('feed-1', 'https://a.example/', 'A', 1, 1)",
    );
    await migrate(db);
    expect(
      await db.all(
        `select id, url, title, auto_tagging, fetch_status, last_error_code, relocation_url,
           relocation_title, relocation_site_url from feeds`,
      ),
    ).toEqual([
      {
        id: "feed-1",
        url: "https://a.example/",
        title: "A",
        auto_tagging: 1,
        fetch_status: null,
        last_error_code: null,
        relocation_url: null,
        relocation_title: null,
        relocation_site_url: null,
      },
    ]);
  });

  test("開いて同期すると、sendo から 1 回だけ取り直して埋める。開き直しても、もう取り直さない", async () => {
    const { server, broken, fine } = seed();
    const db = await previousVersionDb(server);
    const core = await openCore(server, db);
    // 埋めるまでは、取得の状態を出さない
    expect(await feedById(core, broken.id)).not.toHaveProperty("fetchState");

    const changes: string[][] = [];
    core.onChange((tables) => changes.push([...tables]));
    const result = await core.sync();
    // 同期では購読は届かない
    expect(result.pull.changed.has("feeds")).toBe(false);
    expect(feedListRequests(server)).toBe(1);
    expect(changes.some((tables) => tables.includes("feeds"))).toBe(true);
    expect((await feedById(core, broken.id))?.fetchState).toEqual({
      status: "stalled",
      lastErrorCode: "dns",
      relocationCandidate: { url: "https://moved.example/feed", title: "Moved", siteUrl: null },
    });
    expect((await feedById(core, fine.id))?.fetchState?.status).toBe("active");

    await core.sync();
    const again = await openCore(server, db);
    await again.sync();
    expect(feedListRequests(server)).toBe(1);
  });

  test("取り直しが届かずに失敗しても同期は失敗にせず、次の同期でやり直す", async () => {
    const { server, broken } = seed();
    const core = await openCore(server, await previousVersionDb(server));
    server.onRequest = async (path) => {
      if (path === "GET /feeds") server.failNext("network");
    };
    await expect(core.sync()).resolves.toBeDefined();
    expect(await feedById(core, broken.id)).not.toHaveProperty("fetchState");

    server.onRequest = null;
    await core.sync();
    expect((await feedById(core, broken.id))?.fetchState?.lastErrorCode).toBe("dns");
  });

  test("すでに値のある購読は、取り直しの応答で上書きしない", async () => {
    const { server, broken } = seed();
    const db = await previousVersionDb(server);
    const core = await openCore(server, db);
    server.onRequest = async (path) => {
      if (path !== "GET /feeds") return;
      server.onRequest = null;
      // 埋めるのは値のない行だけ（値のある行は同期で届いたもので、応答より新しいことがある）
      await db.run(
        "update feeds set fetch_status = 'active', last_error_code = null where id = ?",
        [broken.id],
      );
    };
    await core.sync();
    expect((await feedById(core, broken.id))?.fetchState).toEqual({
      status: "active",
      lastErrorCode: null,
      relocationCandidate: null,
    });
  });

  test("取り直しの途中でユーザーが替わったら、前のユーザーの答えを使わない", async () => {
    const { server, broken } = seed();
    const db = await previousVersionDb(server);
    const core = await openCore(server, db);
    server.onRequest = async (path) => {
      if (path !== "GET /feeds") return;
      server.onRequest = null;
      // 別のタブで別のユーザーでログインし、画面の読み込みで替わったと分かった（手元を消して替える）
      server.signInAs(USER_B);
      await core.checkUserHealth(USER.id, {}).catch(() => undefined);
      expect(core.currentUser()?.id).toBe(USER_B.id);
      // 新しいユーザーの購読が、まだ取得の状態を受け取らずに手元にある
      await db.run(
        "insert into feeds (id, url, title, created_at, auto_tagging) values (?, ?, ?, 1, 1)",
        [broken.id, "https://broken.example/feed", "B の購読"],
      );
    };
    await core.sync().catch(() => undefined);
    expect(await db.all("select fetch_status, last_error_code from feeds")).toEqual([
      { fetch_status: null, last_error_code: null },
    ]);
  });

  test("取り直しはセッションに 1 回。ユーザーが替わったら、次のユーザーの同期でまた取り直す", async () => {
    const { server, broken } = seed();
    const db = await previousVersionDb(server);
    const core = await openCore(server, db);
    await core.sync();
    expect(feedListRequests(server)).toBe(1);

    // 同じセッションでは、値のない行がまたあっても取り直さない
    const forget = () =>
      db.run("update feeds set fetch_status = null, last_error_code = null where id = ?", [
        broken.id,
      ]);
    await forget();
    await core.sync();
    expect(feedListRequests(server)).toBe(1);

    // 同期の列の外（画面の読み込み）で、別のユーザーに替わったと分かった（手元を消して替える）
    server.signInAs(USER_B);
    await core.checkUserHealth(USER.id, {}).catch(() => undefined);
    expect(core.currentUser()?.id).toBe(USER_B.id);
    // 新しいユーザーの購読が、まだ取得の状態を受け取らずに手元にある（本番の操作では作れないので直接入れる）
    await db.run(
      "insert into feeds (id, url, title, created_at, auto_tagging) values (?, ?, ?, 1, 1)",
      ["leftover-feed", "https://leftover.example/feed", "B の購読"],
    );
    await core.sync();
    expect(feedListRequests(server)).toBe(2);
  });

  test("取り直す前にユーザーが替わったら、その同期では印を付けず、次のユーザーの同期で取り直す", async () => {
    const server = new FakeSendo();
    const db = await openMemoryDb();
    // 同期が、取得の状態のない購読があるかを読む直前に、別のユーザーに替わったと分かる（同期の列の外の、画面の
    // 読み込みで）。本番の操作では、この順を狙って起こせないので、DB の読み出しに割り込む
    let interrupt: (() => Promise<void>) | null = null;
    const watched: Database = {
      run: (sql, params) => db.run(sql, params),
      async all<T extends Row>(sql: string, params?: readonly SqlValue[]): Promise<T[]> {
        if (interrupt !== null && sql.includes("where fetch_status is null limit 1")) {
          const run = interrupt;
          interrupt = null;
          await run();
        }
        return db.all<T>(sql, params);
      },
      transaction: <T>(fn: (tx: Executor) => Promise<T>) => db.transaction(fn),
    };
    server.signInAs();
    const core = await openCore(server, watched);
    interrupt = async () => {
      server.signInAs(USER_B);
      await core.checkUserHealth(USER.id, {}).catch(() => undefined);
    };
    await core.sync().catch(() => undefined);
    expect(interrupt).toBeNull();
    expect(core.currentUser()?.id).toBe(USER_B.id);

    // 新しいユーザーの購読が、まだ取得の状態を受け取らずに手元にある（本番の操作では作れないので直接入れる）
    const before = feedListRequests(server);
    await db.run(
      "insert into feeds (id, url, title, created_at, auto_tagging) values (?, ?, ?, 1, 1)",
      ["leftover-feed", "https://leftover.example/feed", "B の購読"],
    );
    await core.sync();
    expect(feedListRequests(server)).toBe(before + 1);
  });
});
