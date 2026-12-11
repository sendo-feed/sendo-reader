import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { brokenResponse, FakeSendo, routeFakeSendo, signIn, USER } from "./fake-sendo";
import { leading, openOtherVersion } from "./other-version";

/**
 * この端末で通知を受ける（docs/decisions/notifications.md の 1〜4）を、本番のビルドと本番の CSP で確かめる。
 *
 * Playwright の Chromium は、プッシュサービスにつながらないので pushManager.subscribe が断られる。
 * そこで、ページの PushManager の subscribe ／ getSubscription と、Notification の許可を差し替える
 * （登録は localStorage に置き、読み込み直しても残す）。Service Worker と sendo とのやり取りは本物を使う
 */

/** 通知の許可が要るテストは、通知を出せる Chromium（headless shell ではない）で動かす */
test.use({ channel: "chromium" });

const STATE_KEY = "e2e:push";

interface StubState {
  permission: NotificationPermission;
  /** requestPermission で利用者が選ぶ答え */
  answer: NotificationPermission;
  subscription: { endpoint: string; key: string } | null;
  /** 許可を求めた数（requestPermission と、許可が決まる前の subscribe） */
  requests: number;
  /** true なら、unsubscribe が答えを返さない（外し終える前にタブが閉じる・落ちるのを真似る） */
  hangUnsubscribe?: boolean;
}

async function stubPush(
  context: BrowserContext,
  initial: Partial<Pick<StubState, "permission" | "answer">> = {},
): Promise<void> {
  const state: StubState = {
    permission: initial.permission ?? "default",
    answer: initial.answer ?? "granted",
    subscription: null,
    requests: 0,
  };
  await context.addInitScript(
    ({ key, state }) => {
      if (location.origin !== "http://localhost:4173") return;
      const read = (): StubState =>
        (JSON.parse(localStorage.getItem(key) ?? "null") as StubState | null) ?? state;
      const write = (next: StubState) => localStorage.setItem(key, JSON.stringify(next));
      const toBytes = (text: string) =>
        Uint8Array.from(
          atob(
            text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4),
          ),
          (char) => char.charCodeAt(0),
        );
      const toText = (bytes: Uint8Array) =>
        btoa(String.fromCharCode(...bytes))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, "");
      const toSubscription = (stored: NonNullable<StubState["subscription"]>) => ({
        endpoint: stored.endpoint,
        options: { applicationServerKey: toBytes(stored.key).buffer, userVisibleOnly: true },
        toJSON: () => ({
          endpoint: stored.endpoint,
          expirationTime: null,
          keys: { p256dh: "BFakeDeviceKey", auth: "fake-auth" },
        }),
        unsubscribe: async () => {
          const next = read();
          if (next.hangUnsubscribe === true) return new Promise<boolean>(() => {});
          if (next.subscription?.endpoint === stored.endpoint) next.subscription = null;
          write(next);
          return true;
        },
      });
      Object.defineProperty(Notification, "permission", {
        configurable: true,
        get: () => read().permission,
      });
      Notification.requestPermission = async () => {
        const next = read();
        next.requests += 1;
        next.permission = next.answer;
        write(next);
        return next.permission;
      };
      PushManager.prototype.getSubscription = async () => {
        const stored = read().subscription;
        return (stored === null ? null : toSubscription(stored)) as PushSubscription | null;
      };
      PushManager.prototype.subscribe = async (options) => {
        const next = read();
        // 本物の Chromium と同じく、通知を出す約束（userVisibleOnly）のない登録は断る
        if (options?.userVisibleOnly !== true) {
          throw new DOMException("userVisibleOnly でない", "NotAllowedError");
        }
        // 許可が決まっていなければ、本物は許可の窓を出す（許可を求めた数に数える）
        if (next.permission === "default") {
          next.requests += 1;
          next.permission = next.answer;
          write(next);
        }
        if (next.permission !== "granted") {
          throw new DOMException("許可されていない", "NotAllowedError");
        }
        const key = options.applicationServerKey;
        next.subscription = {
          endpoint: `https://push.example/${crypto.randomUUID()}`,
          key: toText(new Uint8Array(key as ArrayBuffer)),
        };
        write(next);
        return toSubscription(next.subscription) as unknown as PushSubscription;
      };
    },
    { key: STATE_KEY, state },
  );
}

const stubState = (page: Page) =>
  page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) ?? "null") as StubState | null,
    STATE_KEY,
  );

/** unsubscribe が答えを返さないようにする ／ 戻す */
const hangUnsubscribe = (page: Page, hang: boolean) =>
  page.evaluate(
    ({ key, hang }) => {
      const state = JSON.parse(localStorage.getItem(key) ?? "null") as StubState;
      localStorage.setItem(key, JSON.stringify({ ...state, hangUnsubscribe: hang }));
    },
    { key: STATE_KEY, hang },
  );

const USER_B = { id: "user-b", email: "b@example.com" };
const USER_C = { id: "user-c", email: "c@example.com" };

/** 別のタブなどで、別のアカウントでログインし直した（ブラウザーのクッキーが替わった） */
async function switchSession(
  context: BrowserContext,
  server: FakeSendo,
  user: typeof USER,
): Promise<void> {
  const session = server.createSession(user);
  await context.addCookies([
    {
      name: "__Host-sendo_session",
      value: session,
      url: "https://localhost/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

async function openNotifications(page: Page): Promise<void> {
  await page.goto("/settings");
  await signIn(page);
  await page.getByRole("tab", { name: "Notifications", exact: true }).click();
}

const turnOnButton = (page: Page) =>
  page.getByRole("button", { name: "Turn on notifications", exact: true });
const turnOffButton = (page: Page) =>
  page.getByRole("button", { name: "Turn off notifications", exact: true });

test("Turn on notifications で許可すると、sendo に登録ができ、Turn off で消える", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await expect(page.getByText("この端末では通知を受けていません。")).toBeVisible();

  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();
  const registered = [...server.pushRegistrations.values()];
  expect(registered).toHaveLength(1);
  const subscribed = (await stubState(page))?.subscription;
  expect(registered[0]).toEqual({
    endpoint: subscribed?.endpoint,
    keys: { p256dh: "BFakeDeviceKey", auth: "fake-auth" },
  });
  // 登録は、sendo の公開鍵で作る
  expect(subscribed?.key).toBe(server.pushPublicKey);

  await turnOffButton(page).click();
  await expect(page.getByText("この端末では通知を受けていません。")).toBeVisible();
  expect(server.pushRegistrations.size).toBe(0);
  expect((await stubState(page))?.subscription).toBeNull();
});

test("通知を許可したら、手元の未読の数が変わっていなくても、バッジを書き直す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  const feed = server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
  for (const title of ["記事 1", "記事 2", "記事 3"]) server.deliver(feed.id, { title });
  await routeFakeSendo(context, server);
  await stubPush(context);
  // バッジに書いた数を、呼んだ順に覚える
  await context.addInitScript(() => {
    const calls: unknown[] = [];
    Object.assign(window, { badgeCalls: calls });
    Object.defineProperty(Navigator.prototype, "setAppBadge", {
      configurable: true,
      value: (contents: number) => {
        calls.push(contents);
        return Promise.resolve();
      },
    });
    Object.defineProperty(Navigator.prototype, "clearAppBadge", {
      configurable: true,
      value: () => {
        calls.push("clear");
        return Promise.resolve();
      },
    });
  });
  const badgeCalls = () =>
    page.evaluate(() => [...(window as unknown as { badgeCalls: unknown[] }).badgeCalls]);
  await openNotifications(page);
  await expect.poll(async () => (await badgeCalls()).at(-1)).toBe(3);
  await expect(turnOnButton(page)).toBeEnabled();
  const before = (await badgeCalls()).length;

  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();
  const after = await badgeCalls();
  expect(after.length).toBeGreaterThan(before);
  expect(after.at(-1)).toBe(3);
});

test("拒むと登録せず、どうすれば許可できるかを日本語で出す", async ({ page, context }) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context, { answer: "denied" });
  await openNotifications(page);
  await turnOnButton(page).click();
  await expect(page.getByText("通知が拒否されています。", { exact: false })).toBeVisible();
  await expect(page.getByText("サイトの設定で通知を許可してから", { exact: false })).toBeVisible();
  expect(server.pushRegistrations.size).toBe(0);
  expect((await stubState(page))?.subscription ?? null).toBeNull();
});

test("起動しただけ、画面を開いただけでは、許可を求めない", async ({ page, context }) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await expect(turnOnButton(page)).toBeEnabled();
  await page.reload();
  await page.getByRole("tab", { name: "Notifications", exact: true }).click();
  await expect(turnOnButton(page)).toBeEnabled();
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  // 起動したときの送り直し（登録のロックを取る）が済むのを待つ。登録のないところで登録を作ろうと
  // すれば、許可を求めたことになる
  await page.waitForTimeout(300);
  await page.evaluate(() => navigator.locks.request("sendo-reader:push", async () => {}));
  const state = await stubState(page);
  expect(state?.requests ?? 0).toBe(0);
  expect(state?.subscription ?? null).toBeNull();
});

test("起動したら、残っている登録を sendo に送り直す", async ({ page, context }) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();

  // sendo が登録を忘れた（セッションに結んだ登録は、ほかの理由でも消える）
  server.pushRegistrations.clear();
  await page.reload();
  await expect.poll(() => server.pushRegistrations.size).toBe(1);
  // 起動したことで許可を求め直さない
  expect((await stubState(page))?.requests).toBe(1);
});

test("起動が版の違うタブのために止まったら、止まりが解けてログインが分かったときに送り直す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();
  server.pushRegistrations.clear();
  await page.close();

  const other = await openOtherVersion(context, null);
  await leading(other);
  const tab = await context.newPage();
  await tab.goto("/");
  await expect(tab.getByRole("alert")).toContainText("古い版の画面が、ほかのタブで開いています");
  await tab.waitForTimeout(300);
  expect(server.pushRegistrations.size).toBe(0);

  await other.close();
  await expect(tab.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await expect.poll(() => server.pushRegistrations.size).toBe(1);
  expect((await stubState(tab))?.requests).toBe(1);
});

test("ログアウトすると、この端末の登録を外し、出ている通知と覚えた tag も消す。sendo の登録はセッションと一緒に消える", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  // Service Worker が通知を出せるように、ブラウザーの許可も与える
  await context.grantPermissions(["notifications"], { origin: "http://localhost:4173" });
  await openNotifications(page);
  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();
  await deliverShownPush(context, page, bellPush("article-1", "Publickey", "前の人の記事"));
  expect(await shownNotifications(page)).toHaveLength(1);

  await page.goto("/");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("button", { name: "Google でログイン" })).toBeVisible();
  await expect.poll(async () => (await stubState(page))?.subscription ?? null).toBeNull();
  await expect.poll(() => shownNotifications(page)).toEqual([]);
  expect(await rememberedTags(page)).toEqual([]);
  expect(server.pushRegistrations.size).toBe(0);
  expect(server.requests).not.toContain("DELETE /push/registration");
});

test("ログアウトで手元を消したあと、登録を外し終える前にタブが閉じても、次の起動とログインで、送り直さずに外す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();

  // ログアウトで手元を消したあと、登録を外している途中でタブが閉じる
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await hangUnsubscribe(page, true);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("button", { name: "Google でログイン" })).toBeVisible();
  expect((await stubState(page))?.subscription).not.toBeNull();
  await page.close();

  // 次の人が、この端末でログインする（ログインはページごと移るので、起動になる）
  server.loginUser = USER_B;
  const next = await context.newPage();
  await next.goto("/");
  await hangUnsubscribe(next, false);
  const puts = () => server.requests.filter((r) => r === "PUT /push/registration").length;
  const before = puts();
  await signIn(next);
  await expect(next.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await expect.poll(async () => (await stubState(next))?.subscription ?? null).toBeNull();
  // 起動したときの送り直し（登録のロックを取る）が済んでから、送っていないことを確かめる
  await next.evaluate(() => navigator.locks.request("sendo-reader:push", async () => {}));
  expect(puts()).toBe(before);
  expect(server.pushRegistrations.size).toBe(0);
  // 許可を求め直さない
  expect((await stubState(next))?.requests).toBe(1);
});

test("Web Push を使えない Sendo では使えないと出し、登録が残っていれば外す操作を出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();

  server.push = "unavailable";
  await page.reload();
  await page.getByRole("tab", { name: "Notifications", exact: true }).click();
  await expect(page.getByText("この Sendo では通知を使えません。")).toBeVisible();
  await turnOffButton(page).click();
  await expect(turnOffButton(page)).toHaveCount(0);
  expect((await stubState(page))?.subscription).toBeNull();
});

test("GET /push の 404 は、届かないときと同じく確かめられないことと Retry を出す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  server.breakResponses("GET /push", () =>
    brokenResponse(404, { error: { code: "not_found", message: "not found" } }),
  );
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await expect(page.getByText("通知を使えるかを確かめられませんでした。")).toBeVisible();
  await expect(page.getByText("この Sendo では通知を使えません。")).toHaveCount(0);
  server.breakResponses("GET /push", null);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(turnOnButton(page)).toBeEnabled();
});

test("Sendo に届かなければ、確かめられないことと Retry を出し、押すと確かめ直す", async ({
  page,
  context,
}) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  let offline = true;
  server.onRequest = async (path) => {
    if (offline && path === "GET /push") throw new TypeError("offline");
  };
  await openNotifications(page);
  await expect(page.getByText("通知を使えるかを確かめられませんでした。")).toBeVisible();
  offline = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(turnOnButton(page)).toBeEnabled();
});

test("sendo に送れなければ、作った登録を外し、もう一度押せる", async ({ page, context }) => {
  const server = new FakeSendo();
  await routeFakeSendo(context, server);
  await stubPush(context);
  await openNotifications(page);
  await expect(turnOnButton(page)).toBeEnabled();
  let failing = true;
  server.onRequest = async (path) => {
    if (failing && path === "PUT /push/registration") throw new TypeError("offline");
  };
  await turnOnButton(page).click();
  await expect(
    page.getByText("通知の登録を Sendo に送れませんでした。", { exact: false }),
  ).toBeVisible();
  expect((await stubState(page))?.subscription).toBeNull();
  failing = false;
  await turnOnButton(page).click();
  await expect(page.getByText("この端末で通知を受けています。")).toBeVisible();
  expect(server.pushRegistrations.size).toBe(1);
});

/** Service Worker に push を届ける（DevTools の Push と同じ道。プッシュサービスは通らない） */
async function deliverPush(context: BrowserContext, page: Page, payload: unknown): Promise<void> {
  // ready は取り込みの途中（activating）でも返る。その間に届けた push は落ちることがあるので、
  // 取り込みが済む（activated）まで待つ
  await page.evaluate(async () => {
    const worker = (await navigator.serviceWorker.ready).active;
    if (worker === null || worker.state === "activated") return;
    await new Promise<void>((resolve) => {
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated") resolve();
      });
    });
  });
  const cdp = await context.newCDPSession(page);
  const registrations: { registrationId: string; scopeURL: string }[] = [];
  cdp.on("ServiceWorker.workerRegistrationUpdated", (event) => {
    registrations.push(...event.registrations);
  });
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => registrations.length).toBeGreaterThan(0);
  const registration = registrations.find((r) => r.scopeURL === "http://localhost:4173/");
  if (registration === undefined) throw new Error("Service Worker の登録が見つからない");
  await cdp.send("ServiceWorker.deliverPushMessage", {
    origin: "http://localhost:4173",
    registrationId: registration.registrationId,
    data: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
  await cdp.detach();
}

/** 出ている reader の通知 */
const shownNotifications = (page: Page) =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return (await registration.getNotifications()).map((n) => ({
      title: n.title,
      body: n.body,
      tag: n.tag,
    }));
  });

/**
 * Service Worker が IndexedDB に覚えた通知（docs/decisions/push-receive.md の 4・6）。まだなければ、
 * src/lib/notifications/notification-store.ts と同じ版と形で作る（版を付けずに開くと、表のない版 1 ができ、
 * Service Worker が表を作れなくなる）
 */
const rememberedTags = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<unknown[]>((resolve, reject) => {
        const request = indexedDB.open("sendo-reader-notifications", 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("tags", { keyPath: "tag" });
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const all = db.transaction("tags").objectStore("tags").getAll();
          all.onsuccess = () => {
            db.close();
            resolve(all.result);
          };
          all.onerror = () => reject(all.error);
        };
      }),
  );

/**
 * ベルの通知か管理者への知らせの push を届け、Service Worker が通知を出し終えるまで待つ（出し終えると
 * tag と時刻を覚える。sw/sw.ts）。出し終える前に getNotifications() を呼ぶと、Chromium はまだ表示に
 * 届いていない通知を「もう出ていない」と見て記録から消すことがあり、そのあとは通知が出ていても 0 件の
 * ままになる（Issue #593。Chromium の PlatformNotificationContextImpl は、読み始めた時刻より前に作った
 * 通知のうち、表示の側が出していると答えないものを消す）。出し終えるまでは、通知の一覧を読まない。
 * tag を覚えない push（形に合わない中身）は deliverUntaggedShownPush で届ける
 */
async function deliverShownPush(
  context: BrowserContext,
  page: Page,
  payload: { notification: { tag: string } },
): Promise<void> {
  const before = Date.now();
  await deliverPush(context, page, payload);
  const { tag } = payload.notification;
  await expect
    .poll(async () =>
      (await rememberedTags(page)).some((entry) => {
        const remembered = entry as { tag: string; at: number };
        return remembered.tag === tag && remembered.at >= before;
      }),
    )
    .toBe(true);
}

/**
 * tag を覚えない push（形に合わない中身。Service Worker は「Sendo」とだけ書いた通知を出す）を届け、
 * 通知を出し終えるまで待つ。覚えた tag では分からないので、Service Worker の registration.showNotification
 * を、返ったら数を足すもので包んでから届け、数が 1 つ増えるまで待つ（recordOpenWindow と同じく、テストの
 * 側から動いている Service Worker を包む。sw/sw.ts は変えない）。数が増えるのは showNotification が返った
 * あとなので、deliverShownPush と同じく、表示を頼み終えるまで通知の一覧を読まない
 */
async function deliverUntaggedShownPush(
  context: BrowserContext,
  page: Page,
  payload: unknown,
): Promise<void> {
  const worker = await serviceWorker(context);
  const shownCount = () =>
    worker.evaluate(() => {
      const scope = self as unknown as {
        registration: { showNotification(...args: unknown[]): Promise<void> };
        e2eShownCount?: number;
      };
      if (scope.e2eShownCount === undefined) {
        scope.e2eShownCount = 0;
        const original = scope.registration.showNotification.bind(scope.registration);
        scope.registration.showNotification = async (...args) => {
          await original(...args);
          scope.e2eShownCount = (scope.e2eShownCount ?? 0) + 1;
        };
      }
      return scope.e2eShownCount;
    });
  const before = await shownCount();
  await deliverPush(context, page, payload);
  await expect.poll(shownCount).toBe(before + 1);
}

/** sendo の決定（notifications.md の 14）の形の push */
function bellPush(articleId: string, title: string, body: string) {
  return {
    web_push: 8030,
    notification: {
      title,
      body,
      navigate: `https://reader.example/?article=${articleId}`,
      tag: `bell:bell-1:${articleId}`,
      data: { bellId: "bell-1", articleId, count: 1 },
    },
    app_badge: 3,
    mutable: true,
  };
}

/** 本番の CSP（Trusted Types を含む）で止められたことを、ページのコンソールから集める */
function watchCspViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (/Content Security Policy|Trusted Type/i.test(text)) violations.push(text);
  });
  return violations;
}

test.describe("push を受けたとき", () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(["notifications"], { origin: "http://localhost:4173" });
  });

  test("フィード名とタイトルの通知を、reader を開いていても出す。<b> も文字のまま出し、覚えるのは tag と時刻だけ", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    await routeFakeSendo(context, server);
    const violations = watchCspViolations(page);
    await page.goto("/");
    await signIn(page);
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();

    const before = Date.now();
    await deliverShownPush(
      context,
      page,
      bellPush("article-1", "Publickey", "<b>Azure</b> の東日本リージョンで障害"),
    );
    expect(await shownNotifications(page)).toEqual([
      {
        title: "Publickey",
        body: "<b>Azure</b> の東日本リージョンで障害",
        tag: "bell:bell-1:article-1",
      },
    ]);
    const remembered = await rememberedTags(page);
    expect(remembered).toEqual([{ tag: "bell:bell-1:article-1", at: expect.any(Number) }]);
    expect((remembered[0] as { at: number }).at).toBeGreaterThanOrEqual(before);
    expect(violations).toEqual([]);
  });

  test("形に合わない中身なら、Sendo とだけ書いた通知を出し、tag は覚えない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
    await deliverUntaggedShownPush(context, page, { notification: { title: 1, tag: "bell:b:a" } });
    expect(await shownNotifications(page)).toEqual([{ title: "Sendo", body: "", tag: "" }]);
    await deliverUntaggedShownPush(context, page, "{not json");
    expect(await shownNotifications(page)).toHaveLength(2);
    expect(await rememberedTags(page)).toEqual([]);
  });
});

const serviceWorker = async (context: BrowserContext) =>
  context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));

/**
 * Service Worker に、通知を押したこと（notificationclick）か、利用者が消したこと（notificationclose）を
 * 届ける。Playwright は OS の通知を押せないので、出ている通知でその知らせを起こす（利用者の操作では
 * ないので、Service Worker は新しい窓を開けず、前にも出せない。開いている画面で開く道を確かめる）。
 * 消したときは、本物と同じく、通知を閉じてから知らせる
 */
async function notificationEvent(
  context: BrowserContext,
  type: "notificationclick" | "notificationclose",
  tag: string,
): Promise<void> {
  const worker = await serviceWorker(context);
  await worker.evaluate(
    async ({ type, tag }) => {
      const scope = self as unknown as {
        registration: { getNotifications(filter: { tag: string }): Promise<Notification[]> };
        dispatchEvent(event: Event): boolean;
      };
      const [notification] = await scope.registration.getNotifications({ tag });
      if (notification === undefined) throw new Error(`通知が出ていない：${tag}`);
      if (type === "notificationclose") notification.close();
      const NotificationEventClass = (
        self as unknown as {
          NotificationEvent: new (type: string, init: { notification: Notification }) => Event;
        }
      ).NotificationEvent;
      scope.dispatchEvent(new NotificationEventClass(type, { notification }));
    },
    { type, tag },
  );
}

const clickNotification = (context: BrowserContext, tag: string) =>
  notificationEvent(context, "notificationclick", tag);

/**
 * Service Worker の clients.openWindow を、開こうとした URL を覚えるものに替える（Playwright が起こした
 * 知らせは利用者の操作ではないので、本物は窓を開けない）。覚えた URL を返す関数を返す
 */
async function recordOpenWindow(context: BrowserContext): Promise<() => Promise<string[]>> {
  const worker = await serviceWorker(context);
  await worker.evaluate(() => {
    const opened: string[] = [];
    const scope = self as unknown as {
      clients: { openWindow(url: string): Promise<null> };
      openedWindows: string[];
    };
    scope.openedWindows = opened;
    scope.clients.openWindow = async (url) => {
      opened.push(url);
      return null;
    };
  });
  return () =>
    worker.evaluate(() => [...(self as unknown as { openedWindows: string[] }).openedWindows]);
}

test.describe("通知を押したとき", () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(["notifications"], { origin: "http://localhost:4173" });
  });

  test("開いている画面で、押した通知の記事を開く。押していない通知は残り、その記事は開かない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({
      url: "https://www.publickey1.jp/atom.xml",
      title: "Publickey",
    });
    const first = server.deliver(feed.id, { title: "Azure の東日本リージョンで障害" });
    const second = server.deliver(feed.id, { title: "Rust 1.92 が出た" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await expect(page.locator(".article-list").getByText("Rust 1.92 が出た")).toBeVisible();

    await deliverShownPush(
      context,
      page,
      bellPush(first.id, "Publickey", "Azure の東日本リージョンで障害"),
    );
    await deliverShownPush(context, page, bellPush(second.id, "Publickey", "Rust 1.92 が出た"));
    expect(await shownNotifications(page)).toHaveLength(2);

    await clickNotification(context, `bell:bell-1:${first.id}`);
    await expect(page).toHaveURL(new RegExp(`\\?article=${first.id}$`));
    await expect(
      page.getByRole("heading", { name: "Azure の東日本リージョンで障害", exact: true }),
    ).toBeVisible();
    // 押した通知は閉じて覚えから外し、押していない通知は残す
    await expect
      .poll(async () => (await shownNotifications(page)).map((n) => n.tag))
      .toEqual([`bell:bell-1:${second.id}`]);
    expect(await rememberedTags(page)).toEqual([
      { tag: `bell:bell-1:${second.id}`, at: expect.any(Number) },
    ]);
    // 読み込み直さずに移った（履歴が増え、戻ると一覧）
    await page.goBack();
    await expect(page).not.toHaveURL(/article=/);
  });

  test("記事を出しているときに別の記事の通知を押すと、押した記事に替わり、戻る 1 回で一覧に戻る", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({
      url: "https://www.publickey1.jp/atom.xml",
      title: "Publickey",
    });
    const first = server.deliver(feed.id, { title: "Azure の東日本リージョンで障害" });
    server.deliver(feed.id, { title: "Rust 1.92 が出た" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    // 一覧から、別の記事を開いておく
    await page.locator(".article-list").getByText("Rust 1.92 が出た").click();
    await expect(
      page.getByRole("heading", { name: "Rust 1.92 が出た", exact: true }),
    ).toBeVisible();

    await deliverShownPush(
      context,
      page,
      bellPush(first.id, "Publickey", "Azure の東日本リージョンで障害"),
    );
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, `bell:bell-1:${first.id}`);
    await expect(page).toHaveURL(new RegExp(`\\?article=${first.id}$`));
    await expect(
      page.getByRole("heading", { name: "Azure の東日本リージョンで障害", exact: true }),
    ).toBeVisible();

    // 前の記事の項目を置き換えたので、最初の「戻る」で一覧に戻る（前の記事は出ない）
    await page.goBack();
    await expect(page).not.toHaveURL(/article=/);
    await expect(page.getByRole("heading", { name: "Rust 1.92 が出た", exact: true })).toBeHidden();
  });

  test("記事を出しているときに、通知の URL を同じ窓で読み込んだあと、戻る 1 回で一覧に戻る", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({
      url: "https://www.publickey1.jp/atom.xml",
      title: "Publickey",
    });
    const first = server.deliver(feed.id, { title: "Azure の東日本リージョンで障害" });
    server.deliver(feed.id, { title: "Rust 1.92 が出た" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await page.locator(".article-list").getByText("Rust 1.92 が出た").click();
    await expect(
      page.getByRole("heading", { name: "Rust 1.92 が出た", exact: true }),
    ).toBeVisible();

    // iPhone のホーム画面のアプリで、前に出ているときに通知を押すと、OS が通知の navigate の URL を
    // 同じ窓で読み込む（Service Worker が組み立てる URL と同じ形）
    await page.goto(`/?article=${first.id}&from=notification`);
    await expect(page).toHaveURL(new RegExp(`\\?article=${first.id}$`));
    await expect(
      page.getByRole("heading", { name: "Azure の東日本リージョンで障害", exact: true }),
    ).toBeVisible();

    // 前の文書の記事の項目に戻ったら、記事を閉じて一覧にする
    await page.goBack();
    await expect(page).not.toHaveURL(/article=/);
    await expect(page.getByRole("heading", { name: "Rust 1.92 が出た", exact: true })).toBeHidden();
  });

  test("読み込み直すと消えるものを出している画面（Settings）では、記事へ移らない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({
      url: "https://www.publickey1.jp/atom.xml",
      title: "Publickey",
    });
    const article = server.deliver(feed.id, { title: "Azure の東日本リージョンで障害" });
    await routeFakeSendo(context, server);
    await page.goto("/settings");
    await signIn(page);
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
    await deliverShownPush(context, page, bellPush(article.id, "Publickey", "Azure"));
    expect(await shownNotifications(page)).toHaveLength(1);
    const openedWindows = await recordOpenWindow(context);
    await clickNotification(context, `bell:bell-1:${article.id}`);
    await expect.poll(async () => (await shownNotifications(page)).length).toBe(0);
    // 選べる画面がないので、記事の URL を新しい窓で開く
    await expect.poll(openedWindows).toEqual([`/?article=${article.id}&from=notification`]);
    // Service Worker の待つ時間（0.5 秒）を過ぎても、Settings のまま
    await page.waitForTimeout(800);
    await expect(page).toHaveURL(/\/settings$/);
  });

  test("利用者が消した通知は、覚えから外す", async ({ page, context }) => {
    const server = new FakeSendo();
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
    await deliverPush(context, page, bellPush("article-1", "Publickey", "Azure"));
    await deliverPush(context, page, bellPush("article-2", "Publickey", "Rust"));
    await expect.poll(async () => (await rememberedTags(page)).length).toBe(2);
    await notificationEvent(context, "notificationclose", "bell:bell-1:article-1");
    await expect
      .poll(() => rememberedTags(page))
      .toEqual([{ tag: "bell:bell-1:article-2", at: expect.any(Number) }]);
  });

  test("まだ手元に届いていない記事は、記事の画面のまま同期を待ってから出す。同期しても届かなければ、ないと出す", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({
      url: "https://www.publickey1.jp/atom.xml",
      title: "Publickey",
    });
    server.deliver(feed.id, { title: "前からある記事" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await expect(page.locator(".article-list").getByText("前からある記事")).toBeVisible();

    // sendo は受信箱に配ってから通知を送る。画面の同期はまだ
    const fresh = server.deliver(feed.id, { title: "通知で届いた記事" });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.onRequest = async (path) => {
      if (path === "GET /sync") await gate;
    };
    await deliverShownPush(context, page, bellPush(fresh.id, "Publickey", "通知で届いた記事"));
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, `bell:bell-1:${fresh.id}`);
    await expect(page.getByText("記事を同期しています…")).toBeVisible();
    release();
    await expect(
      page.getByRole("heading", { name: "通知で届いた記事", exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`\\?article=${fresh.id}$`));
    server.onRequest = null;

    // 受信箱から消えた記事
    await deliverShownPush(context, page, bellPush("gone", "Publickey", "消えた記事"));
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, "bell:bell-1:gone");
    await expect(page.getByText("この記事は手元にありません。")).toBeVisible();
    await expect(page).toHaveURL(/\?article=gone$/);
  });

  test("選んでいるワークスペースの範囲の外の記事は開かず、開かなかったことを知らせる", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const publicSpace = server.createWorkspace("Public");
    const privateSpace = server.createWorkspace("Personal");
    const ordinary = server.subscribe({
      url: "https://public.example/feed",
      title: "Public feed",
      workspaceId: publicSpace.id,
    });
    const personal = server.subscribe({
      url: "https://private.example/feed",
      title: "Hidden feed",
      workspaceId: privateSpace.id,
    });
    server.deliver(ordinary.id, { title: "Public article" });
    const hidden = server.deliver(personal.id, { title: "Hidden article" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    const list = page.locator(".article-list");
    await expect(list.getByText("Hidden article")).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
    await nav.getByRole("button", { name: /^Workspaces:/ }).click();
    const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
    await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(list.getByText("Hidden article")).toHaveCount(0);

    await deliverShownPush(context, page, bellPush(hidden.id, "Hidden feed", "Hidden article"));
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, `bell:bell-1:${hidden.id}`);
    await expect(
      page.getByText(
        "通知の記事は、選んでいるワークスペースに入っていないため、開きませんでした。",
      ),
    ).toBeVisible();
    await expect(page).not.toHaveURL(/article=/);
    await expect(page.getByRole("heading", { name: "Hidden article" })).toHaveCount(0);

    // 範囲の中の記事で、まだ手元に届いていないものは、範囲を決める前に同期を待つ
    const fresh = server.deliver(ordinary.id, { title: "Fresh public article" });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.onRequest = async (path) => {
      if (path === "GET /sync") await gate;
    };
    await deliverShownPush(
      context,
      page,
      bellPush(fresh.id, "Public feed", "Fresh public article"),
    );
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, `bell:bell-1:${fresh.id}`);
    await expect(page.getByText("記事を同期しています…")).toBeVisible();
    release();
    await expect(
      page.getByRole("heading", { name: "Fresh public article", exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`\\?article=${fresh.id}$`));
  });

  /** Public と Personal のワークスペースに 1 件ずつ記事を置き、Only Public を選ぶ */
  async function twoWorkspaces(page: Page, context: BrowserContext) {
    const server = new FakeSendo();
    const publicSpace = server.createWorkspace("Public");
    const privateSpace = server.createWorkspace("Personal");
    const ordinary = server.subscribe({
      url: "https://public.example/feed",
      title: "Public feed",
      workspaceId: publicSpace.id,
    });
    const personal = server.subscribe({
      url: "https://private.example/feed",
      title: "Hidden feed",
      workspaceId: privateSpace.id,
    });
    const shown = server.deliver(ordinary.id, { title: "Public article" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await expect(page.locator(".article-list").getByText("Public article")).toBeVisible();
    const choose = async (name: string) => {
      const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
      await nav.getByRole("button", { name: /^Workspaces:/ }).click();
      const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
      await dialog.getByRole("button", { name, exact: true }).click();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
    };
    await choose("Only Public");
    return { server, personal, shown, choose };
  }

  const outOfScope = "通知の記事は、選んでいるワークスペースに入っていないため、開きませんでした。";

  test("出している記事の通知をもう一度押しても、履歴を足さず、あとで範囲を狭めても知らせない", async ({
    page,
    context,
  }) => {
    const { shown, choose } = await twoWorkspaces(page, context);
    await deliverShownPush(context, page, bellPush(shown.id, "Public feed", "Public article"));
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, `bell:bell-1:${shown.id}`);
    await expect(page.getByRole("heading", { name: "Public article", exact: true })).toBeVisible();
    const length = await page.evaluate(() => history.length);

    // Service Worker の知らせと消えた通知の見分けが重なったときと同じく、同じ記事をもう一度開く
    await deliverShownPush(context, page, bellPush(shown.id, "Public feed", "Public article"));
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, `bell:bell-1:${shown.id}`);
    await expect.poll(async () => (await shownNotifications(page)).length).toBe(0);
    expect(await page.evaluate(() => history.length)).toBe(length);

    // 出していた記事は、範囲を狭めて外れても、通知の記事として知らせない
    await choose("Only Personal");
    await expect(page).not.toHaveURL(/article=/);
    await page.waitForTimeout(300);
    await expect(page.getByText(outOfScope)).toHaveCount(0);

    // 戻るで、閉じた記事に戻らない
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Public article", exact: true })).toHaveCount(0);
  });

  test("記事の URL で開いて同期を待っている記事の通知を押したら、範囲の外と分かったときに知らせる", async ({
    page,
    context,
  }) => {
    const { server, personal } = await twoWorkspaces(page, context);
    // sendo は受信箱に配ってから通知を送る。画面の同期はまだ
    const fresh = server.deliver(personal.id, { title: "Fresh hidden article" });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.onRequest = async (path) => {
      if (path === "GET /sync") await gate;
    };
    // 印のない記事の URL（通知から開いたとは分からない）で、同期を待つ
    await page.evaluate((id) => {
      history.pushState(null, "", `/?article=${id}`);
      dispatchEvent(new PopStateEvent("popstate"));
    }, fresh.id);
    await expect(page.getByText("記事を同期しています…")).toBeVisible();

    await deliverShownPush(
      context,
      page,
      bellPush(fresh.id, "Hidden feed", "Fresh hidden article"),
    );
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, `bell:bell-1:${fresh.id}`);
    await expect.poll(async () => (await shownNotifications(page)).length).toBe(0);
    release();
    await expect(page.getByText(outOfScope)).toBeVisible();
    await expect(page).not.toHaveURL(/article=/);
    server.onRequest = null;
  });
});

test.describe("通知から開いた新しい窓", () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(["notifications"], { origin: "http://localhost:4173" });
  });

  const outOfScope = "通知の記事は、選んでいるワークスペースに入っていないため、開きませんでした。";
  // 知らせがないことは、その時点の数で確かめる（toHaveCount(0) は、出た知らせが消えるまで待って通る）

  test("最後に選んだ範囲の外の記事なら開かず、開かなかったことを知らせる。印は URL に残さない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const publicSpace = server.createWorkspace("Public");
    const privateSpace = server.createWorkspace("Personal");
    const ordinary = server.subscribe({
      url: "https://public.example/feed",
      title: "Public feed",
      workspaceId: publicSpace.id,
    });
    const personal = server.subscribe({
      url: "https://private.example/feed",
      title: "Hidden feed",
      workspaceId: privateSpace.id,
    });
    const shown = server.deliver(ordinary.id, { title: "Public article" });
    const hidden = server.deliver(personal.id, { title: "Hidden article" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    const nav = page.getByRole("navigation", { name: "Feeds", exact: true });
    await nav.getByRole("button", { name: /^Workspaces:/ }).click();
    const dialog = page.getByRole("dialog", { name: "Workspaces", exact: true });
    await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();

    // 開かせられる画面がないので（Settings）、Service Worker は印を付けた URL を新しい窓で開く
    await page.goto("/settings");
    await deliverShownPush(context, page, bellPush(hidden.id, "Hidden feed", "Hidden article"));
    expect(await shownNotifications(page)).toHaveLength(1);
    const openedWindows = await recordOpenWindow(context);
    await clickNotification(context, `bell:bell-1:${hidden.id}`);
    await expect.poll(openedWindows).toEqual([`/?article=${hidden.id}&from=notification`]);
    const [opened = ""] = await openedWindows();

    // 新しい窓は、最後に選んだ範囲（Public）で始まる
    const window = await context.newPage();
    await window.goto(opened);
    await expect(window.getByText(outOfScope)).toBeVisible();
    await expect(window).toHaveURL(/\/$/);
    await expect(window.getByRole("heading", { name: "Hidden article" })).toHaveCount(0);
    await expect(window.locator(".article-list").getByText("Public article")).toBeVisible();
    // 印は外したので、読み込み直しても戻っても、知らせは繰り返さない
    await window.reload();
    await expect(window.locator(".article-list").getByText("Public article")).toBeVisible();
    expect(await window.getByText(outOfScope).count()).toBe(0);

    // 範囲の中の記事は、印付きでも開き、印を外す
    const inScope = await context.newPage();
    await inScope.goto(`/?article=${shown.id}&from=notification`);
    await expect(
      inScope.getByRole("heading", { name: "Public article", exact: true }),
    ).toBeVisible();
    await expect(inScope).toHaveURL(new RegExp(`/\\?article=${shown.id}$`));
    expect(await inScope.getByText(outOfScope).count()).toBe(0);

    // 印のない記事の URL は、今までどおり知らせずに一覧に戻る
    const plain = await context.newPage();
    await plain.goto(`/?article=${hidden.id}`);
    await expect(plain).toHaveURL(/\/$/);
    // 開いた Public article は既読になったので、一覧ではなく範囲の表示で待つ
    await expect(
      plain
        .getByRole("navigation", { name: "Feeds", exact: true })
        .getByRole("button", { name: "Workspaces: Public", exact: true }),
    ).toBeVisible();
    await expect(plain.getByRole("heading", { name: "Hidden article" })).toHaveCount(0);
    expect(await plain.getByText(outOfScope).count()).toBe(0);

    // まだ手元にない記事は、記事の画面で同期を待ち、届いたものが範囲の外なら知らせる
    const late = server.deliver(personal.id, { title: "Late hidden article" });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.onRequest = async (path) => {
      if (path === "GET /sync") await gate;
    };
    const waiting = await context.newPage();
    await waiting.goto(`/?article=${late.id}&from=notification`);
    await expect(waiting.getByText("記事を同期しています…")).toBeVisible();
    // 決める前に読み込み直した窓は、印も覚えも消えているので、知らせない
    const reloaded = await context.newPage();
    await reloaded.goto(`/?article=${late.id}&from=notification`);
    await expect(reloaded.getByText("記事を同期しています…")).toBeVisible();
    await reloaded.reload();
    await expect(reloaded).toHaveURL(new RegExp(`/\\?article=${late.id}$`));
    await expect(reloaded.getByText("記事を同期しています…")).toBeVisible();
    release();
    await expect(waiting.getByText(outOfScope)).toBeVisible();
    await expect(reloaded).toHaveURL(/\/$/);
    await expect(reloaded.getByRole("heading", { name: "Late hidden article" })).toHaveCount(0);
    expect(await reloaded.getByText(outOfScope).count()).toBe(0);
    await expect(waiting).toHaveURL(/\/$/);
    await expect(waiting.getByRole("heading", { name: "Late hidden article" })).toHaveCount(0);
  });

  test("All で始まる新しい窓では、印付きの記事を開いて印を外す。あとで範囲を変えても知らせない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const publicSpace = server.createWorkspace("Public");
    server.subscribe({
      url: "https://public.example/feed",
      title: "Public feed",
      workspaceId: publicSpace.id,
    });
    const privateSpace = server.createWorkspace("Personal");
    const personal = server.subscribe({
      url: "https://private.example/feed",
      title: "Hidden feed",
      workspaceId: privateSpace.id,
    });
    const hidden = server.deliver(personal.id, { title: "Hidden article" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    const window = await context.newPage();
    await window.goto(`/?article=${hidden.id}&from=notification`);
    await expect(
      window.getByRole("heading", { name: "Hidden article", exact: true }),
    ).toBeVisible();
    await expect(window).toHaveURL(new RegExp(`/\\?article=${hidden.id}$`));
    expect(await window.getByText(outOfScope).count()).toBe(0);

    // まだ手元にない記事を待つ間に範囲を狭め、届いた記事が範囲の外なら、開けなかったことを知らせる
    const late = server.deliver(personal.id, { title: "Late hidden article" });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.onRequest = async (path) => {
      if (path === "GET /sync") await gate;
    };
    const waiting = await context.newPage();
    await waiting.goto(`/?article=${late.id}&from=notification`);
    await expect(waiting.getByText("記事を同期しています…")).toBeVisible();
    const waitingNav = waiting.getByRole("navigation", { name: "Feeds", exact: true });
    await expect(
      waitingNav.getByRole("button", { name: "Workspaces: All workspaces" }),
    ).toBeVisible();
    await waitingNav.getByRole("button", { name: /^Workspaces:/ }).click();
    const waitingDialog = waiting.getByRole("dialog", { name: "Workspaces", exact: true });
    await waitingDialog.getByRole("button", { name: "Only Public", exact: true }).click();
    await waitingDialog.getByRole("button", { name: "Close", exact: true }).click();
    release();
    await expect(waiting.getByText(outOfScope)).toBeVisible();
    await expect(waiting).toHaveURL(/\/$/);
    await waiting.close();

    // 開いたあとで利用者が範囲を狭めると、記事は閉じるが、通知の知らせは出さない
    const nav = window.getByRole("navigation", { name: "Feeds", exact: true });
    await nav.getByRole("button", { name: /^Workspaces:/ }).click();
    const dialog = window.getByRole("dialog", { name: "Workspaces", exact: true });
    await dialog.getByRole("button", { name: "Only Public", exact: true }).click();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(window).toHaveURL(/\/$/);
    await expect(window.getByRole("heading", { name: "Hidden article" })).toHaveCount(0);
    expect(await window.getByText(outOfScope).count()).toBe(0);
  });
});

test.describe("消えた通知で見分ける（iPhone と iPad のホーム画面のアプリを真似る）", () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(["notifications"], { origin: "http://localhost:4173" });
    // ホーム画面のアプリ（navigator.standalone）で、触れる画面
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "standalone", { get: () => true });
      Object.defineProperty(Navigator.prototype, "maxTouchPoints", { get: () => 5 });
    });
  });

  function changeVisibility(page: Page, visibility: DocumentVisibilityState): Promise<void> {
    return page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, visibility);
  }

  /** 通知センターから通知が消えた（押されても、iOS では notificationclick も notificationclose も来ない） */
  const dismiss = (page: Page, tag: string) =>
    page.evaluate(async (tag) => {
      const registration = await navigator.serviceWorker.ready;
      for (const notification of await registration.getNotifications({ tag })) notification.close();
    }, tag);

  test("裏にある間に 1 件だけ消えたら、前に出たときにその記事を開く。2 件以上なら開かない", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    const feed = server.subscribe({
      url: "https://www.publickey1.jp/atom.xml",
      title: "Publickey",
    });
    const first = server.deliver(feed.id, { title: "Azure の東日本リージョンで障害" });
    const second = server.deliver(feed.id, { title: "Rust 1.92 が出た" });
    const third = server.deliver(feed.id, { title: "Go 1.27 が出た" });
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await expect(page.locator(".article-list").getByText("Rust 1.92 が出た")).toBeVisible();
    for (const article of [first, second, third]) {
      await deliverPush(context, page, bellPush(article.id, "Publickey", article.title ?? ""));
    }
    await expect.poll(async () => (await rememberedTags(page)).length).toBe(3);

    await changeVisibility(page, "hidden");
    await dismiss(page, `bell:bell-1:${second.id}`);
    await changeVisibility(page, "visible");
    await expect(page).toHaveURL(new RegExp(`\\?article=${second.id}$`));
    await expect(
      page.getByRole("heading", { name: "Rust 1.92 が出た", exact: true }),
    ).toBeVisible();
    await expect.poll(async () => (await rememberedTags(page)).length).toBe(2);

    // 2 件まとめて消えたら、どれも開かずに覚えから外す
    await changeVisibility(page, "hidden");
    await dismiss(page, `bell:bell-1:${first.id}`);
    await dismiss(page, `bell:bell-1:${third.id}`);
    await changeVisibility(page, "visible");
    await expect.poll(async () => (await rememberedTags(page)).length).toBe(0);
    await expect(page).toHaveURL(new RegExp(`\\?article=${second.id}$`));
  });
});

test.describe("ベルを付けたときの勧め", () => {
  const bell = (page: Page, name: string) =>
    page.getByRole("main").getByRole("button", { name: `Bell: ${name}`, exact: true });
  const suggestion = (page: Page) => page.getByText("この端末で通知を受けますか？");

  function seed() {
    const server = new FakeSendo();
    server.subscribe({ url: "https://blog.example/feed.xml", title: "Blog" });
    server.subscribe({ url: "https://news.example/rss", title: "News" });
    return server;
  }

  /** GET /push を受けるのを待つ（確かめ終える前は勧めを出さないので、出ないことを確かめる前に待つ） */
  async function pushChecked(server: FakeSendo, before: number) {
    await expect
      .poll(() => server.requests.filter((r) => r.startsWith("GET /push")).length)
      .toBeGreaterThan(before);
  }
  const pushChecks = (server: FakeSendo) =>
    server.requests.filter((r) => r.startsWith("GET /push")).length;

  test("この端末で受けていなければ、ベルを付けたときに勧め、Turn on notifications で登録する", async ({
    page,
    context,
  }) => {
    const server = seed();
    await routeFakeSendo(context, server);
    await stubPush(context);
    await page.goto("/manage");
    await signIn(page);
    await bell(page, "Blog").click();
    await expect(suggestion(page)).toBeVisible();
    // ベルの表示は、勧めを待たずに変わっている
    await expect(bell(page, "Blog")).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Turn on notifications", exact: true }).click();
    await expect(suggestion(page)).toHaveCount(0);
    expect(server.pushRegistrations.size).toBe(1);
    expect((await stubState(page))?.requests).toBe(1);

    // 受けていれば勧めない
    const before = pushChecks(server);
    await bell(page, "News").click();
    await pushChecked(server, before);
    await expect(suggestion(page)).toHaveCount(0);
  });

  test("Dismiss で閉じたら、読み込み直すまで出さない", async ({ page, context }) => {
    const server = seed();
    await routeFakeSendo(context, server);
    await stubPush(context);
    await page.goto("/manage");
    await signIn(page);
    await bell(page, "Blog").click();
    await expect(suggestion(page)).toBeVisible();
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(suggestion(page)).toHaveCount(0);
    await bell(page, "News").click();
    await expect(bell(page, "News")).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(300);
    await expect(suggestion(page)).toHaveCount(0);

    await page.reload();
    await bell(page, "News").click();
    await bell(page, "News").click();
    await expect(suggestion(page)).toBeVisible();
    // 起動しただけ、勧めを出しただけでは、許可を求めない
    expect((await stubState(page))?.requests ?? 0).toBe(0);
  });

  test("確かめている間にもう一度押してベルを外したら、勧めない", async ({ page, context }) => {
    const server = seed();
    await routeFakeSendo(context, server);
    await stubPush(context);
    await page.goto("/manage");
    await signIn(page);
    // 使えるかの確かめ（GET /api/v1/push）の答えを止めておく
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = false;
    await context.route("**/api/v1/push", async (route) => {
      asked = true;
      await held;
      await route.fallback();
    });
    await bell(page, "Blog").click();
    await expect.poll(() => asked).toBe(true);
    await bell(page, "Blog").click();
    await expect(bell(page, "Blog")).toHaveAttribute("aria-pressed", "false");
    const before = pushChecks(server);
    release();
    await pushChecked(server, before);
    await page.waitForTimeout(300);
    await expect(suggestion(page)).toHaveCount(0);
  });

  test("ユーザーが替わったら、前の人に出した勧めと閉じた印を、次の人に残さない", async ({
    page,
    context,
  }) => {
    const server = seed();
    await routeFakeSendo(context, server);
    await stubPush(context);
    await page.goto("/manage");
    await signIn(page);
    await bell(page, "Blog").click();
    await expect(suggestion(page)).toBeVisible();
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(suggestion(page)).toHaveCount(0);

    // 別のアカウントに替わる。ベルを押したあとの同期で、手元のユーザーが替わる（読み込み直さない）
    // 替わったクッキーでユーザーを確かめ（GET /me）、そのあとに同期した
    const syncedSince = (start: number) => {
      const since = server.requests.slice(start);
      const me = since.indexOf("GET /me");
      return me >= 0 && since.slice(me).some((r) => r.startsWith("GET /sync"));
    };
    await switchSession(context, server, USER_B);
    let start = server.requests.length;
    await bell(page, "News").click();
    await expect.poll(() => syncedSince(start)).toBe(true);
    await expect(bell(page, "News")).toHaveAttribute("aria-pressed", "false");
    // 前の人が閉じていても、次の人には勧める
    await bell(page, "News").click();
    await expect(suggestion(page)).toBeVisible();

    // また替わったら、出している勧めも消える（外す操作では勧めない）
    await switchSession(context, server, USER_C);
    start = server.requests.length;
    await bell(page, "News").click();
    await expect.poll(() => syncedSince(start)).toBe(true);
    await expect(suggestion(page)).toHaveCount(0);
  });

  test("許可を拒否していたら、勧めない", async ({ page, context }) => {
    const server = seed();
    await routeFakeSendo(context, server);
    await stubPush(context, { permission: "denied", answer: "denied" });
    await page.goto("/manage");
    await signIn(page);
    const before = pushChecks(server);
    await bell(page, "Blog").click();
    await pushChecked(server, before);
    await page.waitForTimeout(300);
    await expect(suggestion(page)).toHaveCount(0);
  });

  test("Web Push を使えない Sendo では、勧めない", async ({ page, context }) => {
    const server = seed();
    server.push = "unavailable";
    await routeFakeSendo(context, server);
    await stubPush(context);
    await page.goto("/manage");
    await signIn(page);
    const before = pushChecks(server);
    await bell(page, "Blog").click();
    await pushChecked(server, before);
    await page.waitForTimeout(300);
    await expect(suggestion(page)).toHaveCount(0);
  });

  test("iPhone と iPad の Safari でホーム画面に追加していなければ、追加の仕方を勧める", async ({
    page,
    context,
  }) => {
    const server = seed();
    await routeFakeSendo(context, server);
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "standalone", { get: () => false });
      Reflect.deleteProperty(window, "PushManager");
      Reflect.deleteProperty(window, "Notification");
    });
    await page.goto("/manage");
    await signIn(page);
    await bell(page, "Blog").click();
    await expect(
      page.getByText("通知は、ホーム画面に追加したアプリでだけ受けられます。", { exact: false }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);

    // Settings にも同じ案内を出す
    await page.goto("/settings");
    await page.getByRole("tab", { name: "Notifications", exact: true }).click();
    await expect(
      page
        .getByRole("tabpanel")
        .getByText("通知は、ホーム画面に追加したアプリでだけ受けられます。", { exact: false }),
    ).toBeVisible();
  });
});

/** sendo の決定（system-status.md の 11）の形の、管理者への健全性の知らせ */
function healthPush(eventId: string, body: string) {
  return {
    web_push: 8030,
    notification: {
      title: "Backlog delay · feed-fetch",
      body,
      navigate: "https://reader.example/system",
      tag: `health:${eventId}`,
      data: { healthEventId: eventId },
    },
    app_badge: 0,
    mutable: true,
  };
}

test.describe("管理者への知らせを押したとき（docs/decisions/push-receive.md の 7）", () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(["notifications"], { origin: "http://localhost:4173" });
  });

  test("通知を出して tag だけを覚え、押すと開いている画面で System の画面を開く。戻ると前の画面", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    server.adminEmails.add(USER.email);
    await routeFakeSendo(context, server);
    await page.goto("/");
    await signIn(page);
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();

    await deliverShownPush(context, page, healthPush("e1", "悪い状態が 20 分続き、危険です"));
    expect(await shownNotifications(page)).toEqual([
      {
        title: "Backlog delay · feed-fetch",
        body: "悪い状態が 20 分続き、危険です",
        tag: "health:e1",
      },
    ]);
    expect(await rememberedTags(page)).toEqual([{ tag: "health:e1", at: expect.any(Number) }]);

    await clickNotification(context, "health:e1");
    await expect(page).toHaveURL(/\/system$/);
    await expect(page.locator("main.system").getByRole("heading", { level: 1 })).toHaveText(
      "System",
    );
    await expect.poll(() => shownNotifications(page)).toEqual([]);
    expect(await rememberedTags(page)).toEqual([]);
    // 履歴の項目を 1 つ足した（サイドバーの入口から開くときと同じ）
    await page.goBack();
    await expect(page).not.toHaveURL(/\/system$/);
  });

  test("読み込み直すと消えるものを出している画面（Settings）では移らず、新しい窓で /system を開く", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    server.adminEmails.add(USER.email);
    await routeFakeSendo(context, server);
    await page.goto("/settings");
    await signIn(page);
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
    await deliverShownPush(context, page, healthPush("e1", "危険"));
    expect(await shownNotifications(page)).toHaveLength(1);
    const openedWindows = await recordOpenWindow(context);
    await clickNotification(context, "health:e1");
    await expect.poll(openedWindows).toEqual(["/system"]);
    await page.waitForTimeout(800);
    await expect(page).toHaveURL(/\/settings$/);
  });

  test("System の画面で読み直しを止めていても、押すと開き直したときと同じに始め直す", async ({
    page,
    context,
  }) => {
    const server = new FakeSendo();
    await routeFakeSendo(context, server);
    await page.goto("/system");
    await signIn(page);
    const main = page.locator("main.system");
    // 管理者でなかったので、読み直しを止めている
    await expect(main.getByRole("alert")).toHaveText("この画面は管理者だけが見られます。");

    // ADMIN_EMAILS を直したあとに届いた知らせを押す
    const historyLength = await page.evaluate(() => history.length);
    server.adminEmails.add(USER.email);
    await deliverShownPush(context, page, healthPush("e1", "危険"));
    expect(await shownNotifications(page)).toHaveLength(1);
    await clickNotification(context, "health:e1");
    await expect(main.getByRole("region", { name: "Backlogs" })).toContainText("feed-fetch");
    await expect(main.getByRole("region", { name: "Recent issues" })).toBeVisible();
    await expect(page).toHaveURL(/\/system$/);
    // 移らずに始め直すので、履歴は変えない
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
  });
});
