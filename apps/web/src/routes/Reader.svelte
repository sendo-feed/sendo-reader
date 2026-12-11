<script lang="ts">
  import { tick } from "svelte";
  import ArticleList from "../components/ArticleList.svelte";
  import ArticleView from "../components/ArticleView.svelte";
  import Dialog from "../components/Dialog.svelte";
  import Icon, { type IconName } from "../components/Icon.svelte";
  import LazyPage from "../components/LazyPage.svelte";
  import ShortcutHelp from "../components/ShortcutHelp.svelte";
  import Sidebar from "../components/Sidebar.svelte";
  import { useReader } from "../lib/context";
  import { reducedMotion } from "../lib/layout.svelte";
  import { prefs } from "../lib/prefs.svelte";
  import { ArticleScope } from "../lib/reader/article-scope.svelte";
  import { MarkAll, UNDO_LIMIT } from "../lib/reader/mark-all.svelte";
  import { ReaderList } from "../lib/reader/reader-list.svelte";
  import { readerPageTitle } from "../lib/reader/reader-listing";
  import { ReaderMoves } from "../lib/reader/reader-moves.svelte";
  import { type ShortcutActions, ShortcutKeys } from "../lib/reader/shortcuts";
  import { Toast } from "../lib/reader/toast.svelte";
  import { handleLink, isPlainClick, router, type View, viewHref } from "../lib/router.svelte";
  import Add from "./Add.svelte";

  const reader = useReader();

  /** 狭い画面で、左のメニューを開いている */
  let menuOpen = $state(false);
  let sidebar = $state<Sidebar>();

  async function openSidebarFromArticle() {
    menuOpen = true;
    await tick();
    await sidebar?.focusAfterOpening(() => menuOpen);
  }
  let helpOpen = $state(false);
  let progressOpen = $state(false);
  let articleView = $state<ArticleView>();
  let listView = $state<ArticleList>();

  const toast = new Toast(reducedMotion);
  // 開いた記事と一覧が、選んでいるワークスペースの範囲に入っているか（lib/reader/article-scope.svelte.ts）
  const scope = new ArticleScope(reader, router, (message) => toast.show(message));
  scope.connect();

  // 別の画面に移ったら、メニューを閉じる
  $effect(() => {
    void router.url;
    menuOpen = false;
  });

  scope.connectTags();

  // 開いている一覧の範囲と位置（覚える、戻す、core に知らせる。lib/reader/reader-list.svelte.ts）
  const place = new ReaderList(reader, {
    listView: () => listView,
    articleView: () => articleView,
  });
  place.connect();
  const list = place.list;
  const listing = $derived(place.listing);
  const progress = $derived(place.progress);

  /** 狭い画面の下のバーに並べる行き先（メニューのボタンのあとに、この順で並べる） */
  const TABS: { href: string; label: string; icon: IconName }[] = [
    { href: "/starred", label: "Saved", icon: "bookmark" },
    { href: "/", label: "All", icon: "inbox" },
    { href: "/manage", label: "Add", icon: "plus" },
    { href: "/search", label: "Search", icon: "search" },
  ];

  /** 下のバーで、いまいる場所として示すもの（フィードやフォルダの一覧は、どれでもない） */
  const currentTab = $derived(TABS.find((tab) => tab.href === viewHref(router.view))?.href ?? null);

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

  /** Dashboard から開いた、一覧を持たない記事の画面（docs/decisions/dashboard.md の 6） */
  const dashboardArticle = $derived(router.view.kind === "dashboard" && router.articleId !== null);
  const pageTitle = $derived(readerPageTitle(listing, router.view));

  // タブの名前に、未読の数を出す
  $effect(() => {
    const count = reader.unread.total;
    document.title = `${count > 0 ? `(${count}) ` : ""}${pageTitle} - Sendo`;
  });

  // まとめて既読と、その取り消し（lib/reader/mark-all.svelte.ts）
  const marks = new MarkAll(
    reader,
    {
      listing: () => listing,
      queryKey: () => place.queryKey,
      generation: () => list.generation,
      reload: () => listView?.reload(),
    },
    toast,
  );
  marks.connect();
  const DAY = 86_400_000;

  function go(view: View) {
    router.navigate(viewHref(view));
  }

  // 記事とフィードの間の移動（lib/reader/reader-moves.svelte.ts）
  const moves = new ReaderMoves(reader, list, {
    articleId: () => router.articleId,
    view: () => router.view,
    openArticle: (id) => router.openArticle(id),
    go,
    article: () => articleView,
    openWindow: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
  });
  /** 一覧の終わりに出す、次へ進むボタン */
  const next = $derived(moves.next(listing, (range, reload) => marks.run(range, reload)));

  /** キーボードの操作。キーと、どの画面で使えるかは lib/reader/shortcuts.ts の表 */
  const shortcutKeys = new ShortcutKeys();
  const shortcutActions: ShortcutActions = {
    openNext: () => void moves.step(1),
    openPrevious: () => void moves.step(-1),
    selectNext: () => void moves.step(1, false),
    selectPrevious: () => void moves.step(-1, false),
    openSelected: () => {
      if (list.cursorId !== null) router.openArticle(list.cursorId);
    },
    close: () => {
      if (menuOpen) menuOpen = false;
      else router.openArticle(null);
    },
    toggleRead: () => moves.toggle("readAt"),
    toggleSaved: () => moves.toggle("starredAt"),
    openOriginal: () => moves.openOriginal(),
    toggleTranslation: () => {
      if (router.articleId !== null) articleView?.toggleTranslation();
    },
    markAllRead: () => marks.ask(),
    goAll: () => go({ kind: "all" }),
    goRecentlyRead: () => go({ kind: "recentlyRead" }),
    goSaved: () => go({ kind: "starred" }),
    nextUnreadFeed: () => moves.stepFeed(1),
    previousUnreadFeed: () => moves.stepFeed(-1),
    search: () => go({ kind: "search" }),
    goManage: () => go({ kind: "manage" }),
    syncNow: () => moves.syncNow(),
    showShortcuts: () => (helpOpen = true),
  };

  function onKeydown(event: KeyboardEvent) {
    if (
      reader.workspaceIds !== undefined &&
      (!reader.workspaceDataReady || (router.articleId !== null && scope.checking))
    )
      return;
    shortcutKeys.handle(event, { list: listing !== null, dashboardArticle }, shortcutActions);
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div
  class="reader"
  class:managing={listing === null}
  class:reading={scope.articleId !== null}
  class:menu-open={menuOpen}
  class:sidebar-collapsed={prefs.value.sidebarCollapsed}
  class:peeking={place.peeking}
  class:returning={place.returning}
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
        articleId={scope.articleId}
        scopeChecking={scope.checking}
        list={place.noList}
        onstep={() => {}}
        standalone
        onmenu={openSidebarFromArticle}
        onviewchange={() => place.remember()}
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
      onmarkall={() => marks.ask()}
      search={listing.kind === "search" ? router.searchQuery : null}
      onsearch={(query) => router.setSearchQuery(query)}
      options={place.options}
      onoption={(patch) => prefs.setViewOptions(place.viewKey, patch)}
      {next}
      {progress}
      onprogress={() => (progressOpen = true)}
    />
    {#key reader.user?.id}
      <ArticleView
        bind:this={articleView}
        articleId={scope.articleId}
        scopeChecking={scope.checking}
        {list}
        onstep={(delta) => moves.step(delta)}
        onmenu={openSidebarFromArticle}
        onpeek={(on) => place.peek(on)}
        onviewchange={() => place.remember()}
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

<Dialog bind:open={marks.confirmOpen} title="Mark as read">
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
    <button type="button" class="primary" autofocus onclick={() => marks.run()}>
      Mark all as read
    </button>
    <button type="button" onclick={() => marks.run({ publishedBefore: Date.now() - DAY })}>
      Older than 1 day
    </button>
    <button type="button" onclick={() => marks.run({ publishedBefore: Date.now() - 7 * DAY })}>
      Older than 1 week
    </button>
    <button type="button" class="link" onclick={() => (marks.confirmOpen = false)}>Cancel</button>
  </div>
</Dialog>

{#if toast.current !== null}
  <div class="toast" class:leaving={toast.leaving} role="status">
    <span>{toast.current.message}</span>
    {#if toast.current.undo !== null}
      <button type="button" onclick={() => marks.undo()}>Undo</button>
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
