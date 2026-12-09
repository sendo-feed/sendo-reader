<script lang="ts">
  import {
    ApiError,
    type ArticleQuery,
    feedName,
    type MarkReadScope,
    toSafeHttpUrl,
  } from "@sendo-reader/core";
  import { tick, untrack } from "svelte";
  import ArticleList from "../components/ArticleList.svelte";
  import ArticleView from "../components/ArticleView.svelte";
  import Dialog from "../components/Dialog.svelte";
  import Icon, { type IconName } from "../components/Icon.svelte";
  import LazyPage from "../components/LazyPage.svelte";
  import ShortcutHelp from "../components/ShortcutHelp.svelte";
  import Sidebar from "../components/Sidebar.svelte";
  import { useReader } from "../lib/context";
  import { layout, reducedMotion } from "../lib/layout.svelte";
  import { ArticleListState, type ListProgress } from "../lib/list.svelte";
  import { leaveNotificationOpen, takeNotificationOpen } from "../lib/notification-open";
  import { openListScope } from "../lib/open-list";
  import { createPositionWriter } from "../lib/position-writer";
  import { prefs } from "../lib/prefs.svelte";
  import {
    handleLink,
    isPlainClick,
    type Position,
    router,
    type View,
    viewHref,
  } from "../lib/router.svelte";
  import Add from "./Add.svelte";

  const reader = useReader();
  const list = new ArticleListState(reader.client);
  /**
   * Dashboard から開いた記事の画面の一覧（docs/decisions/dashboard.md の 6）。一覧を持たないので、何も出さない一覧に
   * しておく（前後の記事への移動はない）
   */
  const noList = new ArticleListState(reader.client);
  void noList.show(null);

  /** 狭い画面で、左のメニューを開いている */
  let menuOpen = $state(false);
  let sidebar = $state<Sidebar>();

  async function openSidebarFromArticle() {
    menuOpen = true;
    await tick();
    await sidebar?.focusAfterOpening(() => menuOpen);
  }
  let helpOpen = $state(false);
  let confirmOpen = $state(false);
  let progressOpen = $state(false);
  let articleView = $state<ArticleView>();
  let lastArticleRoute = $state<string | null>(null);
  let verifiedArticleKey = $state<string | null>(null);
  let verifiedArticleFeed = $state<string | null>(null);
  /**
   * 手元にない記事（どのワークスペースにも）。記事の画面のまま同期を待ち（ArticleView）、範囲の外かは
   * 届いてから決める（docs/decisions/push-receive.md の 5）
   */
  let missingArticleKey = $state<string | null>(null);
  const workspaceIds = $derived(reader.visibleWorkspaceIds);
  const requestedWorkspaceIds = $derived(reader.workspaceIds);
  const workspaceKey = $derived(JSON.stringify([reader.user?.id, requestedWorkspaceIds ?? null]));
  const articleRoute = $derived(JSON.stringify([router.articleId, reader.user?.id]));
  const articleKey = $derived(JSON.stringify([articleRoute, requestedWorkspaceIds ?? null]));
  const detailArticleId = $derived(
    requestedWorkspaceIds === undefined || lastArticleRoute === articleRoute
      ? router.articleId
      : null,
  );
  const detailChecking = $derived(
    requestedWorkspaceIds !== undefined &&
      (!reader.workspaceDataReady ||
        (missingArticleKey !== articleKey &&
          (verifiedArticleKey !== articleKey ||
            !reader.feeds.some((feed) => feed.id === verifiedArticleFeed)))),
  );

  $effect(() => {
    const id = router.articleId;
    const route = articleRoute;
    const key = articleKey;
    const ids = requestedWorkspaceIds;
    const complete = reader.workspaceScopeComplete;
    void reader.articlesVersion;
    // 通知から、いま開いている記事をもう一度開いた（URL は変わらない）ときも、確かめ直す
    void router.notified;
    if (ids === undefined) {
      lastArticleRoute = route;
      if (id === null) return;
      // All では、手元にある記事は範囲の外にならず、そのまま出す。出したら、通知から開こうとした記事の
      // 覚えを終える（あとで利用者が範囲を変えて記事が外れても、通知の知らせを出さない）。まだ手元に
      // ない間は覚えを残す（待つ間に範囲を狭め、届いた記事が範囲の外なら知らせる）
      let shown = true;
      void reader.client
        .getArticle(id)
        .then((article) => {
          if (shown && article !== null) takeNotificationOpen(id);
        })
        .catch(() => {});
      return () => {
        shown = false;
      };
    }
    if (!reader.workspaceDataReady) return;
    const view = router.view;
    if (
      (view.kind === "feed" && !reader.feeds.some((feed) => feed.id === view.id)) ||
      (view.kind === "folder" && !reader.folders.some((folder) => folder.id === view.id))
    ) {
      if (complete) untrack(() => router.replace("/"));
      return;
    }
    if (id === null) return;
    let active = true;
    const current = () => active && key === articleKey && reader.workspaceDataReady;
    void (async () => {
      const article = await reader.client.getArticle(id, ids);
      if (!current()) return;
      if (article !== null) {
        missingArticleKey = null;
        takeNotificationOpen(id);
        lastArticleRoute = route;
        verifiedArticleFeed = article.feedId;
        verifiedArticleKey = key;
        return;
      }
      verifiedArticleKey = null;
      // どのワークスペースにもない（まだ届いていない）なら、記事の画面のまま同期を待つ
      const anywhere = await reader.client.getArticle(id);
      if (!current()) return;
      if (anywhere === null) {
        missingArticleKey = key;
        lastArticleRoute = route;
        return;
      }
      missingArticleKey = null;
      if (!complete) return;
      // 範囲の外の記事は、記事の URL を開いたときと同じく出さない。通知から開こうとした記事なら、
      // 開かなかったことを知らせる（記事の名前は出さない）
      if (takeNotificationOpen(id)) {
        showToast("通知の記事は、選んでいるワークスペースに入っていないため、開きませんでした。");
      }
      router.replace("/");
    })().catch(() => {});
    return () => {
      active = false;
    };
  });

  // 通知から開こうとした記事の画面を離れたら、その記事の待ちを終える（docs/decisions/push-receive.md の 5）
  $effect(() => {
    const id = router.articleId;
    return () => {
      if (id !== null) leaveNotificationOpen(id);
    };
  });

  // 別の画面に移ったら、メニューを閉じる
  $effect(() => {
    void router.url;
    menuOpen = false;
  });

  type ListKind = "all" | "recentlyRead" | "starred" | "feed" | "folder" | "tag" | "search";
  interface Listing {
    kind: ListKind;
    query: ArticleQuery;
    title: string;
    /** まとめて既読にする範囲（できない一覧は null） */
    scope: MarkReadScope | null;
    /** その範囲の未読の数 */
    unread: number | null;
  }

  // 手元にないタグの一覧は、名前を出さずに、手元の同期が差分の全ページをそろえるまで待つ。
  // そろえてもなければ（消えた）、All に戻す（docs/decisions/tags.md の 6）
  $effect(() => {
    const view = router.view;
    if (view.kind !== "tag" || !reader.tagsReady || !reader.workspaceScopeComplete) return;
    if (!reader.tags.some((tag) => tag.id === view.id)) untrack(() => router.replace("/"));
  });

  /** 狭い画面の下のバーに並べる行き先（メニューのボタンのあとに、この順で並べる） */
  const TABS: { href: string; label: string; icon: IconName }[] = [
    { href: "/starred", label: "Saved", icon: "bookmark" },
    { href: "/", label: "All", icon: "inbox" },
    { href: "/manage", label: "Add", icon: "plus" },
    { href: "/search", label: "Search", icon: "search" },
  ];

  /** 下のバーで、いまいる場所として示すもの（フィードやフォルダの一覧は、どれでもない） */
  const currentTab = $derived(TABS.find((tab) => tab.href === viewHref(router.view))?.href ?? null);

  let listView = $state<ArticleList>();

  /**
   * 狭い画面では、一覧も記事も同じページを動かす（docs/decisions/ui.md の 6）。記事を開く前の
   * 一覧の位置を覚えておき、記事から戻ったら、その位置に戻す（記事は、先頭から出す）
   */
  let listScrollY: number | null = null;
  let wasReading = router.articleId !== null;

  // 画面が替わる前（一覧がまだ出ている間）に、一覧の位置を覚える
  $effect.pre(() => {
    const reading = router.articleId !== null;
    untrack(() => {
      if (reading && !wasReading && layout.pageScroll) listScrollY = window.scrollY;
    });
  });

  // 別の画面（一覧の種類、購読の管理、設定）に移ったら、ページの先頭から出す。前の画面の位置を
  // 引き継がない（記事を開く・閉じるは、同じ画面のうちなので、ここでは扱わない）
  $effect(() => {
    void viewHref(router.view);
    untrack(() => {
      if (layout.pageScroll) window.scrollTo({ top: 0 });
    });
  });

  // 記事から一覧に戻ったら、覚えていた位置に戻す。記事を開いたまま読み込み直したなど、覚えて
  // いなければ、戻った先の履歴の項目に残っていた位置に戻す
  $effect(() => {
    const reading = router.articleId !== null;
    untrack(() => {
      if (!reading && wasReading && layout.pageScroll) {
        const anchor = positionKey === null ? null : router.takeList(positionKey);
        window.scrollTo({ top: listScrollY ?? 0 });
        if (listScrollY === null && anchor !== null) void listView?.restore(anchor);
      }
      // 戻るボタンや Esc で戻ったときは、一覧を左から入れる。スワイプで戻ったときは、後ろに
      // 見せていた一覧と同じ位置で、そのまま一覧に替わる（入れ直さない）
      returning = !reading && wasReading && !peeking;
      wasReading = reading;
      if (!reading) peeking = false;
    });
  });

  /**
   * 狭い画面で、記事を横にスワイプして戻る間、記事の後ろに一覧を見せる。一覧は画面に固定し、
   * 記事を開く前の位置まで動かしておく（戻ったら、ページをその位置に戻すので、そのまま替わる）
   */
  let peeking = $state(false);

  /** 記事から一覧に戻ったところ（狭い画面で、一覧を左から入れる） */
  let returning = $state(false);

  async function peek(on: boolean) {
    if (!layout.pageScroll || router.articleId === null) return;
    peeking = on;
    if (!on) return;
    await tick();
    listView?.peekAt(listScrollY ?? 0);
  }

  /** All をもう一度押したら一覧を開き直す。ほかの一覧では先頭に戻る */
  function onTab(event: MouseEvent, href: string) {
    if (currentTab === href && isPlainClick(event)) {
      event.preventDefault();
      if (href === "/") void listView?.reload().catch(() => {});
      else listView?.scrollToTop();
      return;
    }
    handleLink(event, href);
  }

  /** 開いている一覧の表示の設定（未読だけ）。一覧ごとに覚える。並び順は選ばせない（新しい順） */
  const viewKey = $derived(viewHref(router.view));
  const options = $derived(
    router.view.kind === "recentlyRead" ? { unreadOnly: false } : prefs.viewOptions(viewKey),
  );

  /** 開いている一覧（購読の管理と設定の画面では null） */
  const listing = $derived.by((): Listing | null => {
    const view = router.view;
    const state: ArticleQuery = options.unreadOnly ? { state: "unread" } : {};
    switch (view.kind) {
      case "manage":
      case "manageTags":
      case "dashboard":
      case "system":
      case "add":
      case "settings":
        return null;
      case "search":
        return {
          kind: "search",
          query: { search: router.searchQuery },
          title: "Search",
          scope: null,
          unread: null,
        };
      case "starred":
        return {
          kind: "starred",
          query: { state: "starred" },
          title: "Saved",
          scope: null,
          unread: null,
        };
      case "recentlyRead":
        return {
          kind: "recentlyRead",
          query: { state: "read", order: "recentlyRead" },
          title: "Recently Read",
          scope: null,
          unread: null,
        };
      case "feed":
        return {
          kind: "feed",
          query: { feedId: view.id, ...state },
          title:
            workspaceIds !== undefined && !reader.feeds.some((feed) => feed.id === view.id)
              ? "All"
              : reader.feedTitle(view.id),
          scope: { feedId: view.id },
          unread: reader.unread.feeds.get(view.id) ?? 0,
        };
      case "tag":
        // タグは人ごとのもので範囲では絞らない。記事は今の範囲の購読のものだけ（tags.md の 7）。
        // まとめて既読はまだ置かない（scope は null）
        // 名前を出すのは、範囲の内に付いて見える記事があると確かめられたときだけ（範囲の外のタグの
        // 名前は出さない。docs/decisions/tags.md の 7、workspaces.md の 3）
        return {
          kind: "tag",
          query: { tagId: view.id, ...state },
          title:
            (workspaceIds === undefined ||
            (reader.workspaceDataReady && (reader.tagCounts.get(view.id)?.total ?? 0) > 0)
              ? reader.tagName(view.id)
              : null) ?? "Tags",
          scope: null,
          unread: reader.tagCounts.get(view.id)?.unread ?? 0,
        };
      case "folder":
        return {
          kind: "folder",
          query: { folderId: view.id, ...state },
          title:
            reader.folders.find((f) => f.id === view.id)?.name ??
            (workspaceIds === undefined ? "Folder" : "All"),
          scope: { folderId: view.id },
          unread: reader.unread.folders.get(view.id) ?? 0,
        };
      default:
        // 未読は、一覧の種類ではなく、絞り込みの状態（docs/decisions/settings.md の 2）
        return {
          kind: "all",
          query: { ...state },
          title: "All",
          scope: { all: true },
          unread: reader.unread.total,
        };
    }
  });

  /**
   * 開いている一覧の進み具合：この一覧を開いてから読んだ数 ÷（読んだ数 ＋ 残っている未読）。
   * 未読を数えない一覧（スター）では出さない
   */
  const progress = $derived.by((): ListProgress | null => {
    if (listing === null || listing.unread === null) return null;
    const total = list.done + listing.unread;
    return {
      title: listing.title,
      done: list.done,
      remaining: listing.unread,
      percent: total === 0 ? 100 : Math.round((list.done / total) * 100),
    };
  });

  /** Dashboard から開いた、一覧を持たない記事の画面（docs/decisions/dashboard.md の 6） */
  const dashboardArticle = $derived(router.view.kind === "dashboard" && router.articleId !== null);

  const pageTitle = $derived(
    listing?.title ??
      (router.view.kind === "add"
        ? "Add to Sendo"
        : router.view.kind === "manage"
          ? "Manage feeds"
          : router.view.kind === "manageTags"
            ? "Manage semantic tags"
            : router.view.kind === "dashboard"
              ? "Dashboard"
              : router.view.kind === "system"
                ? "System"
                : "Settings"),
  );

  // タブの名前に、未読の数を出す
  $effect(() => {
    const count = reader.unread.total;
    document.title = `${count > 0 ? `(${count}) ` : ""}${pageTitle} - Sendo`;
  });

  // 先読みの順のために、開いている一覧を core に知らせる（docs/decisions/local-first.md の
  // 「記事の本文」）。一覧を開いた（範囲が変わった、同じ一覧を読み直した）ときと、タブ・窓が
  // 前に出たときに知らせる。裏に
  // あるタブは知らせない（タブが 2 つあれば、最後に開いた・前に出たタブの一覧に従う）。一覧を開く
  // たびに回の番号を替え、core はタブごとに開いた時刻を覚える（前に出ただけなら、開いた時刻を変えない）
  const openListKey = $derived.by(() => {
    const scope = openListScope(router.view, router.searchQuery);
    return JSON.stringify(scope === null ? null : { ...scope, workspaceIds });
  });
  const tab = crypto.randomUUID();
  let openSeq = 0;
  $effect(() => {
    const key = openListKey;
    void list.reloaded;
    openSeq += 1;
    const opened = { tab, seq: openSeq };
    const report = () => {
      if (document.visibilityState !== "visible") return;
      void reader.client.setOpenList(JSON.parse(key), opened).catch(() => undefined);
    };
    report();
    document.addEventListener("visibilitychange", report);
    window.addEventListener("focus", report);
    return () => {
      document.removeEventListener("visibilitychange", report);
      window.removeEventListener("focus", report);
    };
  });

  // 条件が変わったときだけ読み直す（記事を開いたり閉じたりしただけでは読み直さない。
  // query は URL が変わるたびに作り直されるので、中身を文字列にして比べる）
  // 探す言葉が空の検索では、何も読まない（"null" を鍵にして、何も出さない一覧にする）
  const positionKey = $derived.by(() => {
    if (listing === null) return null;
    const blank = listing.kind === "search" && router.searchQuery.trim() === "";
    return JSON.stringify(blank ? null : listing.query);
  });
  const queryKey = $derived(
    positionKey === null
      ? null
      : JSON.stringify([reader.user?.id, requestedWorkspaceIds ?? null, positionKey]),
  );
  let previousListUser: string | undefined;
  // 別の一覧に替えたら、前の一覧の位置は使わない
  $effect.pre(() => {
    void queryKey;
    listScrollY = null;
  });

  // 読み込み直したときや、戻る・進むで来たときは、読んだあとに、前に見ていた一覧の位置に戻す。
  // 狭い画面で記事を開いているときは、一覧が出ていないので、記事から戻るときに戻す
  $effect.pre(() => {
    const key = queryKey;
    untrack(() => {
      const position = positionKey;
      if (key === null || position === null) return;
      const userId = reader.user?.id;
      const query = JSON.parse(position) as ArticleQuery | null;
      const ids = requestedWorkspaceIds;
      void list
        .show(query === null ? null : { ...query, workspaceIds: ids }, previousListUser !== userId)
        .then(() => {
          if (key !== queryKey || (layout.pageScroll && router.articleId !== null)) return;
          const anchor = router.takeList(position);
          if (anchor !== null) void listView?.restore(anchor);
        });
      previousListUser = userId;
    });
  });

  /**
   * 見ている位置を、いまの履歴の項目に書いておく（docs/decisions/ui.md の 1）。動かし終えたときと、
   * 別の項目に移る直前と、画面が裏に回ったとき（そのまま閉じられたり、新しい版に替えるために
   * 読み込み直したりする）に書く。狭い画面で記事を開いている間は、一覧の位置は書かない。
   * 動かし終えるのを待っている間に読み込み直されたら、そのときに書く（position-writer.ts）
   */
  function rememberPosition() {
    const position = currentPosition();
    if (position !== null) router.remember(position);
  }

  /** いま見ている位置（書くものがなければ null） */
  function currentPosition(): Position | null {
    writer.cancel();
    const articleId = router.articleId;
    const position: Position = {};
    if (
      positionKey !== null &&
      listView !== undefined &&
      !(layout.pageScroll && articleId !== null)
    ) {
      const anchor = listView.anchor();
      position.list = anchor === null ? undefined : { key: positionKey, anchor };
    }
    if (articleId !== null && articleView !== undefined) {
      const xPosts = articleView.xPostSizes();
      const pdf = articleView.pdfPosition();
      position.article = {
        id: articleId,
        top: articleView.scrollTop(),
        // X の投稿を出していない記事では、今までと同じ形で書く
        ...(xPosts.length > 0 ? { xPosts } : {}),
        ...(articleView.showingOriginal() ? { original: true as const } : {}),
        // PDF は、何ページ目かとその中の割合で戻す（docs/decisions/pdf.md の 8）
        ...(pdf !== null ? { pdf } : {}),
      };
    }
    return Object.keys(position).length > 0 ? position : null;
  }

  const writer = createPositionWriter(rememberPosition);
  const onScroll = () => writer.moved();

  $effect(() => {
    router.beforeLeave = currentPosition;
    const onHidden = () => {
      if (document.visibilityState === "hidden") rememberPosition();
    };
    // 一覧と記事の欄（広い画面）の動きも拾う（scroll は親に伝わらないので、捕まえる側で聞く）
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", rememberPosition);
    return () => {
      router.beforeLeave = null;
      writer.cancel();
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", rememberPosition);
    };
  });

  // 手元の記事が変わったら、出している記事の状態を読み直す
  let seenVersion = reader.articlesVersion;
  $effect(() => {
    const version = reader.articlesVersion;
    untrack(() => {
      if (version === seenVersion) return;
      seenVersion = version;
      if (listing !== null) void list.refresh();
    });
  });

  // 開いた記事を、キーボードで選んでいる記事にもする（閉じたあと、その続きから移れる）
  $effect(() => {
    const id = router.articleId;
    if (id !== null) list.cursorId = id;
  });

  /** 次（1）・前（-1）の記事に移る。open なら開き、そうでなければ選ぶだけ */
  async function step(delta: 1 | -1, open = true) {
    const next = await list.step(router.articleId ?? list.cursorId, delta);
    if (next === null) return;
    list.cursorId = next.id;
    if (open || router.articleId !== null) router.openArticle(next.id);
  }

  function toggleCurrent(field: "readAt" | "starredAt") {
    if (router.articleId !== null) {
      void articleView?.toggle(field);
      return;
    }
    const article = list.find(list.cursorId);
    if (article !== null) list.toggle(article, field).catch(() => {});
  }

  function openOriginal() {
    if (router.articleId !== null) {
      articleView?.openOriginal();
      return;
    }
    const article = list.find(list.cursorId);
    const link = toSafeHttpUrl(article?.url ?? null);
    if (article === null || link === null) return;
    window.open(link, "_blank", "noopener,noreferrer");
    // 一覧から開いたときは閲覧がないので、押すたびに新しい記録（docs/decisions/activity.md の 6）
    void reader.client
      .recordLinkOpen({
        articleId: article.id,
        kind: "original",
        url: link,
        viewEventId: null,
        userId: null,
      })
      .catch(() => {});
  }

  function askMarkAll() {
    if (listing?.scope != null && (listing.unread ?? 0) > 0) confirmOpen = true;
  }

  /** 取り消せる数の上限。sendo には記事ごとに送るので、多すぎるときは取り消しを出さない */
  const UNDO_LIMIT = 300;
  const DAY = 86_400_000;

  /** 画面の下に少しの間出す知らせ。undo があれば「取り消す」を出す */
  let toast = $state<{
    message: string;
    undo: string[] | null;
    /** 一覧の終わりから既読にしたときは、取り消したあとも同じ一覧を読み直す */
    reloadKey: string | null;
  } | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    void workspaceKey;
    confirmOpen = false;
    clearTimeout(toastTimer);
    toast = null;
  });

  /** 知らせを消している最中（薄くしてから消す） */
  let toastLeaving = $state(false);

  function showToast(
    message: string,
    undo: string[] | null = null,
    reloadKey: string | null = null,
  ) {
    clearTimeout(toastTimer);
    toast = { message, undo, reloadKey };
    toastLeaving = false;
    toastTimer = setTimeout(hideToast, undo === null ? 4000 : 10_000);
  }

  function hideToast() {
    if (reducedMotion()) {
      toast = null;
      return;
    }
    toastLeaving = true;
    toastTimer = setTimeout(() => {
      toast = null;
      toastLeaving = false;
    }, 200);
  }

  type Range = NonNullable<Parameters<typeof reader.client.markAllRead>[1]>;

  /** 開いている一覧の範囲を、まとめて既読にする。range を渡すと、その一部だけ */
  async function markAll(range: Range = {}, reload = false) {
    confirmOpen = false;
    if (listing?.scope == null) return;
    const key = queryKey;
    const scopeKey = workspaceKey;
    const generation = list.generation;
    const scope = listing.scope;
    const selectedWorkspaces = requestedWorkspaceIds;
    const subscriptionIds =
      selectedWorkspaces === undefined
        ? undefined
        : reader.feeds.flatMap((feed) =>
            feed.subscriptionId !== undefined &&
            (!("feedId" in scope) || feed.id === scope.feedId) &&
            (!("folderId" in scope) || feed.folderId === scope.folderId)
              ? [feed.subscriptionId]
              : [],
          );
    try {
      const ids = await reader.client.markAllRead(scope, {
        ...range,
        workspaceIds: selectedWorkspaces,
        subscriptionIds,
        expectedCursor: selectedWorkspaces === undefined ? undefined : reader.workspaceReadCursor,
      });
      if (scopeKey !== workspaceKey) return;
      if (ids.length === 0) showToast("既読にする記事はありませんでした。");
      else {
        showToast(
          `${ids.length} 件を既読にしました。`,
          ids.length <= UNDO_LIMIT ? ids : null,
          reload ? key : null,
        );
      }
      // 手元への書き込みが済んだら読み直す。待っている間に移った一覧は動かさない
      if (reload && key === queryKey && generation === list.generation) await listView?.reload();
    } catch (error) {
      if (scopeKey !== workspaceKey) return;
      showToast(
        error instanceof ApiError &&
          (error.code === "sync_incomplete" || error.code === "workspace_sync_changed")
          ? "同期が完了してから既読にしてください。"
          : "既読にできませんでした。",
      );
    }
  }

  /** 左のメニューに並ぶ順のフィード（フォルダごと、そのあとにフォルダなし） */
  const feedOrder = $derived([
    ...reader.folders.flatMap((folder) => reader.feeds.filter((f) => f.folderId === folder.id)),
    ...reader.feeds.filter((feed) => feed.folderId === null),
  ]);

  /** 開いているフィードから見て、次（1）・前（-1）の、未読のあるフィード */
  function besideFeed(delta: 1 | -1) {
    const view = router.view;
    const from = view.kind === "feed" ? feedOrder.findIndex((feed) => feed.id === view.id) : -1;
    if (from === -1 && delta === -1) return null;
    for (let i = from + delta; i >= 0 && i < feedOrder.length; i += delta) {
      const feed = feedOrder[i];
      if (feed !== undefined && (reader.unread.feeds.get(feed.id) ?? 0) > 0) return feed;
    }
    return null;
  }

  function stepFeed(delta: 1 | -1) {
    const feed = besideFeed(delta);
    if (feed !== null) go({ kind: "feed", id: feed.id });
  }

  /** 一覧の終わりに出す、次へ進むボタン。未読が残っていれば既読にしてから、次のフィードへ移る */
  const next = $derived.by(() => {
    if (listing === null || listing.scope === null) return null;
    const unread = listing.unread ?? 0;
    const feed = listing.kind === "feed" ? besideFeed(1) : null;
    if (feed === null) {
      return unread === 0 ? null : { label: "Mark all as read", go: () => void markAll({}, true) };
    }
    const title = feedName(feed);
    return {
      label: unread === 0 ? `Next: ${title}` : `Mark all as read, next: ${title}`,
      go: () => {
        if (unread > 0) void markAll();
        go({ kind: "feed", id: feed.id });
      },
    };
  });

  async function undoMarkAll() {
    if (toast?.undo == null) return;
    // 状態に入れた配列は、そのままではワーカーに渡せない（複製できない）。素の配列にする
    const ids = [...toast.undo];
    const reloadKey = toast.reloadKey;
    const generation = list.generation;
    try {
      await reader.client.setReadMany(ids, false);
      showToast(`${ids.length} 件を未読に戻しました。`);
      if (reloadKey !== null && reloadKey === queryKey && generation === list.generation) {
        await listView?.reload();
      }
    } catch {
      showToast("未読に戻せませんでした。");
    }
  }

  function go(view: View) {
    router.navigate(viewHref(view));
  }

  /** g のあとに押すキーを待っている（g u で未読、など） */
  let chord = false;
  let chordTimer: ReturnType<typeof setTimeout> | undefined;

  /** キーボードの操作（一覧は components/ShortcutHelp.svelte）。文字を打っているときは何もしない */
  function onKeydown(event: KeyboardEvent) {
    if (
      requestedWorkspaceIds !== undefined &&
      (!reader.workspaceDataReady || (router.articleId !== null && detailChecking))
    )
      return;
    if (event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement) {
      if (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      // ボタンやリンクの上の Enter は、それを押す
      if (event.key === "Enter" && /^(BUTTON|A|SUMMARY)$/.test(target.tagName)) return;
    }
    if (document.querySelector("dialog[open]") !== null) return;

    if (chord) {
      chord = false;
      clearTimeout(chordTimer);
      const views: Record<string, View> = {
        a: { kind: "all" },
        r: { kind: "recentlyRead" },
        s: { kind: "starred" },
        m: { kind: "manage" },
      };
      const view = views[event.key];
      if (view !== undefined) {
        event.preventDefault();
        go(view);
        return;
      }
    }

    const actions: Record<string, () => void> = {
      "?": () => (helpOpen = true),
      g: () => {
        chord = true;
        chordTimer = setTimeout(() => (chord = false), 1500);
      },
      "/": () => go({ kind: "search" }),
      r: () => void reader.client.syncNow().catch(() => {}),
      Escape: () => {
        if (menuOpen) menuOpen = false;
        else router.openArticle(null);
      },
    };
    if (dashboardArticle) {
      // Dashboard から開いた記事の画面には、前後の記事への移動はない（docs/decisions/dashboard.md の 6）
      Object.assign(actions, {
        m: () => toggleCurrent("readAt"),
        s: () => toggleCurrent("starredAt"),
        v: openOriginal,
        t: () => articleView?.toggleTranslation(),
      });
    }
    if (listing !== null) {
      Object.assign(actions, {
        j: () => void step(1),
        k: () => void step(-1),
        n: () => void step(1, false),
        p: () => void step(-1, false),
        o: () => list.cursorId !== null && router.openArticle(list.cursorId),
        Enter: () => list.cursorId !== null && router.openArticle(list.cursorId),
        m: () => toggleCurrent("readAt"),
        s: () => toggleCurrent("starredAt"),
        v: openOriginal,
        t: () => {
          if (router.articleId !== null) articleView?.toggleTranslation();
        },
        A: askMarkAll,
        J: () => stepFeed(1),
        K: () => stepFeed(-1),
      });
    }
    const action = actions[event.key];
    if (action === undefined) return;
    event.preventDefault();
    action();
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div
  class="reader"
  class:managing={listing === null}
  class:reading={detailArticleId !== null}
  class:menu-open={menuOpen}
  class:sidebar-collapsed={prefs.value.sidebarCollapsed}
  class:peeking
  class:returning
>
  <Sidebar
    bind:this={sidebar}
    onhelp={() => (helpOpen = true)}
    {progress}
    onprogress={() => (progressOpen = true)}
  />
  <button
    type="button"
    class="scrim"
    aria-label="Close menu"
    tabindex="-1"
    onclick={() => (menuOpen = false)}
  ></button>
  {#if dashboardArticle}
    <!-- 一覧を持たない記事の画面。閉じる操作と Esc は履歴を 1 つ戻し、同じ期間の Dashboard に戻る -->
    {#key reader.user?.id}
      <ArticleView
        bind:this={articleView}
        articleId={detailArticleId}
        scopeChecking={detailChecking}
        list={noList}
        onstep={() => {}}
        standalone
        onmenu={openSidebarFromArticle}
        onviewchange={rememberPosition}
      />
    {/key}
  {:else if listing === null}
    <div class="page">
      <div class="bar">{pageTitle}</div>
      <!-- 購読の管理、Manage semantic tags、Dashboard、System、設定は、開いたときに読み込む（docs/decisions/performance.md の 1） -->
      {#if router.view.kind === "manage"}
        {#key reader.user?.id}
          <LazyPage load={() => import("./Manage.svelte")} />
        {/key}
      {:else if router.view.kind === "manageTags"}
        {#key reader.user?.id}
          <LazyPage load={() => import("./ManageTags.svelte")} />
        {/key}
      {:else if router.view.kind === "dashboard"}
        {#key reader.user?.id}
          <LazyPage load={() => import("./Dashboard.svelte")} />
        {/key}
      {:else if router.view.kind === "system"}
        <!-- 管理者への知らせを押したら、開き直したときと同じ状態から始める（push-receive.md の 7） -->
        {#key `${reader.user?.id}:${router.systemNotified}`}
          <LazyPage load={() => import("./System.svelte")} />
        {/key}
      {:else if router.view.kind === "add"}
        {#key reader.user?.id}
          <Add />
        {/key}
      {:else}
        <LazyPage load={() => import("./Settings.svelte")} />
      {/if}
    </div>
  {:else}
    <ArticleList
      bind:this={listView}
      {list}
      title={listing.title}
      kind={listing.kind}
      unread={listing.scope === null && listing.kind !== "tag" ? null : listing.unread}
      markAll={listing.scope !== null}
      onmarkall={askMarkAll}
      search={listing.kind === "search" ? router.searchQuery : null}
      onsearch={(query) => router.setSearchQuery(query)}
      {options}
      onoption={(patch) => prefs.setViewOptions(viewKey, patch)}
      {next}
      {progress}
      onprogress={() => (progressOpen = true)}
    />
    {#key reader.user?.id}
      <ArticleView
        bind:this={articleView}
        articleId={detailArticleId}
        scopeChecking={detailChecking}
        {list}
        onstep={step}
        onmenu={openSidebarFromArticle}
        onpeek={peek}
        onviewchange={rememberPosition}
      />
    {/key}
  {/if}

  <!--
    狭い画面の下のバー。一覧の画面でだけ出す（記事の画面では、同じ場所に記事の操作が入る）。
    広い画面では、左のメニューを出したままにするので出さない
  -->
  <nav class="tabs" aria-label="Main">
    <button
      type="button"
      class="tab"
      aria-label="Menu"
      aria-expanded={menuOpen}
      onclick={() => (menuOpen = !menuOpen)}
    >
      <Icon name="menu" />
      <span>Menu</span>
    </button>
    {#each TABS as tab (tab.href)}
      <a
        class="tab"
        href={tab.href}
        aria-current={currentTab === tab.href ? "page" : undefined}
        onclick={(e) => onTab(e, tab.href)}
      >
        <Icon name={tab.icon} filled={tab.icon === "bookmark" && currentTab === tab.href} />
        <span>{tab.label}</span>
      </a>
    {/each}
  </nav>
</div>

<ShortcutHelp bind:open={helpOpen} />

<Dialog bind:open={progressOpen} title="Progress">
  {#if progress !== null}
    <dl class="stats">
      <div>
        <dt>「{progress.title}」で読んだ記事</dt>
        <dd>{progress.done} 件</dd>
      </div>
      <div>
        <dt>「{progress.title}」に残っている未読</dt>
        <dd>{progress.remaining} 件</dd>
      </div>
      <div>
        <dt>今日読んだ記事</dt>
        <dd>{reader.readToday} 件</dd>
      </div>
      <div>
        <dt>未読の合計</dt>
        <dd>{reader.unread.total} 件</dd>
      </div>
    </dl>
  {/if}
</Dialog>

<Dialog bind:open={confirmOpen} title="Mark as read">
  <p class="confirm">
    「{listing?.title}」の未読 {listing?.unread ?? 0} 件のうち、どれを既読にしますか。
    {#if (listing?.unread ?? 0) > UNDO_LIMIT}
      {UNDO_LIMIT}
      件を超えると、取り消せません。
    {/if}
  </p>
  <div class="choices">
    <!-- svelte-ignore a11y_autofocus -->
    <!-- biome-ignore lint/a11y/noAutofocus: 確かめの窓（dialog）の中で、Enter でそのまま進めるようにする -->
    <button type="button" class="primary" autofocus onclick={() => markAll()}>
      Mark all as read
    </button>
    <button type="button" onclick={() => markAll({ publishedBefore: Date.now() - DAY })}>
      Older than 1 day
    </button>
    <button type="button" onclick={() => markAll({ publishedBefore: Date.now() - 7 * DAY })}>
      Older than 1 week
    </button>
    <button type="button" class="link" onclick={() => (confirmOpen = false)}>Cancel</button>
  </div>
</Dialog>

{#if toast !== null}
  <div class="toast" class:leaving={toastLeaving} role="status">
    <span>{toast.message}</span>
    {#if toast.undo !== null}
      <button type="button" onclick={undoMarkAll}>Undo</button>
    {/if}
  </div>
{/if}

<style>
  .reader {
    display: grid;
    grid-template-columns: var(--sidebar-width, 17rem) clamp(20rem, 30vw, 27rem) minmax(0, 1fr);
    height: 100dvh;
  }

  @media (width > 56rem) {
    .reader.sidebar-collapsed {
      --sidebar-width: 4rem;
    }
  }

  .reader > :global(*) {
    min-height: 0;
  }

  .reader.managing {
    grid-template-columns: var(--sidebar-width, 17rem) minmax(0, 1fr);
  }

  .page {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .page > :global(main) {
    flex: 1;
    min-height: 0;
  }

  .tabs,
  .bar,
  .scrim {
    display: none;
  }

  .stats {
    margin: 0;
  }

  .stats div {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.5rem 0;
    border-bottom: 1px solid var(--border);
  }

  .stats dt {
    color: var(--muted);
  }

  .stats dd {
    flex: none;
    margin: 0;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .confirm {
    margin: 0 0 1.25rem;
  }

  .choices {
    display: grid;
    gap: 0.5rem;
  }

  .choices button {
    padding-block: 0.6rem;
  }

  .choices .link {
    justify-self: center;
    padding-block: 0.25rem;
  }

  /* 画面の下に少しの間出す知らせ（取り消し） */
  .toast {
    position: fixed;
    right: 1rem;
    bottom: calc(1rem + env(safe-area-inset-bottom, 0px));
    left: 1rem;
    z-index: 4;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: fit-content;
    max-width: calc(100vw - 2rem);
    margin-inline: auto;
    padding: 0.625rem 0.75rem 0.625rem 1rem;
    border-radius: var(--radius);
    background: var(--text);
    color: var(--background);
    font-size: 0.9375rem;
    box-shadow: var(--shadow);
    animation: toast-in 0.2s ease-out;
    transition:
      opacity 0.2s ease-in,
      transform 0.2s ease-in;
  }

  /* 下から入れ、薄くしてから消す */
  @keyframes toast-in {
    from {
      opacity: 0;
      transform: translateY(0.75rem);
    }
  }

  .toast.leaving {
    opacity: 0;
    transform: translateY(0.75rem);
    pointer-events: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .toast {
      animation: none;
      transition: none;
    }
  }

  .toast button {
    flex: none;
    border-color: transparent;
    background: none;
    color: inherit;
    font-weight: 700;
    text-decoration: underline;
  }

  .toast button:hover:not(:disabled) {
    background: none;
    opacity: 0.8;
  }

  /* 狭い画面では、一覧か記事のどちらかだけを出し、メニューは左から重ねて開く */
  @media (max-width: 56rem) {
    .reader,
    .reader.managing {
      grid-template-columns: minmax(0, 1fr);
    }

    /*
     * ページ全体をスクロールする（docs/decisions/ui.md の 6）。高さを画面に固定せず、中身の分だけ
     * 伸ばす。一覧（か、購読の管理・設定）の下のバーは、画面の下に貼り付け、その分を空けておく。
     * 記事の画面では出さない（同じ場所に、記事の操作が入る）
     */
    .reader {
      --tabs-height: calc(3.5rem + env(safe-area-inset-bottom, 0px));
      grid-template-rows: auto;
      height: auto;
      min-height: 100dvh;
    }

    .reader:not(.reading) {
      padding-bottom: var(--tabs-height);
    }

    .reader:not(.reading) > .tabs,
    .reader.peeking > .tabs {
      position: fixed;
      right: 0;
      bottom: 0;
      left: 0;
      z-index: 1;
      display: flex;
      height: var(--tabs-height);
      padding-bottom: env(safe-area-inset-bottom, 0px);
      border-top: 1px solid var(--border);
      background: var(--background);
    }

    .tab {
      display: grid;
      flex: 1 1 0;
      justify-items: center;
      gap: 0.125rem;
      min-width: 0;
      padding: 0.5rem 0.125rem 0.375rem;
      border: 0;
      border-radius: 0;
      background: none;
      color: var(--muted);
      font: inherit;
      font-size: 0.6875rem;
      line-height: 1.2;
      text-decoration: none;
    }

    .tab :global(.icon) {
      width: 1.5rem;
      height: 1.5rem;
    }

    .tab span {
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .tab[aria-current="page"],
    .tab[aria-expanded="true"] {
      color: var(--accent);
      font-weight: 600;
    }

    /* 知らせは、下のバー（記事の画面では、記事の操作）の上に出す */
    .toast {
      bottom: calc(4.5rem + env(safe-area-inset-bottom, 0px));
    }

    .bar {
      position: sticky;
      top: 0;
      z-index: 1;
      background: var(--background);
      display: flex;
      align-items: center;
      gap: 0.25rem;
      min-height: 3.25rem;
      padding: 0.5rem 1rem;
      border-bottom: 1px solid var(--border);
      font-weight: 600;
    }

    .reader > :global(.sidebar) {
      position: fixed;
      inset: 0 auto 0 0;
      z-index: 3;
      width: min(19rem, 86vw);
      box-shadow: var(--shadow);
      visibility: hidden;
      transform: translateX(-100%);
      transition:
        transform 0.18s ease-out,
        visibility 0.18s;
    }

    .reader.menu-open > :global(.sidebar) {
      visibility: visible;
      transform: none;
    }

    /* メニューの後ろを暗くする。メニューと同じ速さで、暗くして・明るくする */
    .reader > .scrim {
      display: block;
      position: fixed;
      inset: 0;
      z-index: 2;
      padding: 0;
      border: 0;
      border-radius: 0;
      background: var(--scrim);
      visibility: hidden;
      opacity: 0;
      transition:
        opacity 0.18s ease-out,
        visibility 0.18s;
    }

    .reader.menu-open > .scrim {
      visibility: visible;
      opacity: 1;
    }

    @media (prefers-reduced-motion: reduce) {
      .reader > :global(.sidebar),
      .reader > .scrim {
        transition: none;
      }
    }

    .reader.reading > :global(.article-list) {
      display: none;
    }

    .reader:not(.reading) > :global(.article-view) {
      display: none;
    }

    /* 記事を横に動かしても、ページは横に動かない（はみ出した分を切り取る） */
    .reader {
      overflow-x: clip;
    }

    /*
     * スワイプで戻る間、記事の後ろに一覧を見せる。一覧は画面に固定し、欄の中を、記事を開く前の
     * 位置まで動かしておく（下のバーの分も、ページと同じに空ける）。触れても何も起きない
     */
    .reader.reading.peeking > :global(.article-list) {
      display: flex;
      position: fixed;
      inset: 0;
      z-index: 0;
      overflow: hidden;
      padding-bottom: var(--tabs-height);
      pointer-events: none;
    }

    .reader.reading.peeking > :global(.article-view) {
      position: relative;
      z-index: 2;
    }

    /* 記事から（戻るボタンや Esc で）一覧に戻ったときに、一覧を左から入れる */
    .reader.returning:not(.reading) > :global(.article-list) {
      animation: list-in 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
    }

    @keyframes list-in {
      from {
        opacity: 0;
        transform: translateX(-8%);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .reader.returning:not(.reading) > :global(.article-list) {
        animation: none;
      }
    }
  }
</style>
