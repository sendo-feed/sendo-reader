<script lang="ts">
  import { type Feed, feedName } from "@sendo-reader/core";
  import { untrack } from "svelte";
  import { account } from "../lib/account";
  import { AdminEntry, showsAdminEntry } from "../lib/admin-entry.svelte";
  import { useReader } from "../lib/context";
  import { type DashboardScope, resolveScope, scopeKey } from "../lib/dashboard-scope";
  import { issuesMarkLabel } from "../lib/issues-mark.svelte";
  import type { ListProgress } from "../lib/list.svelte";
  import { prefs } from "../lib/prefs.svelte";
  import { handleLink, router, type View, viewHref } from "../lib/router.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import RemoteImage from "./RemoteImage.svelte";
  import SyncStatus from "./SyncStatus.svelte";
  import WorkspaceSelector from "./WorkspaceSelector.svelte";

  let {
    onhelp,
    progress,
    onprogress,
  }: {
    onhelp: () => void;
    /** 開いている一覧の進み具合（一覧を開いていなければ null） */
    progress: ListProgress | null;
    onprogress: () => void;
  } = $props();

  const reader = useReader();
  let nav = $state<HTMLElement>();

  /**
   * System の画面の入口（docs/decisions/system.md の 1）。起動したとき、手元のユーザーが替わったとき、画面が
   * 前に出たときに、sendo に管理者かを聞き、管理者にだけ出す。サイドバーは答えを待たずに出す
   */
  // 手元のユーザーの ID が替わったときだけ聞き直す（同期の様子が届くたびに、ユーザーの値は置き直される）
  const userId = $derived(reader.user?.id ?? null);
  // sendo のセッションのユーザーが手元のユーザーと違えば（別のタブでログインし直したなど）、出さない
  const adminEntry = new AdminEntry(async (signal) =>
    showsAdminEntry(await account.meAdmin(signal), userId),
  );
  $effect(() => {
    if (userId === null) return;
    return adminEntry.start();
  });

  /**
   * Dashboard の入口の印（docs/decisions/dashboard-issues.md の 7）。読む時機をここで知らせ、印は答えを待たずに
   * 足す。範囲は Dashboard と同じ（同期で手元の一覧を読み直している間は前の範囲のまま）
   */
  const issuesMark = reader.issuesMark;
  let markScope = $state.raw<DashboardScope | null>(null);
  /** markScope を決めたときのユーザー。替わったら、前のユーザーの範囲を keep で残さない */
  let markScopeUser: string | null = null;
  $effect(() => {
    const user = userId;
    const next = resolveScope({
      selected: reader.workspaceIds,
      inherited: reader.workspaceSelectionInherited,
      ready: reader.workspaceDataReady,
      workspaces: reader.workspaces,
    });
    untrack(() => {
      const resolved = next === "keep" ? (markScopeUser === user ? markScope : null) : next;
      markScopeUser = user;
      if (scopeKey(resolved) !== scopeKey(markScope)) markScope = resolved;
    });
  });
  // 範囲かユーザーが替わったら、印を消して読み直す。読まない範囲（0 件選択など）では、印を出さない
  $effect(() => {
    const current = markScope;
    const user = userId;
    untrack(() =>
      issuesMark.setRequest(
        user !== null && current !== null && (current.kind === "all" || current.kind === "ids")
          ? { key: JSON.stringify([user, scopeKey(current)]), userId: user, scope: current }
          : null,
      ),
    );
  });
  // 購読を移す操作かやめる操作が残っている間は読まず、送り終えたら読む（Dashboard と同じ確かめ方）
  let markPendingCheck = 0;
  $effect(() => {
    void reader.articlesVersion;
    void reader.status?.pending;
    void reader.status?.syncing;
    if (userId === null) return;
    const check = ++markPendingCheck;
    reader.client.hasPendingScopeChanges().then(
      (pending) => {
        if (check === markPendingCheck) issuesMark.setPending(pending);
      },
      () => {
        // 確かめられない（版の違うタブなど）ときは、読む（読めなければ印を出さない）
        if (check === markPendingCheck) issuesMark.setPending(false);
      },
    );
  });
  // 画面が前に戻ったとき（前に読み始めてから 15 分以上たっていれば読む）。online と一定の間隔では読まない
  $effect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") issuesMark.visible();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  });
  // ログアウトとユーザーの切り替えで、手元を消したら印も消す
  $effect(() => reader.client.onCleared(() => issuesMark.discard()));
  const mark = $derived(issuesMark.mark);

  export async function focusAfterOpening(isOpen: () => boolean) {
    const element = nav;
    if (element === undefined) return;
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
    if (isOpen()) element.focus({ preventScroll: true });
  }

  const currentHref = $derived(viewHref(router.view));

  function unreadOf(feed: Feed): number {
    return reader.unread.feeds.get(feed.id) ?? 0;
  }

  /** 未読のないフィードを隠しているときも、開いているフィードは出す */
  function visible(feed: Feed): boolean {
    if (!prefs.value.hideReadFeeds || unreadOf(feed) > 0) return true;
    return currentHref === viewHref({ kind: "feed", id: feed.id });
  }

  const groups = $derived(
    reader.folders
      .map((folder) => ({
        folder,
        feeds: reader.feeds.filter((feed) => feed.folderId === folder.id && visible(feed)),
        unread: reader.unread.folders.get(folder.id) ?? 0,
      }))
      .filter(
        (group) =>
          !prefs.value.hideReadFeeds ||
          group.unread > 0 ||
          group.feeds.length > 0 ||
          currentHref === viewHref({ kind: "folder", id: group.folder.id }),
      ),
  );
  const loose = $derived(reader.feeds.filter((feed) => feed.folderId === null && visible(feed)));

  /**
   * タグの箱（docs/decisions/tags.md の 6・7）。範囲を選んでいる間は、範囲の内の記事に付いている
   * タグだけを出す（開いているタグでも、範囲の外なら出さない）
   */
  const scopedTags = $derived(
    reader.tags
      .map((tag) => ({ tag, count: reader.tagCounts.get(tag.id) }))
      .filter(({ count }) => reader.workspaceIds === undefined || (count?.total ?? 0) > 0),
  );
  /** 未読のないタグは、Unread tags only に合わせて隠す（開いているタグは出す） */
  const tagBoxes = $derived(
    scopedTags.filter(({ tag, count }) => {
      if (!prefs.value.hideReadTags || (count?.unread ?? 0) > 0) return true;
      return currentHref === viewHref({ kind: "tag", id: tag.id });
    }),
  );

  /** フィードの頭文字の丸に付ける色。フィードごとに決まった色にする（アイコンの画像は出さない） */
  function hueOf(id: string): number {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (Math.imul(hash, 31) + id.charCodeAt(i)) >>> 0;
    // 似た ID（末尾だけ違う）でも色が離れるように、かき混ぜる
    return (Math.imul(hash, 2654435761) >>> 0) % 360;
  }

  function initialOf(feed: Feed): string {
    const [first] = (
      feed.displayName ??
      feed.title ??
      new URL(feed.url, location.href).hostname
    ).trim();
    return (first ?? "?").toUpperCase();
  }

  function signOut() {
    void reader.signOut();
  }
</script>

{#snippet item(view: View, label: string, count: number, icon: IconName | null)}
  {@const href = viewHref(view)}
  <a
    {href}
    title={count > 0 ? `${label} (${count} unread)` : label}
    class:quiet={(view.kind === "folder" || view.kind === "tag") && count === 0}
    aria-current={currentHref === href ? "page" : undefined}
    onclick={(e) => handleLink(e, href)}
  >
    {#if icon !== null}
      <Icon name={icon} />
    {:else}
      <span class="folder-icon"><Icon name="folder" /></span>
    {/if}
    <span class="name">{label}</span>
    {#if count > 0}
      <span class="count">{count}</span>
    {/if}
  </a>
{/snippet}

<!-- Tags ／ Feeds の見出しを畳む矢印（docs/decisions/tags.md の 6）。押せる幅を取るため、名前も含める -->
{#snippet sectionToggle(label: string, collapsed: boolean, toggle: () => void)}
  <button
    type="button"
    class="section-toggle"
    aria-expanded={!collapsed}
    aria-label={`${collapsed ? "Expand" : "Collapse"} ${label}`}
    title={`${collapsed ? "Expand" : "Collapse"} ${label}`}
    onclick={toggle}
  >
    <Icon name={collapsed ? "chevronRight" : "chevronDown"} />
    <span class="label">{label}</span>
  </button>
{/snippet}

{#snippet feedItem(feed: Feed)}
  {@const href = viewHref({ kind: "feed", id: feed.id })}
  {@const count = unreadOf(feed)}
  {@const label = feedName(feed)}
  <li>
    <a
      {href}
      title={count > 0 ? `${label} (${count} unread)` : label}
      class:quiet={count === 0}
      aria-current={currentHref === href ? "page" : undefined}
      onclick={(e) => handleLink(e, href)}
    >
      <span class="avatar" style:--hue={hueOf(feed.id)} aria-hidden="true">
        <RemoteImage src={feed.iconUrl}>
          {#snippet fallback()}
            {initialOf(feed)}
          {/snippet}
        </RemoteImage>
      </span>
      <span class="name">{label}</span>
      {#if count > 0}
        <span class="count">{count}</span>
      {/if}
    </a>
  </li>
{/snippet}

<nav
  class="sidebar"
  class:compact={prefs.value.sidebarCollapsed}
  aria-label="Feeds"
  bind:this={nav}
  tabindex="-1"
>
  <div class="brand">
    <span class="logo">Sendo</span>
    <button
      type="button"
      class="icon-button sidebar-toggle"
      aria-label={prefs.value.sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
      title={prefs.value.sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
      aria-expanded={!prefs.value.sidebarCollapsed}
      onclick={() => prefs.set({ sidebarCollapsed: !prefs.value.sidebarCollapsed })}
    >
      <Icon name={prefs.value.sidebarCollapsed ? "panelRight" : "panelLeft"} />
    </button>
    <a
      class="add"
      href="/manage"
      title="Add feed"
      aria-label="Add feed"
      onclick={(e) => handleLink(e, "/manage")}
    >
      <Icon name="plus" />
    </a>
  </div>

  <button
    type="button"
    class="today"
    disabled={progress === null}
    aria-label={progress === null
      ? `${reader.unread.total} unread`
      : `${reader.unread.total} unread. Progress ${progress.percent}%`}
    title="Progress"
    onclick={onprogress}
  >
    {#if progress !== null}
      <svg class="gauge" viewBox="0 0 36 36" aria-hidden="true">
        <circle class="track" cx="18" cy="18" r="15.9155" />
        {#if progress.percent > 0}
          <circle
            class="bar"
            cx="18"
            cy="18"
            r="15.9155"
            stroke-dasharray={`${progress.percent} 100`}
          />
        {/if}
      </svg>
      <span class="percent">{progress.percent}<small>%</small></span>
    {:else}
      <span class="progress-icon"><Icon name="inbox" /></span>
    {/if}
    <span class="numbers">
      <strong>{reader.unread.total}</strong>
      <span>unread</span>
      {#if progress !== null}
        <span class="done">
          {progress.remaining === 0 && progress.done === 0
            ? "この一覧に未読はありません"
            : `この一覧で ${progress.done} 件読みました`}
        </span>
      {/if}
    </span>
  </button>

  <div class="scroll">
    {#if reader.workspacesAvailable || reader.workspaceIds !== undefined}
      <WorkspaceSelector compact={prefs.value.sidebarCollapsed} />
    {/if}
    <div class="views">
      {@render item({ kind: "all" }, "All", reader.unread.total, "inbox")}
      {@render item({ kind: "recentlyRead" }, "Recently Read", 0, "history")}
      {@render item({ kind: "starred" }, "Saved", 0, "bookmark")}
      {@render item({ kind: "search" }, "Search", 0, "search")}
    </div>

    <!-- 出せるタグがあれば、どれも未読がなくて隠れても、切り替えを戻せるように見出しは出す -->
    {#if scopedTags.length > 0}
      <div class="heading">
        {@render sectionToggle("Tags", prefs.value.tagsCollapsed, () =>
          prefs.set({ tagsCollapsed: !prefs.value.tagsCollapsed }),
        )}
        <button
          type="button"
          class="icon-button"
          aria-pressed={prefs.value.hideReadTags}
          aria-label="Unread tags only"
          title="Unread tags only"
          onclick={() => prefs.set({ hideReadTags: !prefs.value.hideReadTags })}
        >
          <Icon name="filter" />
        </button>
      </div>
      {#if prefs.value.tagsCollapsed}
        <!-- 畳んでいる間は、開いているタグの箱も出さない -->
      {:else if tagBoxes.length > 0}
        <div class="tags">
          {#each tagBoxes as { tag, count } (tag.id)}
            {@render item({ kind: "tag", id: tag.id }, tag.name, count?.unread ?? 0, "tag")}
          {/each}
        </div>
      {:else}
        <p class="empty">未読のあるタグはありません。</p>
      {/if}
    {/if}

    <div class="heading">
      {@render sectionToggle("Feeds", prefs.value.feedsCollapsed, () =>
        prefs.set({ feedsCollapsed: !prefs.value.feedsCollapsed }),
      )}
      <button
        type="button"
        class="icon-button"
        aria-pressed={prefs.value.hideReadFeeds}
        aria-label="Unread feeds only"
        title="Unread feeds only"
        onclick={() => prefs.set({ hideReadFeeds: !prefs.value.hideReadFeeds })}
      >
        <Icon name="filter" />
      </button>
    </div>

    <!-- 畳んでいる間は、開いているフィードと、フィードがないときの案内も出さない -->
    {#if !prefs.value.feedsCollapsed}
      {#each groups as { folder, feeds, unread } (folder.id)}
        {@const collapsed = prefs.isCollapsed(folder.id)}
        <section>
          <div class="folder">
            <button
              type="button"
              class="toggle"
              aria-expanded={!collapsed}
              aria-label={`${collapsed ? "Expand" : "Collapse"} ${folder.name}`}
              onclick={() => prefs.toggleCollapsed(folder.id)}
            >
              <Icon name={collapsed ? "chevronRight" : "chevronDown"} />
            </button>
            {@render item({ kind: "folder", id: folder.id }, folder.name, unread, null)}
          </div>
          {#if !collapsed && feeds.length > 0}
            <ul>
              {#each feeds as feed (feed.id)}
                {@render feedItem(feed)}
              {/each}
            </ul>
          {/if}
        </section>
      {/each}

      {#if loose.length > 0}
        <ul class="loose">
          {#each loose as feed (feed.id)}
            {@render feedItem(feed)}
          {/each}
        </ul>
      {/if}

      {#if reader.feeds.length === 0}
        <p class="empty">
          購読しているフィードはまだありません。
          <a href="/manage" onclick={(e) => handleLink(e, "/manage")}>Add feed</a>
        </p>
      {:else if groups.length === 0 && loose.length === 0}
        <p class="empty">未読のあるフィードはありません。</p>
      {/if}
    {/if}
  </div>

  <footer>
    <SyncStatus compact={prefs.value.sidebarCollapsed} />
    <!-- data-admin-entry：管理者かを聞いている途中か、答えを受け取ったか（入口を出さないことを確かめるのに使う） -->
    <div class="links" data-admin-entry={adminEntry.status}>
      {@render item({ kind: "manage" }, "Manage feeds", 0, "rss")}
      {@render item({ kind: "manageTags" }, "Manage semantic tags", 0, "tag")}
      <!-- 読書のふり返り。すべての利用者に出す（docs/decisions/dashboard.md の 1） -->
      <!-- 対処の要る問題（危険と注意の指標）があれば、その数を印にする（docs/decisions/dashboard-issues.md の 7） -->
      <a
        href="/dashboard"
        title={issuesMarkLabel(mark)}
        aria-label={mark === null ? undefined : issuesMarkLabel(mark)}
        aria-current={currentHref === "/dashboard" ? "page" : undefined}
        data-issues-mark={mark?.count ?? 0}
        onclick={(e) => handleLink(e, "/dashboard")}
      >
        <Icon name="chart" />
        <span class="name">Dashboard</span>
        {#if mark !== null}
          <span
            class="issues-mark"
            class:danger={mark.tone === "danger"}
            class:warning={mark.tone === "warning"}
            >{mark.count}</span
          >
        {/if}
      </a>
      {#if adminEntry.visible}
        <!-- セルフホストした Sendo の管理者だけに出す入口。Admin のラベルで、ほかの入口と見分ける -->
        <a
          href="/system"
          class="admin"
          title="System（Sendo の管理者だけに出ています）"
          aria-current={currentHref === "/system" ? "page" : undefined}
          onclick={(e) => handleLink(e, "/system")}
        >
          <Icon name="layers" />
          <span class="name">System</span>
          <span class="badge">Admin</span>
        </a>
      {/if}
      {@render item({ kind: "settings" }, "Settings", 0, "sliders")}
    </div>
    <div class="account">
      {#if reader.user !== null}
        <span class="user" title={reader.user.email}>{reader.user.email}</span>
      {/if}
      <button
        type="button"
        class="icon-button"
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts (?)"
        onclick={onhelp}
      >
        <Icon name="keyboard" />
      </button>
      <button
        type="button"
        class="icon-button"
        aria-label="Sign out"
        title="Sign out"
        onclick={signOut}
      >
        <Icon name="logout" />
      </button>
    </div>
  </footer>
</nav>

<style>
  .sidebar {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--border);
    background: var(--surface);
    font-size: 0.9375rem;
  }

  .sidebar-toggle,
  .folder-icon,
  .progress-icon {
    display: none;
  }

  .brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.75rem 0.75rem 0.5rem 1rem;
  }

  .logo {
    font-size: 1.125rem;
    font-weight: 700;
    margin-right: auto;
    letter-spacing: 0.02em;
    color: var(--accent);
  }

  .brand .add {
    flex: none;
    width: 2.25rem;
    height: 2.25rem;
    padding: 0;
    justify-content: center;
    color: var(--muted);
  }

  /* 未読の数と、今日の進み具合の輪 */
  .today {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0 0.5rem 0.75rem;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--raised);
    text-align: start;
  }

  .today:disabled {
    opacity: 1;
  }

  .gauge {
    flex: none;
    width: 3rem;
    height: 3rem;
    transform: rotate(-90deg);
    fill: none;
    stroke-width: 3.5;
  }

  .track {
    stroke: var(--hover);
  }

  .bar {
    stroke: var(--accent);
    stroke-linecap: round;
    transition: stroke-dasharray 0.3s ease-out;
  }

  .percent {
    position: absolute;
    left: 0.75rem;
    width: 3rem;
    font-size: 0.75rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }

  .percent small {
    font-size: 0.5625rem;
  }

  .numbers {
    min-width: 0;
    color: var(--muted);
    font-size: 0.8125rem;
    line-height: 1.35;
  }

  .numbers strong {
    color: var(--text);
    font-size: 1.375rem;
    font-variant-numeric: tabular-nums;
    line-height: 1.1;
  }

  .done {
    display: block;
    font-size: 0.75rem;
  }

  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* 端まで動かしても、うしろのページを動かさない（狭い画面では、メニューの下に一覧がある） */
    overscroll-behavior: contain;
    padding: 0 0.5rem 0.75rem;
  }

  .heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 1.75rem;
    margin-top: 0.75rem;
    padding-left: 0.5rem;
    color: var(--faint);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.06em;
  }

  .heading .icon-button {
    width: 1.75rem;
    height: 1.75rem;
  }

  .section-toggle {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 1.75rem;
    margin-left: -0.5rem;
    padding: 0 0.5rem 0 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
  }

  .section-toggle :global(svg) {
    flex: none;
    width: 1.5rem;
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0 0 0 1.5rem;
  }

  ul.loose {
    padding-left: 0;
  }

  a {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    padding: 0.3rem 0.5rem;
    border-radius: var(--radius-small);
    color: inherit;
    text-decoration: none;
  }

  a:hover {
    background: var(--hover);
  }

  a[aria-current="page"] {
    background: var(--selected);
    font-weight: 600;
  }

  a.quiet:not([aria-current="page"]) {
    color: var(--muted);
  }

  .folder {
    display: flex;
    align-items: center;
  }

  .folder a {
    flex: 1;
    padding-left: 0.25rem;
    font-weight: 400;
  }

  .folder a:not(.quiet) {
    font-weight: 600;
  }

  .toggle {
    display: grid;
    place-items: center;
    flex: none;
    width: 1.5rem;
    height: 1.75rem;
    padding: 0;
    border: 0;
    background: none;
    color: var(--faint);
    font-size: 0.8rem;
  }

  .avatar {
    display: grid;
    place-items: center;
    flex: none;
    width: 1.25rem;
    height: 1.25rem;
    border-radius: 0.3rem;
    background: hsl(var(--hue) 42% 46%);
    color: #ffffff;
    font-size: 0.6875rem;
    font-weight: 700;
    line-height: 1;
    overflow: hidden;
  }

  /* アイコンの画像があるときは、頭文字の印の色を出さない */
  .avatar:has(:global(img)) {
    background: none;
  }

  .name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* 管理者だけの入口の印。失敗や知らせではないので、控えめな枠にする */
  .badge {
    flex: none;
    padding: 0 0.375rem;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    color: var(--muted);
    font-size: 0.6875rem;
    font-weight: 500;
    line-height: 1.4;
  }

  /* 対処の要る問題の数。危険があれば赤、注意だけなら黄（色だけに頼らず、数を出す） */
  .issues-mark {
    flex: none;
    min-width: 1.25rem;
    padding: 0 0.3125rem;
    border-radius: 999px;
    color: var(--on-accent);
    font-size: 0.75rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.25rem;
    text-align: center;
  }

  .issues-mark.danger {
    background: var(--danger);
  }

  .issues-mark.warning {
    background: var(--warning);
  }

  .count {
    flex: none;
    color: var(--muted);
    font-size: 0.8125rem;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  .empty {
    margin: 0.5rem;
    color: var(--muted);
    font-size: 0.875rem;
  }

  .empty a {
    display: inline;
    padding: 0;
    color: var(--accent);
  }

  footer {
    display: grid;
    gap: 0.25rem;
    padding: 0.5rem 0.5rem calc(0.5rem + env(safe-area-inset-bottom, 0px));
    border-top: 1px solid var(--border);
  }

  .account {
    display: flex;
    align-items: center;
    padding-left: 0.5rem;
  }

  .user {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: 0.8125rem;
  }
  @media (width > 56rem) {
    .sidebar-toggle {
      display: grid;
    }

    .compact .brand,
    .compact .account {
      flex-direction: column;
      padding: 0.5rem;
      gap: 0.25rem;
    }

    .compact .logo,
    .compact .user,
    .compact .empty,
    .compact .toggle {
      display: none;
    }

    /* 名前と件数は、アイコンだけのときも読み上げられるように残す */
    .compact .name,
    .compact .badge,
    .compact .count,
    .compact .numbers {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .compact a {
      position: relative;
      justify-content: center;
      min-height: 2.5rem;
      padding: 0.5rem;
    }

    /* 畳んでいても、対処の要る問題の数はアイコンの右上に出す */
    .compact .issues-mark {
      position: absolute;
      top: 0.125rem;
      right: 0.125rem;
      min-width: 1rem;
      padding: 0 0.25rem;
      font-size: 0.6875rem;
      line-height: 1rem;
    }

    .compact .folder-icon,
    .compact .progress-icon {
      display: flex;
    }

    .compact .folder a {
      padding-left: 0.5rem;
    }

    .compact ul {
      padding-left: 0;
    }

    .compact section,
    .compact .loose {
      margin-top: 0.5rem;
      border-top: 1px solid var(--border);
    }

    /* アイコンだけのときは、見出しの名前を出さず、矢印と切り替えを縦に並べる */
    .compact .heading {
      flex-direction: column;
      justify-content: center;
      gap: 0.25rem;
      padding-left: 0;
    }

    .compact .section-toggle {
      justify-content: center;
      width: 1.75rem;
      margin-left: 0;
      padding: 0;
    }

    .compact .section-toggle .label {
      display: none;
    }

    .compact .today {
      justify-content: center;
      height: 3rem;
      padding: 0;
    }

    .compact .gauge {
      width: 2.25rem;
      height: 2.25rem;
    }

    .compact .percent {
      left: 0;
      width: 100%;
    }

    .compact .account {
      padding: 0;
    }
  }
</style>
