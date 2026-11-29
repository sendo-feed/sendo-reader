<script lang="ts">
  import type { Tag, TagCandidate } from "@sendo-reader/core";
  import { useReader } from "../lib/context";
  import { describeError } from "../lib/errors";
  import { reloadGuard } from "../lib/reload-guard.svelte";

  /**
   * Manage semantic tags（docs/decisions/tags.md の 4・8）。sendo の候補を記事の数の多い順に出し、
   * タグにする・除外するを選ぶ。候補は sendo にしかないので、開くたびに sendo に聞き、待っている間と
   * 失敗したとき（オフラインを含む）の表示を出す。今あるタグは手元から出す
   */
  const reader = useReader();

  let candidates = $state<TagCandidate[] | null>(null);
  let loadError = $state<string | null>(null);
  let loading = $state(false);
  /** 押して、sendo の答えを待っている候補の鍵 */
  let busy = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let notice = $state("");
  let tags = $state<Tag[]>([]);
  /** 候補の読み直しの番号（重なった読み直しの、古い答えで上書きしない） */
  let candidateRead = 0;

  // 答えを待っている間は、新しい版への切り替えや通知で読み込み直さない（docs/decisions/ui.md の 5）
  $effect(() => (busy !== null ? reloadGuard.hold() : undefined));

  async function loadCandidates() {
    const read = ++candidateRead;
    loading = true;
    loadError = null;
    try {
      const items = await reader.client.listTagCandidates();
      if (read === candidateRead) candidates = items;
    } catch (error) {
      if (read === candidateRead) loadError = describeError(error);
    } finally {
      if (read === candidateRead) loading = false;
    }
  }

  async function loadTags() {
    tags = await reader.client.listTags().catch(() => tags);
  }

  // 開いたとき（とアカウントが替わったとき）に候補を読む
  $effect(() => {
    void reader.user?.id;
    void loadCandidates();
  });

  // 今あるタグは手元から読み、同期で変わったら読み直す
  $effect(() => {
    void reader.tagsVersion;
    void loadTags();
  });

  async function promote(candidate: TagCandidate) {
    busy = candidate.key;
    actionError = null;
    notice = "";
    try {
      await reader.client.createTag(candidate.label);
      candidates = candidates?.filter((item) => item.key !== candidate.key) ?? null;
      notice = `「${candidate.label}」をタグにしました。同期すると Tags に出ます。`;
    } catch (error) {
      actionError = describeError(error);
    } finally {
      busy = null;
    }
  }

  async function exclude(candidate: TagCandidate) {
    busy = candidate.key;
    actionError = null;
    notice = "";
    try {
      await reader.client.rejectTagCandidate(candidate.key);
      candidates = candidates?.filter((item) => item.key !== candidate.key) ?? null;
      notice = `「${candidate.label}」を候補から除外しました。`;
    } catch (error) {
      actionError = describeError(error);
    } finally {
      busy = null;
    }
  }
</script>

<main class="manage-tags">
  <header>
    <h1>Manage semantic tags</h1>
    <p class="lead">
      記事から抜いた語の候補をタグにすると、Sendo が意味の近い記事に自動で付けます。
    </p>
  </header>

  <section aria-labelledby="tags-heading">
    <h2 id="tags-heading">Tags</h2>
    {#if tags.length === 0}
      <p class="empty">タグはまだありません。下の候補から選んでタグにできます。</p>
    {:else}
      <ul class="tag-list">
        {#each tags as tag (tag.id)}
          <li>{tag.name}</li>
        {/each}
      </ul>
    {/if}
  </section>

  <section aria-labelledby="candidates-heading" aria-busy={loading}>
    <div class="section-header">
      <h2 id="candidates-heading">Candidates</h2>
      <button
        type="button"
        class="link"
        disabled={loading || busy !== null}
        onclick={loadCandidates}
      >
        Reload
      </button>
    </div>
    {#if loadError !== null}
      <p class="error" role="alert">候補を読めませんでした。{loadError}</p>
    {:else if candidates === null}
      <p class="empty" role="status">候補を読んでいます…</p>
    {:else if candidates.length === 0}
      <p class="empty">候補はいまありません。</p>
    {:else}
      <ul class="candidates">
        {#each candidates as candidate (candidate.key)}
          <li>
            <span class="label">{candidate.label}</span>
            <span class="count">{candidate.count} articles</span>
            <span class="actions">
              <button
                type="button"
                class="primary"
                disabled={busy !== null || loading}
                aria-label={`Add as tag: ${candidate.label}`}
                onclick={() => promote(candidate)}
              >
                Add as tag
              </button>
              <button
                type="button"
                disabled={busy !== null || loading}
                aria-label={`Exclude: ${candidate.label}`}
                onclick={() => exclude(candidate)}
              >
                Exclude
              </button>
            </span>
          </li>
        {/each}
      </ul>
    {/if}
    {#if actionError !== null}
      <p class="error" role="alert">{actionError}</p>
    {/if}
    <!-- 押してから sendo の答えが来るまで（送っていない操作や同期を先に済ませるので、待つことがある） -->
    <p class="notice" role="status">{busy !== null ? "処理しています…" : notice}</p>
  </section>
</main>

<style>
  .manage-tags {
    display: grid;
    gap: 1.5rem;
    align-content: start;
    padding: 2rem 2.5rem 3rem;
    overflow-y: auto;
  }

  /* 狭い画面では、ページ全体を動かす（docs/decisions/ui.md の 6） */
  @media (max-width: 56rem) {
    .manage-tags {
      padding: 1.5rem 1rem 2rem;
      overflow-y: visible;
    }
  }

  h1 {
    margin: 0;
    font-size: 1.5rem;
    letter-spacing: -0.025em;
  }

  h2 {
    margin: 0;
    font-size: 1rem;
  }

  section {
    display: grid;
    gap: 0.75rem;
  }

  .lead,
  .empty {
    margin: 0.25rem 0 0;
    color: var(--muted);
    font-size: 0.875rem;
  }

  .section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }

  .tag-list {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .tag-list li {
    padding: 0.125rem 0.625rem;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }

  .candidates {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
    border-top: 1px solid var(--border);
  }

  .candidates li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
    padding: 0.625rem 0;
    border-bottom: 1px solid var(--border);
  }

  .label {
    flex: 1;
    min-width: 8rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .count {
    color: var(--muted);
    font-size: 0.8125rem;
    font-variant-numeric: tabular-nums;
  }

  .actions {
    display: flex;
    gap: 0.5rem;
  }

  .error {
    margin: 0;
    color: var(--danger);
  }

  .notice {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
