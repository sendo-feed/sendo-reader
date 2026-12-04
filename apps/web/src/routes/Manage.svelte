<script lang="ts">
  import type { Folder } from "@sendo-reader/core";
  import Dialog from "../components/Dialog.svelte";
  import Icon from "../components/Icon.svelte";
  import AddFeed from "../components/manage/AddFeed.svelte";
  import Bookmarklet from "../components/manage/Bookmarklet.svelte";
  import Feeds from "../components/manage/Feeds.svelte";
  import Folders from "../components/manage/Folders.svelte";
  import ImportOpml from "../components/manage/ImportOpml.svelte";
  import Workspaces from "../components/manage/Workspaces.svelte";
  import { useReader } from "../lib/context";

  /**
   * 購読の管理の画面（追加、フォルダ、ワークスペース、OPML の取り込み）。部品は components/manage/ に置く。
   * 最初の画面に要らないので、開いたときに読み込む（components/LazyPage.svelte）
   */

  const reader = useReader();
  let query = $state("");
  let sort = $state<"folders" | "oldest">("folders");
  let addOpen = $state(false);
  let importOpen = $state(false);
  let folderOpen = $state(false);
  let workspacesOpen = $state(false);
  let editing = $state<Folder | null>(null);
  let notice = $state("");
  const workspaceError = $derived(reader.status?.workspaceError);
  const workspaceMessages = {
    not_empty: "購読が残っているため、ワークスペースを削除できませんでした。",
    exists: "同じ名前のワークスペースがあるため、変更できませんでした。",
    is_default: "削除するには、先に別のワークスペースをデフォルトにしてください。",
    default_target_missing:
      "選んだワークスペースが見つからなかったため、デフォルトを変更できませんでした。",
    default_unavailable: "接続先の Sendo はデフォルトの設定に対応していません。",
    rejected: "ワークスペースの変更を同期できませんでした。",
  };
  const syncMessage = $derived(workspaceError == null ? "" : workspaceMessages[workspaceError]);
  let feedsView = $state<Feeds>();

  $effect(() => {
    void reader.workspaceIds;
    notice = "";
  });

  const accountId = $derived(reader.user?.id);
  $effect(() => {
    void accountId;
    workspacesOpen = false;
  });

  const folderVisible = $derived(
    editing === null ||
      reader.workspaceIds === undefined ||
      (reader.workspaceDataReady && reader.folders.some((folder) => folder.id === editing?.id)),
  );
  $effect(() => {
    if (reader.workspaceDataReady && !folderVisible) folderOpen = false;
  });

  function editFolder(folder: Folder | null) {
    editing = folder;
    folderOpen = true;
  }
</script>

<main class="manage">
  <header>
    <div>
      <h1>Manage feeds</h1>
      <p class="counts">{reader.feeds.length} feeds · {reader.folders.length} folders</p>
    </div>
    <button type="button" class="primary add" onclick={() => (addOpen = true)}>
      <Icon name="plus" />
      Add feed
    </button>
  </header>

  <div class="toolbar">
    <label class="search">
      <Icon name="search" />
      <span class="visually-hidden">Find a feed</span>
      <input type="search" placeholder="Find a feed…" bind:value={query}>
    </label>
    <div class="toolbar-actions">
      <select aria-label="並び順" bind:value={sort}>
        <option value="folders">フォルダごと</option>
        <option value="oldest">最新記事が古い順</option>
      </select>
      {#if reader.workspacesAvailable}
        <button type="button" onclick={() => (workspacesOpen = true)}>Workspaces</button>
      {/if}
      <button type="button" class="new-folder" onclick={() => editFolder(null)}>
        <Icon name="plus" />
        New folder
      </button>
    </div>
  </div>

  <Feeds
    bind:this={feedsView}
    {query}
    oldestFirst={sort === "oldest"}
    oneditfolder={editFolder}
    onadd={() => (addOpen = true)}
  />

  <footer>
    <button type="button" class="link" onclick={() => (importOpen = true)}>Import OPML</button>
  </footer>
  {#if workspaceError != null}
    <p class="error" role="alert">{syncMessage}</p>
  {/if}
  <p class="notice" role="status">{notice}</p>
</main>

<Dialog bind:open={workspacesOpen} title="Workspaces">
  {#if workspacesOpen && reader.workspacesAvailable}
    <Workspaces />
    {#if workspaceError != null}
      <p class="error" role="alert">{syncMessage}</p>
    {/if}
  {/if}
</Dialog>

<Dialog bind:open={addOpen} title="Add feed">
  {#if addOpen}
    <AddFeed
      onsubscribed={(feed, outside) => {
        addOpen = false;
        query = "";
        if (!outside) feedsView?.reveal(feed.folderId);
        notice = outside ? "購読しました。追加先は現在の閲覧範囲外です。" : "購読しました。";
      }}
    />
  {/if}
  <div class="bookmarklet">
    <Bookmarklet />
  </div>
  <div class="import-link">
    <button
      type="button"
      class="link"
      onclick={() => {
        addOpen = false;
        importOpen = true;
      }}
    >
      Import OPML
    </button>
  </div>
</Dialog>

<Dialog
  bind:open={folderOpen}
  title={editing === null ? "New folder" : folderVisible ? editing.name : "Folder"}
>
  {#if folderOpen && folderVisible}
    <Folders
      folder={editing}
      oncreated={(id) => reader.offerNewFolder(id)}
      oncomplete={(message) => {
        folderOpen = false;
        notice = reader.workspaceIds === undefined ? message : "フォルダを更新しました。";
      }}
      oncancel={() => (folderOpen = false)}
    />
  {/if}
</Dialog>

<Dialog bind:open={importOpen} title="Import OPML">
  <ImportOpml />
</Dialog>

<style>
  .manage {
    display: grid;
    gap: 1.5rem;
    align-content: start;
    padding: 2rem 2.5rem 3rem;
    overflow-y: auto;
  }

  /* 狭い画面では、ページ全体を動かす（docs/decisions/ui.md の 6） */
  @media (max-width: 56rem) {
    .manage {
      padding: 1.5rem 1rem 2rem;
      overflow-y: visible;
    }
  }

  h1 {
    margin: 0;
    font-size: 1.5rem;
    letter-spacing: -0.025em;
  }

  header,
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .counts {
    margin: 0.25rem 0 0;
    color: var(--muted);
    font-size: 0.8125rem;
  }

  .toolbar-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .toolbar-actions select {
    width: auto;
    max-width: 100%;
  }

  .add,
  .new-folder {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
  }

  .new-folder {
    border-color: transparent;
    background: none;
    color: var(--muted);
  }

  .search {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: min(100%, 22rem);
    color: var(--muted);
  }

  .search input {
    width: 100%;
    min-width: 0;
    background: var(--surface);
    border-color: transparent;
    font-size: 0.875rem;
  }

  footer {
    display: flex;
    justify-content: flex-end;
    padding-top: 0.5rem;
    font-size: 0.8125rem;
  }

  .notice {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }

  .error {
    color: var(--danger);
  }

  .notice:empty {
    display: none;
  }

  .bookmarklet,
  .import-link {
    margin-top: 1.25rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border);
    font-size: 0.875rem;
  }

  @media (max-width: 28rem) {
    header {
      gap: 0.75rem;
    }

    h1 {
      font-size: 1.25rem;
    }

    .toolbar {
      gap: 0.5rem;
    }

    .search {
      width: 100%;
    }
  }
</style>
