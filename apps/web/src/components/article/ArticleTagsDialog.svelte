<script lang="ts">
  import { reloadGuard } from "../../lib/app/reload-guard.svelte";
  import type { ArticleTags } from "../../lib/article/article-tags.svelte";
  import Dialog from "../Dialog.svelte";

  /**
   * 記事の画面のタグの窓（docs/decisions/tags.md の 5）。付いていないタグを付ける、手直しを取り消して
   * 自動に戻す。外すのは見出しの下のタグでする（同じ操作を 2 か所に出さない）。状態と付け外しは、
   * 記事の画面が持つコントローラー（../../lib/article/article-tags.svelte.ts）にある
   */
  let { tags }: { tags: ArticleTags } = $props();

  // 窓を開いている間は、新しい版への切り替えや通知で読み込み直さない（docs/decisions/ui.md の 5）
  $effect(() => (tags.dialogOpen ? reloadGuard.hold() : undefined));
</script>

<Dialog bind:open={tags.dialogOpen} title="Tags">
  <ul class="tag-choices">
    {#each tags.all as tag (tag.tagId)}
      <li>
        <span class="tag-name">{tag.name}</span>
        {#if !tag.attached}
          <button
            type="button"
            aria-label={`Add ${tag.name}`}
            onclick={() => tags.change(tag.tagId, "on")}
          >
            Add
          </button>
        {/if}
        {#if tag.manual}
          <button
            type="button"
            class="link"
            aria-label={`Reset ${tag.name} to auto`}
            onclick={() => tags.change(tag.tagId, "auto")}
          >
            Reset to auto
          </button>
        {/if}
      </li>
    {/each}
  </ul>
</Dialog>

<style>
  .tag-choices {
    display: grid;
    gap: 0.25rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .tag-choices li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.25rem;
  }

  .tag-name {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
</style>
