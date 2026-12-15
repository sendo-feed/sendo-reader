// 画面の入口。一番外の部品は App.svelte
import { leaderLockName, type ReaderLeader } from "@sendo-reader/core/web";
import { trimImageCache } from "@sendo-reader/core/web/image-cache";
import { mount } from "svelte";
import App from "./App.svelte";
import { apiVersionNotice } from "./lib/app/api-version-notice.svelte";
import { showUnreadBadge } from "./lib/app/app-badge";
import { watchAppUpdate } from "./lib/app/app-update";
import { watchBackForwardCache } from "./lib/app/back-forward-cache";
import { isAppleHomeScreenApp } from "./lib/app/home-screen-app";
import { reloadGuard } from "./lib/app/reload-guard.svelte";
import { connectSendoUser } from "./lib/app/sendo-user";
import { registerServiceWorker } from "./lib/app/service-worker";
import { updateNotice } from "./lib/app/update-notice.svelte";
import { forgetLastWorkspaceSelections } from "./lib/app/workspace-selection";
import { readerContext } from "./lib/context";
import {
  markAutoReload,
  takeAutoReloadMark,
  watchNotificationOpens,
} from "./lib/notifications/notification-open";
import { forgetTag, listTags } from "./lib/notifications/notification-store";
import { notificationSuggestion } from "./lib/notifications/notification-suggestion.svelte";
import { pushDevice } from "./lib/notifications/push-device";
import { startReader } from "./lib/reader";
import { AUTHORIZE_PATH, canReloadPage } from "./lib/reload-paths";
import { router } from "./lib/router.svelte";
import { ReaderState } from "./lib/state.svelte";
import Authorize from "./routes/Authorize.svelte";
import "./app.css";
// 表示の好み（テーマ、文字の大きさ）を、画面を出す前に当てる
import { prefs } from "./lib/prefs.svelte";

const target = document.getElementById("app");
if (!target) throw new Error("#app が見つからない");

/** 画面が前に出て、自動で読み込み直すかが決まったら呼ぶ（消えた通知を比べる） */
let onVisible: (reloading: boolean) => void = () => {};
/** 新しい版を確かめる時と同じ確かめを、すぐ行う（手元の dev サーバーでは、版の切り替えを使わない） */
let checkUpdate = () => {};
/** 今の代表のタブ（ワーカーを起こすまでと、OAuth の許可の画面では、分からない） */
let leader: () => ReaderLeader | null = () => null;

// sendo に版で断られたら、どれが古いかを見分けて知らせる（docs/decisions/local-first.md の 7）。画面が
// 古ければ、新しい版を確かめる時と同じ確かめに任せる。OAuth の許可の画面でも使う
apiVersionNotice.connect({
  version: __APP_VERSION__,
  fetch: (path, init) => fetch(path, init),
  channel: "BroadcastChannel" in window ? new BroadcastChannel("sendo-reader:build") : null,
  outdated: () => checkUpdate(),
  // 聞かれたタブは /version.json を取ってから答える。取るのを待つ上限（5 秒）より長く待つ
  waitMs: 6_000,
  // 古い版かを聞かれて答えるのは代表のタブだけ。代表のタブなら、ほかのタブには聞かない
  leader: () => leader(),
});

if (location.pathname === AUTHORIZE_PATH) {
  // OAuth の許可の画面は、sendo のセッションだけで動き、手元のデータを使わない
  // （docs/decisions/account.md の 5）。DB のワーカーも起こさない
  mount(Authorize, { target });
} else {
  // 戻る・進むで、ブラウザに位置を戻させない。狭い画面では、一覧と記事が同じページを動かすので、
  // 一覧の位置は画面の側で戻す（lib/reader/reader-list.svelte.ts。docs/decisions/ui.md の 6）
  history.scrollRestoration = "manual";
  const reader = startReader();
  leader = () => reader.client.leader();
  // reader の外へ移る前と bfcache に入るときにワーカーを止め、bfcache から戻ったら読み込み直す。
  // Safari は、ワーカーごとページを止めて残すので、代表のロックを持ったまま、次に開いたページを
  // 待たせる（lib/app/back-forward-cache.ts）
  const page = watchBackForwardCache({
    window,
    locks: navigator.locks,
    leaderLock: leaderLockName(),
    release: reader.stop,
    reload: () => location.reload(),
    assign: (url) => location.assign(url),
    onStalled: () => {
      state.leaveStalled = true;
    },
  });
  const state = new ReaderState(reader.client, page.leave);
  // 画面のスレッドから sendo に送る求めで、手元のユーザーを名乗り、違うと断られたら代表に確かめ直しを頼む
  // （docs/decisions/local-first.md の 6）
  connectSendoUser({
    userId: () => state.user?.id ?? null,
    reconfirm: (userId) => state.client.reconfirmUser(userId),
  });
  // 手元にユーザーがない起動で /me が版で断られていたら、同期の時機に聞き直す
  window.addEventListener("online", () => state.recheckSignIn());
  setInterval(() => state.recheckSignIn(), 5 * 60_000);
  // 設定の正は手元の DB（docs/decisions/settings.md）。つないで、読み直す
  prefs.connect(state.client);
  // インストールしたアプリのアイコンに、未読の数を出す。Badging API のないブラウザーでは何もしない
  const refreshBadge =
    "setAppBadge" in navigator ? showUnreadBadge(state.client, navigator, document) : () => {};
  // この端末で通知を受ける操作（docs/decisions/notifications.md の 1〜4）。送る前に、セッションの
  // ユーザーが手元のユーザーと同じかを確かめ、違えば同期に切り替えを任せる
  pushDevice.connect({
    user: () => state.user,
    onAccountChanged: () => void state.client.syncNow().catch(() => {}),
    // 通知を許可したときと、ログアウトとユーザーの切り替えで登録を外したときに書き直す
    // （docs/decisions/notifications.md の 4・5）
    refreshBadge,
    // 手元を消すときに core が置く、解除待ちの印（docs/decisions/notifications.md の 4）
    unsubscribePending: () => state.client.isPushUnsubscribePending(),
    clearUnsubscribePending: () => state.client.clearPushUnsubscribePending(),
  });
  // ログアウトとユーザーの切り替えで、この端末の登録を外し、前の人への勧めと、ワークスペースの最後の
  // 選択の写し（docs/decisions/workspaces.md の 2）を消す（どのタブで起きても届く）
  state.client.onCleared(() => {
    notificationSuggestion.reset();
    apiVersionNotice.passed();
    forgetLastWorkspaceSelections();
    void pushDevice.forget();
  });
  mount(App, { target, context: readerContext(state) });
  // 起動したら、登録があれば送り直す（sendo は登録をセッションに結ぶ。docs/decisions/notifications.md の 3）。
  // 起動が版の違うタブのために止まったら、止まりが解けてログインしていると分かったときに送る
  state.onceSignedIn(() => void pushDevice.resend());
  void state.init();
  // 画像のキャッシュが上限（100MB）を超えていたら、古いものから捨てる（docs/decisions/images.md
  // の 3）。起動してしばらくしてからと、そのあとは一定の間隔で見る（画面の表示は待たせない）
  const trim = () => void trimImageCache().catch(() => {});
  setTimeout(trim, 10_000);
  setInterval(trim, 10 * 60_000);

  // 押された通知の記事を、この画面で開く（docs/decisions/push-receive.md の 3・4）。記事の URL を
  // 開いたときと同じ道で開く
  const opens = watchNotificationOpens({
    serviceWorker: navigator.serviceWorker ?? null,
    shownTags: async () => {
      const registration = await navigator.serviceWorker?.getRegistration("/");
      return ((await registration?.getNotifications()) ?? []).map((n) => n.tag);
    },
    listTags,
    forgetTag,
    now: () => Date.now(),
    visibility: () => document.visibilityState,
    takeAutoReloadMark,
    vanishedOpens: isAppleHomeScreenApp(navigator),
    canOpen: () => canReloadPage(location.pathname, reloadGuard.held),
    open: (articleId) => {
      router.openNotified(articleId);
    },
    openSystem: () => {
      router.openSystemNotified();
    },
  });
  onVisible = opens.onVisible;

  // タブが前に出たら、しばらく同期していなければ同期してもらう
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      state.client.notifyVisible();
      state.recheckSignIn();
    }
  });
}

// アプリの外枠と SQLite の wasm を Service Worker でキャッシュし、ネットワークがなくても起動する
// （docs/decisions/ui.md）。新しい版に替わったら、画面が裏にある間か、次に前に出たときに
// 読み込み直し、前に出ている間は知らせる。手元の dev サーバーでは使わない
if (import.meta.env.PROD) {
  const container = navigator.serviceWorker;
  checkUpdate = watchAppUpdate({
    serviceWorker: container
      ? {
          get controller() {
            return container.controller;
          },
          addEventListener: (type, listener) => container.addEventListener(type, listener),
          register: () => registerServiceWorker(container),
        }
      : null,
    version: __APP_VERSION__,
    fetch: (path, init) => fetch(path, init),
    document,
    // 自動で読み込み直す前に印を置く（読み込み直したあとの起動を、前に出たときと同じに扱う。
    // docs/decisions/push-receive.md の 4）
    reload: () => {
      markAutoReload();
      location.reload();
    },
    // 読み込み直すと消えるものを出している画面では、ほかの画面に移ってから切り替える
    canReload: () => canReloadPage(location.pathname, reloadGuard.held),
    setInterval: (fn, ms) => setInterval(fn, ms),
    // 前に出ている間は読み込み直さないので、画面で知らせる（App.svelte）
    onNotice: (notice) => updateNotice.show(notice),
    onVisible: (reloading) => onVisible(reloading),
  });
}
