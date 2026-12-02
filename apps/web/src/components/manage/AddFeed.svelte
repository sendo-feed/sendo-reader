<script lang="ts">
  import {
    ApiError,
    type Feed,
    type FeedCandidate,
    type SubscriptionPreview,
    toSafeHttpUrl,
  } from "@sendo-reader/core";
  import { onDestroy, untrack } from "svelte";
  import { useReader } from "../../lib/context";
  import { describeError } from "../../lib/errors";
  import { formatCardDate } from "../../lib/format";

  type ListPagePreview = Extract<SubscriptionPreview, { kind: "page" }>["page"];

  let {
    onsubscribed,
    initialUrl = "",
  }: {
    onsubscribed: (feed: Feed, outside: boolean) => void;
    initialUrl?: string;
  } = $props();

  const reader = useReader();
  const DEFAULT_WORKSPACE_OPTION = ":default";
  let active = true;
  onDestroy(() => {
    active = false;
  });
  let url = $state(untrack(() => initialUrl));
  let candidates = $state<FeedCandidate[] | null>(null);
  /**
   * フィードのないサイトで、記事の一覧のページとして読んだもの（sendo の page-feed-discovery.md の 12）。
   * 購読するときは、一覧のページの URL（リダイレクトのあと）ではなく、入れた URL をそのまま送る（sendo が
   * 一覧のページとして読み直して購読する。page-feed-discovery.md の 1）
   */
  let listPage = $state.raw<ListPagePreview | null>(null);
  let chosen = $state<string | null>(null);
  let folderId = $state<string>("");
  let chosenWorkspaceId = $state<string | undefined>(undefined);
  let rejectedWorkspaceIds = $state.raw<string[]>([]);
  const supportsDefault = $derived(
    reader.workspacesAvailable && reader.defaultWorkspaceOnSubscribe,
  );
  const useDefault = $derived(supportsDefault && chosenWorkspaceId === undefined);
  const preferredWorkspaceId = $derived(
    chosenWorkspaceId ??
      (!supportsDefault && reader.visibleWorkspaceIds?.length === 1
        ? reader.visibleWorkspaceIds[0]
        : undefined),
  );
  const destinations = $derived(
    reader.workspacesAvailable
      ? reader.workspaces.filter((item) => !rejectedWorkspaceIds.includes(item.id))
      : [],
  );
  const workspace = $derived(destinations.find((item) => item.id === preferredWorkspaceId));
  const defaultWorkspace = $derived(
    destinations.find((item) => item.id === reader.defaultWorkspaceId),
  );
  const defaultOutside = $derived(
    useDefault &&
      defaultWorkspace !== undefined &&
      reader.workspaceIds?.includes(defaultWorkspace.id) === false,
  );
  let busy = $state(false);
  /** 待っている間に出す文 */
  let progress = $state("処理しています…");
  let message = $state<string | null>(null);

  function clearFound() {
    candidates = null;
    listPage = null;
    chosen = null;
  }

  async function discover(event: SubmitEvent) {
    event.preventDefault();
    const target = url.trim();
    busy = true;
    progress = "処理しています…";
    message = null;
    clearFound();
    try {
      const found = await reader.client.discoverFeeds(target);
      if (found.length > 0) {
        candidates = found;
        chosen = found[0]?.url ?? null;
        return;
      }
      // フィードがなければ、sendo に記事の一覧のページとして読んでもらう（robots.txt と同じホストへの
      // 順番を守るので、時間がかかることがある）
      progress = "フィードが見つからないため、記事の一覧のページとして読んでいます…";
      const preview = await reader.client.previewSubscription(target);
      if (preview === null) {
        // プレビューの API のない sendo
        candidates = [];
        message = "この URL にはフィードが見つかりませんでした。";
      } else if (preview.kind === "feed") {
        candidates = [preview.feed];
        chosen = preview.feed.url;
      } else {
        listPage = preview.page;
        chosen = target;
      }
    } catch (error) {
      message = describeError(error);
    } finally {
      busy = false;
    }
  }

  /** 別のホストの記事の印に添えるホスト名 */
  function hostOf(articleUrl: string): string | null {
    try {
      return new URL(articleUrl).hostname;
    } catch {
      return null;
    }
  }

  async function subscribe() {
    const workspaceId = workspace?.id;
    if (chosen === null || (!useDefault && workspaceId === undefined)) return;
    busy = true;
    progress = "処理しています…";
    message = null;
    try {
      const feed = await reader.client.subscribe(
        chosen,
        folderId === "" ? null : folderId,
        useDefault ? { useDefault: true } : (workspaceId ?? null),
      );
      url = "";
      candidates = null;
      listPage = null;
      chosenWorkspaceId = undefined;
      rejectedWorkspaceIds = [];
      if (active && feed !== null) {
        // 購読による読み直しの間も、利用者が選んだ範囲から判定する。
        const scope = reader.workspaceIds;
        const actual = feed.workspaceId;
        onsubscribed(
          feed,
          scope !== undefined &&
            actual !== undefined &&
            (actual === null || !scope.includes(actual)),
        );
      }
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.code === "workspace_not_found" &&
        workspaceId !== undefined
      ) {
        rejectedWorkspaceIds = [...rejectedWorkspaceIds, workspaceId];
        void reader.client.syncNow().catch(() => {});
      }
      if (error instanceof ApiError && error.kind === "cursor_invalid") {
        void reader.client.syncNow().catch(() => {});
      }
      message = describeError(error);
    } finally {
      busy = false;
    }
  }
</script>

<section>
  <form onsubmit={discover}>
    <label for="feed-url">Website or feed URL</label>
    <div class="row">
      <input
        id="feed-url"
        type="url"
        inputmode="url"
        placeholder="https://example.com/"
        required
        bind:value={url}
        oninput={clearFound}
        disabled={busy}
      >
      <button type="submit" disabled={busy || url.trim() === ""}>Find</button>
    </div>
  </form>

  {#if listPage !== null || (candidates !== null && candidates.length > 0)}
    <fieldset disabled={busy}>
      <legend>{listPage !== null ? "List page" : "Feeds"}</legend>
      {#if listPage !== null}
        <!-- 一覧のページの名前・URL と記事は信頼できないデータなので、文字のまま出す -->
        <div class="page">
          <span class="title">{listPage.title ?? "（タイトルなし）"}</span>
          <span class="url">{listPage.url}</span>
        </div>
        <p class="note">
          {`フィードがないため、このページで見つかる記事（${listPage.articles.length} 件）から購読します。`}
        </p>
        <ol class="articles" aria-label="Articles found">
          {#each listPage.articles as article}
            {@const href = toSafeHttpUrl(article.url)}
            {@const host = article.otherHost ? hostOf(article.url) : null}
            <li>
              <span class="title">
                {#if href !== null}
                  <a {href} target="_blank" rel="noopener noreferrer">
                    {article.title ?? article.url}
                  </a>
                {:else}
                  {article.title ?? article.url}
                {/if}
              </span>
              {#if article.publishedAt !== null || article.otherHost}
                <span class="meta">
                  {#if article.publishedAt !== null}
                    <time datetime={new Date(article.publishedAt).toISOString()}>
                      {formatCardDate(article.publishedAt)}
                    </time>
                  {/if}
                  {#if article.otherHost}
                    <span class="other-host">Other site</span>
                    {#if host !== null}
                      <span class="host">{host}</span>
                    {/if}
                  {/if}
                </span>
              {/if}
            </li>
          {/each}
        </ol>
      {:else if candidates !== null}
        {#each candidates as candidate (candidate.url)}
          <label class="candidate">
            <input type="radio" name="candidate" value={candidate.url} bind:group={chosen}>
            <span>
              <span class="title">{candidate.title ?? "（タイトルなし）"}</span>
              <span class="url">{candidate.url}</span>
            </span>
          </label>
        {/each}
      {/if}
      <label for="feed-folder">Folder</label>
      <select id="feed-folder" bind:value={folderId}>
        <option value="">No folder</option>
        {#each reader.folderDestinations as folder (folder.id)}
          <option value={folder.id}>{folder.name}</option>
        {/each}
      </select>
      {#if !reader.workspacesAvailable}
        <p>購読するには、ワークスペースに対応した Sendo と同期してください。</p>
      {:else if destinations.length === 0 && !supportsDefault}
        <p>購読するには、Manage feeds の Workspaces で先にワークスペースを作成してください。</p>
      {:else}
        <details>
          <summary>{useDefault ? "Use default" : (workspace?.name ?? "Choose workspace")}</summary>
          <label for="feed-workspace">Workspace</label>
          <select
            id="feed-workspace"
            value={useDefault ? DEFAULT_WORKSPACE_OPTION : (workspace?.id ?? "")}
            onchange={(event) => {
              const value = event.currentTarget.value;
              chosenWorkspaceId = value === DEFAULT_WORKSPACE_OPTION ? undefined : value;
            }}
          >
            <option value="" disabled>Choose workspace</option>
            {#if supportsDefault}
              <option value={DEFAULT_WORKSPACE_OPTION}>
                Use default{defaultWorkspace ? ` (${defaultWorkspace.name})` : ""}
              </option>
            {/if}
            {#each destinations as item (item.id)}
              <option value={item.id}>{item.name}</option>
            {/each}
          </select>
        </details>
        {#if defaultOutside}
          <p>閲覧範囲外のデフォルトに追加します。</p>
        {/if}
      {/if}
      <button
        type="button"
        class="primary"
        onclick={subscribe}
        disabled={chosen === null || (!useDefault && workspace === undefined)}
      >
        Subscribe
      </button>
    </fieldset>
  {/if}

  {#if busy}
    <p role="status">{progress}</p>
  {/if}
  {#if message !== null}
    <p class="error" role="alert">{message}</p>
  {/if}
</section>

<style>
  form,
  fieldset {
    min-width: 0;
    display: grid;
    gap: 0.5rem;
  }

  fieldset {
    margin-top: 0.75rem;
    border: 1px solid var(--border);
    border-radius: 0.375rem;
  }

  .row {
    display: flex;
    gap: 0.5rem;
  }

  .row input {
    flex: 1;
    min-width: 0;
  }

  .candidate {
    display: flex;
    gap: 0.5rem;
    align-items: baseline;
  }

  .candidate > span {
    min-width: 0;
  }

  .candidate .title {
    display: block;
    overflow-wrap: anywhere;
  }

  .candidate .url {
    display: block;
    color: var(--muted);
    font-size: 0.85rem;
    overflow-wrap: anywhere;
  }

  .page .title,
  .page .url {
    display: block;
    overflow-wrap: anywhere;
  }

  .page .url,
  .note,
  .articles .meta {
    color: var(--muted);
    font-size: 0.85rem;
    overflow-wrap: anywhere;
  }

  .note {
    margin: 0;
  }

  .articles {
    max-height: 20rem;
    overflow-y: auto;
    margin: 0;
    /* 記事は 200 件まで来るので、3 桁の番号の頭が箱で切れない幅を取る */
    padding-left: 3rem;
    display: grid;
    gap: 0.375rem;
  }

  .articles li {
    min-width: 0;
  }

  .articles .title {
    display: block;
    overflow-wrap: anywhere;
  }

  .articles .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    align-items: baseline;
  }

  .other-host {
    border: 1px solid var(--border);
    border-radius: 0.25rem;
    padding: 0 0.25rem;
  }

  .error {
    color: var(--danger);
  }
</style>
