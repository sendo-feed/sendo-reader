<script lang="ts">
  import type { Article } from "@sendo-reader/core";
  import { listTitle, translationLabel } from "../lib/article/translation";
  import { useReader } from "../lib/context";
  import { compactCount, dayLabel, shortTime } from "../lib/format";
  import { layout, scrollToTop as scrollPage, scrollTopOf } from "../lib/layout.svelte";
  import type { ArticleListState, ListProgress } from "../lib/list/list.svelte";
  import { ListPass } from "../lib/list/list-pass.svelte";
  import { ListPosition } from "../lib/list/list-position";
  import { ListRefresh } from "../lib/list/list-refresh.svelte";
  import type { RowField } from "../lib/list/list-row-swipe";
  import { ListSearch } from "../lib/list/list-search.svelte";
  import { prefs, type ViewOptions } from "../lib/prefs.svelte";
  import { handleLink, isPlainClick, type ListAnchor, router } from "../lib/router.svelte";
  import ArticleListEnd from "./ArticleListEnd.svelte";
  import ArticleListRow from "./ArticleListRow.svelte";
  import Icon from "./Icon.svelte";
  import ListPullIndicator from "./ListPullIndicator.svelte";
  import ListSearchBar from "./ListSearchBar.svelte";
  import ReadCelebration from "./ReadCelebration.svelte";
  import SavedPages from "./SavedPages.svelte";
  import WorkspaceDialog from "./WorkspaceDialog.svelte";

  /**
   * 記事の一覧。処理は lib/ のコントローラーに分けてある：通り過ぎた行を既読にする（list-pass.svelte.ts）、
   * 見ていた行を見出しの下へ戻す（list-position.ts）、先頭で引いて更新する（list-refresh.svelte.ts）、
   * 検索と言葉のベル（list-search.svelte.ts）。行のスワイプは list-row-swipe.ts、一覧の端の動きは
   * list-end-pull.ts と list-end-space.ts。
   * 見出し（一覧の名前と未読数）は、広い画面では押すと一覧の先頭に戻る。狭い画面では、押すとワークスペースの
   * 切替の窓（WorkspaceDialog.svelte）を開き、範囲を絞っている間は見出しの下に選んでいる名前を 1 行で出す
   * （docs/decisions/workspaces.md の 1、ui.md の 6）。名前の行は見出しの中に置き、一緒に上に貼り付く
   */
  let {
    list,
    title,
    kind,
    unread,
    markAll = true,
    onmarkall,
    progress,
    onprogress,
    search,
    onsearch,
    options,
    onoption,
    next,
  }: {
    list: ArticleListState;
    title: string;
    /** 開いている一覧の種類。空のときの文と、出す操作を決める */
    kind: "all" | "recentlyRead" | "starred" | "feed" | "folder" | "tag" | "search";
    /** 検索の画面で探している言葉（検索でなければ null） */
    search: string | null;
    onsearch: (query: string) => void;
    /** この一覧の範囲にある未読の数（数を出さない一覧は null） */
    unread: number | null;
    /** まとめて既読にできる（タグの一覧は、まだできない。docs/decisions/tags.md の 6） */
    markAll?: boolean;
    onmarkall: () => void;
    /** この一覧の進み具合（出さない一覧は null） */
    progress: ListProgress | null;
    onprogress: () => void;
    /** この一覧の表示の設定（一覧ごとに覚える） */
    options: ViewOptions;
    onoption: (patch: Partial<ViewOptions>) => void;
    /** 一覧の終わりに出す、次へ進むボタン（出さないなら null） */
    next: { label: string; go: () => void } | null;
  } = $props();

  const reader = useReader();

  /** 未読だけに絞れる一覧（スターと検索は、絞らない） */
  const filterable = $derived(
    kind === "all" || kind === "feed" || kind === "folder" || kind === "tag",
  );

  /** 一覧の中で、いま開いている（開いていなければ、キーボードで選んでいる）記事 */
  const currentId = $derived(router.articleId ?? list.cursorId);

  /** 記事と、その前に日付の見出しを出すなら、その文 */
  const rows = $derived.by(() => {
    const now = Date.now();
    let previous = "";
    const ids =
      reader.workspaceIds === undefined ? null : new Set(reader.scopeFeeds.map((feed) => feed.id));
    return list.articles
      .filter((article) => ids === null || ids.has(article.feedId))
      .map((article) => {
        const label = dayLabel(
          kind === "recentlyRead" ? (article.readAt ?? article.publishedAt) : article.publishedAt,
          now,
        );
        const heading = label === previous ? null : label;
        previous = label;
        return { article, heading };
      });
  });

  /** 狭い画面で見出しから開いた、ワークスペースの切替の窓 */
  let switching = $state(false);
  /** 狭い画面の見出しの下に出す、選んでいるワークスペースの名前（All と広い画面では出さない） */
  const scopeLabel = $derived(layout.pageScroll ? reader.workspaceSelectionLabel : null);

  function onHeading() {
    if (layout.pageScroll) switching = true;
    else scrollToTop();
  }

  function articleHref(id: string): string {
    const url = new URL(router.url);
    url.searchParams.set("article", id);
    return url.pathname + url.search;
  }

  function open(event: MouseEvent, id: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    router.openArticle(id);
  }

  let scroller = $state<HTMLElement>();

  // 開いている（選んでいる）記事が替わったら、一覧の中で見えるところまで動かす
  $effect(() => {
    const id = currentId;
    if (id === null || scroller === undefined) return;
    position.row(id)?.scrollIntoView({ block: "nearest" });
  });

  const pass = new ListPass({
    list: () => list,
    scroller: () => scroller,
    marks: () => prefs.value.markReadOnScroll && kind !== "search" && kind !== "recentlyRead",
    filterable: () => filterable,
    unread: () => unread,
    articleOpen: () => router.articleId !== null,
  });
  pass.connect();
  const endCompleted = $derived(
    pass.completed && !list.loading && !list.hasMore && pass.readThrough,
  );
  const showNewAtEnd = $derived(endCompleted && list.fresh > 0);
  // 最後の行が見出しを通り過ぎても、そのままブラウザの慣性で進める距離（px）
  const endScrollSpace = $derived(filterable && prefs.value.markReadOnScroll ? 72 : 0);

  const searching = new ListSearch(reader, {
    search: () => search,
    onsearch: (query) => onsearch(query),
    userId: () => reader.user?.id,
  });
  searching.connect();

  /**
   * 一覧の先頭に戻る（見出しを押したとき、下のバーで今の画面をもう一度押したとき）。
   * 狭い画面では、iPhone の「画面のいちばん上を押す」でも戻る（ページ全体を動かしているので）
   */
  export function scrollToTop() {
    scrollPage(scroller, 0, true);
  }

  /**
   * 狭い画面で、記事を横に動かして戻る間、記事の後ろに一覧を見せる（Reader が一覧を画面に
   * 固定する）。その間はページではなく一覧の欄を、記事を開く前の位置まで動かしておく
   */
  export function peekAt(top: number) {
    if (scroller !== undefined) scroller.scrollTop = top;
  }

  const position = new ListPosition({
    list: () => list,
    scroller: () => scroller,
    forgetPassed: () => pass.forget(),
  });

  /**
   * いま見ている位置（見出しのすぐ下に出ている行の記事）。先頭にいるなら null。
   * 読み込み直したり戻ったりしたときに、restore で同じ位置に戻す
   */
  export function anchor(): ListAnchor | null {
    return position.anchor();
  }

  /** anchor で覚えた位置に戻す（lib/list/list-position.ts） */
  export function restore(anchor: ListAnchor): Promise<void> {
    return position.restore(anchor);
  }

  export async function reload() {
    // 読み直す直前までに通り過ぎた行も、まとめて既読にする
    pass.flushNow();
    list.reloaded += 1;
    const loading = list.load();
    const generation = list.generation;
    try {
      await loading;
    } catch (error) {
      // 待つ間は行の通知を処理しなかったので、いま見えている位置から見直す
      if (generation === list.generation) pass.rewatch(true);
      throw error;
    }
    if (generation !== list.generation) return;
    list.cursorId = null;
    // 狭い画面で記事を読んでいる間は、一覧だけを更新し、本文の位置は動かさない
    if (!layout.pageScroll || router.articleId === null) scrollPage(scroller);
    pass.reset();
  }

  const refresh = new ListRefresh(reader, {
    reload,
    generation: () => list.generation,
    atTop: () => scrollTopOf(scroller) <= 0,
  });

  /** 一覧の終わりが近づいたら、続きを読む */
  function autoload(node: HTMLElement, pageScroll: boolean) {
    let observer: IntersectionObserver | undefined;
    function watch(pageScroll: boolean) {
      observer?.disconnect();
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) void list.loadMore();
        },
        { root: pageScroll ? null : node.closest(".article-list"), rootMargin: "600px" },
      );
      observer.observe(node);
    }
    watch(pageScroll);
    return { update: watch, destroy: () => observer?.disconnect() };
  }

  function toggle(article: Article, field: RowField) {
    // 書けなかったら、一覧が手元の DB の状態に戻る
    list.toggle(article, field).catch(() => {});
  }
</script>

<section
  class="article-list"
  class:scope-checking={reader.workspaceIds !== undefined && !reader.workspaceDataReady}
  aria-label={title}
  bind:this={scroller}
  use:refresh.attach
>
  <header>
    {#if progress !== null}
      <button
        type="button"
        class="gauge"
        aria-label={`Progress ${progress.percent}%`}
        title="Progress"
        onclick={onprogress}
      >
        <svg viewBox="0 0 36 36" aria-hidden="true">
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
        <span class="gauge-count" aria-hidden="true">{compactCount(progress.remaining)}</span>
      </button>
    {/if}
    {#if search !== null}
      <ListSearchBar {search} controller={searching} />
    {:else}
      <h2>
        <button
          type="button"
          class="title-button"
          title={layout.pageScroll ? "Workspaces" : "Back to top"}
          aria-haspopup={layout.pageScroll ? "dialog" : undefined}
          onclick={onHeading}
        >
          <span class="title-row">
            <span class="name">{title}</span>
            {#if unread !== null && unread > 0}
              <span class="count">{unread}</span>
            {/if}
          </span>
          {#if scopeLabel !== null}
            <span class="scope">{scopeLabel}</span>
          {/if}
        </button>
      </h2>
    {/if}
    {#if filterable || kind === "recentlyRead"}
      <button
        type="button"
        class="icon-button"
        aria-pressed={options.unreadOnly}
        disabled={kind === "recentlyRead"}
        aria-label="Unread only"
        title="Unread only"
        onclick={() => onoption({ unreadOnly: !options.unreadOnly })}
      >
        <Icon name="filter" />
      </button>
    {/if}
    {#if unread !== null && markAll}
      <button
        type="button"
        class="icon-button"
        aria-label="Mark all as read"
        title="Mark all as read (Shift + A)"
        disabled={unread === 0}
        onclick={onmarkall}
      >
        <Icon name="checkAll" />
      </button>
    {/if}
  </header>
  {#if searching.bell?.on}
    <p class="bell-note">
      <Icon name="bell" filled />
      <span>「{searching.bell.label}」を含む新しい記事を、どのフィードでも知らせます。</span>
    </p>
  {/if}
  {#if searching.shownError !== null}
    <p class="bell-error" role="alert">{searching.shownError}</p>
  {/if}

  <ListPullIndicator {refresh} />
  {#if list.fresh > 0}
    <button type="button" class="fresh" onclick={reload}>{list.fresh} new</button>
  {/if}

  {#if kind === "starred"}
    {#if reader.workspaceIds === undefined}
      <SavedPages />
    {/if}
  {/if}

  {#if search !== null && search.trim() === ""}
    <div class="empty">
      <Icon name="search" />
      <p>タイトル・要約・著者から、手元の記事を探します。</p>
      <p class="hint">空白で区切ると、すべての言葉が入っている記事だけを出します。</p>
    </div>
  {:else if list.loading && list.articles.length === 0}
    <div class="skeleton" aria-hidden="true">
      {#each [0, 1, 2, 3, 4, 5] as n (n)}
        <div></div>
      {/each}
    </div>
    <p class="visually-hidden" role="status">Loading…</p>
  {:else if list.articles.length === 0}
    <div class="empty">
      {#if kind === "recentlyRead"}
        <Icon name="history" />
        <p>まだ読んだ記事はありません。</p>
      {:else if kind === "starred"}
        <Icon name="bookmark" />
        <p>スターを付けた記事が、ここに並びます。</p>
      {:else if reader.feeds.length === 0}
        <Icon name="rss" />
        <p>まだフィードを購読していません。</p>
        <a href="/manage" onclick={(e) => handleLink(e, "/manage")}>Add a feed</a>
      {:else if filterable && options.unreadOnly}
        <Icon name="check" />
        <p>すべて読み終えました。</p>
      {:else if kind === "search"}
        <Icon name="search" />
        <p>見つかりませんでした。</p>
      {:else}
        <p>記事はありません。</p>
      {/if}
      {#if next !== null}
        <button type="button" class="primary" onclick={next.go}>{next.label}</button>
      {/if}
    </div>
  {:else}
    <ol>
      {#each rows as { article, heading } (article.id)}
        <li>
          {#if heading !== null}
            <h3>{heading}</h3>
          {/if}
          <ArticleListRow
            {article}
            title={listTitle(article) ?? "(Untitled)"}
            translationLabel={translationLabel(article.translation)}
            feedTitle={reader.feedTitle(article.feedId)}
            feedIconUrl={reader.feedIcon(article.feedId)}
            time={shortTime(
              kind === "recentlyRead"
                ? (article.readAt ?? article.publishedAt)
                : article.publishedAt,
            )}
            href={articleHref(article.id)}
            selected={currentId === article.id}
            current={router.articleId === article.id}
            watch={pass.watch}
            onopen={(event) => open(event, article.id)}
            {toggle}
          />
        </li>
      {/each}
    </ol>
    {#if list.hasMore}
      <button
        type="button"
        class="more"
        use:autoload={layout.pageScroll}
        onclick={() => list.loadMore()}
        disabled={list.loadingMore}
      >
        {list.loadingMore ? "Loading…" : "Load more"}
      </button>
    {:else}
      <ArticleListEnd
        completed={endCompleted}
        showNew={showNewAtEnd}
        space={{
          enabled:
            prefs.value.markReadOnScroll &&
            (reader.workspaceIds === undefined || reader.workspaceDataReady) &&
            kind !== "search" &&
            kind !== "recentlyRead",
          pageScroll: layout.pageScroll,
          extra: endScrollSpace,
          scroller: () => scroller,
          pending: position.pending,
        }}
        opened={list.opened}
        {next}
        loadNew={reload}
      />
    {/if}
  {/if}
</section>

{#if pass.completed}
  <ReadCelebration />
{/if}

<!-- 一覧の外に置く（範囲を照らしている間に一覧を隠しても、窓は出す） -->
<WorkspaceDialog bind:open={switching} />

<style>
  .scope-checking {
    visibility: hidden;
  }

  .article-list {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-y: auto;
    /*
     * 端まで動かしたときに、外側（ページ）を動かさず、ブラウザ自身の引っぱり（ゴムのような戻り）も
     * 出さない。先頭で下に引く動きは、更新に使う（すき間は、こちらで作る）
     */
    overscroll-behavior-y: none;
    border-right: 1px solid var(--border);
    background: var(--background);
  }

  /*
   * 狭い画面では、一覧の欄ではなくページ全体を動かす（docs/decisions/ui.md の 6。iPhone の
   * 「画面のいちばん上を押すと先頭に戻る」を効かせるため）。見出しは画面の上に貼り付く
   */
  @media (max-width: 56rem) {
    .article-list {
      overflow-y: visible;
      border-right: 0;
    }
  }

  header {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 0.125rem;
    min-height: 3.25rem;
    padding: 0.5rem 0.5rem 0.5rem 1rem;
    border-bottom: 1px solid var(--border);
    background: var(--background);
  }

  /* この一覧の進み具合の輪。広い画面では左のメニューに出すので、狭い画面でだけ出す */
  .gauge {
    display: none;
    flex: none;
    position: relative;
    width: 2.5rem;
    height: 2.5rem;
    margin-right: 0.375rem;
    padding: 0.125rem;
    border: 0;
    border-radius: 50%;
    background: none;
  }

  /* 輪の中に、残っている未読の数を出す */
  .gauge-count {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--muted);
    font-size: 0.625rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .gauge svg {
    display: block;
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
  }

  @media (max-width: 56rem) {
    .gauge {
      display: block;
    }

    /* 数は輪の中に出している */
    h2 .count {
      display: none;
    }
  }

  .bell-note,
  .bell-error {
    margin: 0;
    padding: 0.625rem 1rem;
    font-size: 0.8125rem;
    line-height: 1.6;
  }

  .bell-note {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    background: var(--selected);
    color: var(--accent-strong);
  }

  .bell-error {
    color: var(--danger);
  }

  .empty .hint {
    font-size: 0.8125rem;
    color: var(--faint);
  }

  h2 {
    display: flex;
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: 1.0625rem;
  }

  /*
   * 見出しは、押すと一覧の先頭に戻る（狭い画面では、ワークスペースの切替の窓を開く）。見た目は見出しのまま、
   * 押せる範囲を見出しの幅いっぱいにする。行の高さを決めておき、名前の行が出ても見出しの高さを変えない
   * （狭い画面では、進み具合の輪と同じ 2.5rem にそろえ、輪のない Saved などでも同じ高さにする）
   */
  h2 .title-button {
    display: flex;
    flex: 1;
    flex-direction: column;
    justify-content: center;
    min-width: 0;
    min-height: 2.25rem;
    padding: 0;
    border: 0;
    background: none;
    font-weight: inherit;
    text-align: start;
  }

  h2 .title-button:hover {
    background: none;
  }

  @media (max-width: 56rem) {
    h2 .title-button {
      min-height: 2.5rem;
    }
  }

  .title-row {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    min-width: 0;
    line-height: 1.375rem;
  }

  /* 選んでいるワークスペースの名前。収まらなければ末尾を省き、1 行に収める */
  .scope {
    overflow: hidden;
    color: var(--muted);
    font-size: 0.75rem;
    font-weight: 500;
    line-height: 1rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  h2 .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  h2 .count {
    flex: none;
    color: var(--muted);
    font-size: 0.8125rem;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  /*
   * 画面の外の行は、描くのを後回しにする（長い一覧でも、動かしたときに重くしない）。まだ描いていない行の
   * 仮の高さは、描いた行の高さ（行の 6.5rem と下の線の 1px。日付の見出しがあれば、その高さも）と同じにする。
   * 違うと、どの行を描いたかで一覧の高さが変わり、読み込み直して位置に戻したときに、1px に満たない端数が
   * 前と変わって、見出しのすぐ下の行がずれることがある（docs/decisions/ui.md の 1）
   */
  li {
    content-visibility: auto;
    contain-intrinsic-size: auto calc(6.5rem + 1px);
  }

  li:has(> h3) {
    contain-intrinsic-size: auto calc(6.5rem + 1px + 2.0625rem);
  }

  /* 高さは、上と下の余白と、行の高さ（0.75rem × 1.25）で 2.0625rem。変えたら、上の li の仮の高さも直す */
  h3 {
    margin: 0;
    padding: 0.875rem 1rem 0.25rem;
    color: var(--faint);
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.25;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }

  .empty {
    display: grid;
    justify-items: center;
    gap: 0.5rem;
    margin: auto;
    padding: 3rem 1.5rem;
    color: var(--muted);
    text-align: center;
  }

  .empty :global(.icon) {
    width: 2.5rem;
    height: 2.5rem;
    color: var(--faint);
  }

  .empty p {
    margin: 0;
  }

  .empty button {
    max-width: 100%;
    margin-top: 0.5rem;
    padding: 0.6rem 1rem;
    overflow-wrap: anywhere;
  }

  /* 新しい記事の知らせ。読む画面の没入感を優先し、色で塗らず、影も付けない */
  .fresh {
    position: sticky;
    top: 3.75rem;
    z-index: 1;
    align-self: center;
    margin: 0.5rem 0 -2.5rem;
    border-color: var(--border-strong);
    border-radius: 999px;
    background: var(--background);
    color: var(--muted);
    font-size: 0.8125rem;
  }

  .fresh:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }

  .more {
    margin: 1rem;
  }

  .skeleton div {
    height: 4.5rem;
    margin: 0.75rem 1rem;
    border-radius: var(--radius);
    background: var(--surface);
  }

  .scope-checking header {
    visibility: visible;
  }
</style>
