<script lang="ts">
  import { useReader } from "../lib/context";
  import Dialog from "./Dialog.svelte";

  /**
   * ワークスペースの切替の窓（docs/decisions/workspaces.md の 1）。サイドバーの切替
   * （WorkspaceSelector.svelte）と、狭い画面の記事の一覧の見出し（ArticleList.svelte）が、同じこの窓を開く。
   * 戻る・進むで閉じ、範囲は変えない
   */
  let { open = $bindable(false) }: { open?: boolean } = $props();
  const reader = useReader();

  function toggle(id: string, checked: boolean) {
    const ids = reader.workspaceIds ?? reader.workspaces.map((workspace) => workspace.id);
    reader.selectWorkspaces(checked ? [...ids, id] : ids.filter((item) => item !== id));
  }
</script>

<svelte:window onpopstate={() => (open = false)} />

<Dialog bind:open title="Workspaces">
  <button
    type="button"
    aria-pressed={reader.workspaceIds === undefined}
    onclick={() => reader.selectWorkspaces(undefined)}
  >
    All workspaces
  </button>
  <ul>
    {#each reader.workspaces as workspace (workspace.id)}
      <li>
        <label>
          <input
            type="checkbox"
            checked={reader.workspaceIds === undefined ||
              reader.workspaceIds.includes(workspace.id)}
            onchange={(event) => toggle(workspace.id, event.currentTarget.checked)}
          >
          <span>{workspace.name}</span>
        </label>
        <button
          type="button"
          aria-label="Only {workspace.name}"
          onclick={() => reader.selectWorkspaces([workspace.id])}
        >
          Only
        </button>
      </li>
    {/each}
  </ul>
  {#if reader.workspaceIds !== undefined}
    <button type="button" class="link" onclick={() => reader.selectWorkspaces([])}>
      Clear selection
    </button>
  {/if}
</Dialog>

<style>
  label,
  li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  label span {
    overflow-wrap: anywhere;
  }

  ul {
    display: grid;
    gap: 0.5rem;
    padding: 0;
    list-style: none;
  }

  li {
    justify-content: space-between;
  }
</style>
