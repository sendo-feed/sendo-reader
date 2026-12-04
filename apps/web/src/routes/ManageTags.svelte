<script lang="ts">
  import type { Tag, TagCandidate } from "@sendo-reader/core";
  import { useReader } from "../lib/context";
  import { describeError } from "../lib/errors";
  import { tagCandidateQueue } from "../lib/tag-candidate-queue.svelte";
  import { TagCreateForm } from "../lib/tag-create-form.svelte";

  /**
   * Manage semantic tags（docs/decisions/tags.md の 4・8）。sendo の候補を記事の数の多い順に出し、
   * タグにする・除外するを選ぶ。候補は sendo にしかないので、開くたびに sendo に聞き、待っている間と
   * 失敗したとき（オフラインを含む）の表示を出す。押した候補は答えを待たずに一覧から消し、タブの
   * メモリーの並びから裏で送る（lib/tag-candidate-queue.svelte.ts）。今あるタグは手元から出す。
   * Tags の一覧の上の欄で、名前と説明を打ってタグを作る（答えを待つ。lib/tag-create-form.svelte.ts）
   */
  const reader = useReader();
  const queue = tagCandidateQueue(reader.client);

  let candidates = $state<TagCandidate[] | null>(null);
  let loadError = $state<string | null>(null);
  let loading = $state(false);
  let tags = $state<Tag[]>([]);
  /** 候補の読み直しの番号（重なった読み直しの、古い答えで上書きしない） */
  let candidateRead = 0;

  /** 送れずに戻した候補の理由（鍵ごと） */
  const reasons = $derived(
    new Map(queue.returned.map((item) => [item.candidate.key, item.reason])),
  );

  /**
   * 出す候補。読んだ一覧から、並んでいる・送っている・開いてから送り終えた候補を除き、送れずに
   * 戻した候補を足して、記事の数の多い順（同じ数なら鍵の順）に並べる
   */
  const visible = $derived.by(() => {
    if (candidates === null) return null;
    const shown = candidates.filter((item) => !queue.hides(item.key));
    const keys = new Set(shown.map((item) => item.key));
    for (const { candidate } of queue.returned) {
      if (!keys.has(candidate.key) && !queue.hides(candidate.key)) {
        shown.push(candidate);
        keys.add(candidate.key);
      }
    }
    return shown.sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  });

  /**
   * 押した。押したときの手元のユーザーに結んで並べる（替わったあとは送らない）。この画面はログイン
   * している間だけ出るので、手元のユーザーはいる
   */
  function press(kind: "promote" | "exclude", candidate: TagCandidate) {
    const userId = reader.user?.id;
    if (userId !== undefined) queue.push(kind, candidate, userId);
  }

  // 開いている間だけ、開いてから送り終えた候補を覚え、戻した候補の理由を持つ
  $effect(() => queue.open());

  // 作れたら、候補の一覧を読み直す（Reload と同じ。sendo は有効なタグの語を外して返すので、打った名前と
  // 同じ語の候補は一覧から外れる）
  const form = new TagCreateForm(reader.client, () => void loadCandidates());
  $effect(() => () => form.dispose());

  function create(event: SubmitEvent) {
    event.preventDefault();
    const userId = reader.user?.id;
    if (userId !== undefined) void form.submit(userId);
  }

  async function loadCandidates() {
    const read = ++candidateRead;
    loading = true;
    loadError = null;
    try {
      const items = await reader.client.listTagCandidates();
      if (read === candidateRead) {
        candidates = items;
        // 送れずに戻した候補は sendo に残っているので、読み直した一覧に出る。理由は捨て、
        // 401 で止めていたら解く
        queue.candidatesRead();
      }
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
</script>

<main class="manage-tags">
  <header>
    <h1>Manage semantic tags</h1>
    <p class="lead">
      名前を打つか、記事から抜いた語の候補を選んでタグにすると、Sendo
      が意味の近い記事に自動で付けます。
    </p>
  </header>

  <section aria-labelledby="tags-heading">
    <h2 id="tags-heading">Tags</h2>
    <form class="create" onsubmit={create} aria-busy={form.creating}>
      <div class="field">
        <label for="tag-name">Name</label>
        <input
          id="tag-name"
          bind:value={form.name}
          autocomplete="off"
          placeholder="例：Go"
          disabled={form.creating}
        >
      </div>
      <div class="field">
        <label for="tag-description">Description</label>
        <input
          id="tag-description"
          bind:value={form.description}
          autocomplete="off"
          disabled={form.creating}
          placeholder="例：プログラミング言語の Go（なくてもよい）"
        >
      </div>
      <div class="create-actions">
        <button type="submit" class="primary" disabled={!form.canSubmit}>Create tag</button>
        <span class="create-status" role="status">{form.creating ? "作っています…" : ""}</span>
      </div>
      {#if form.message !== null}
        <p
          class={form.message.kind === "error" ? "error" : "info"}
          role={form.message.kind === "error" ? "alert" : "status"}
        >
          {form.message.text}
        </p>
      {/if}
    </form>
    {#if tags.length === 0}
      <p class="empty">
        タグはまだありません。上で名前を打つか、下の候補から選んでタグにできます。
      </p>
    {:else}
      <ul class="tag-list">
        {#each tags as tag (tag.id)}
          <li>
            <span class="tag-name">{tag.name}</span>
            {#if tag.description !== ""}
              <span class="tag-description">{tag.description}</span>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section aria-labelledby="candidates-heading" aria-busy={loading}>
    <div class="section-header">
      <h2 id="candidates-heading">Candidates</h2>
      <button type="button" class="link" disabled={loading} onclick={loadCandidates}>Reload</button>
    </div>
    {#if loadError !== null}
      <p class="error" role="alert">候補を読めませんでした。{loadError}</p>
    {:else if visible === null}
      <p class="empty" role="status">候補を読んでいます…</p>
    {:else if visible.length === 0}
      <p class="empty">候補はいまありません。</p>
    {:else}
      <ul class="candidates">
        {#each visible as candidate (candidate.key)}
          {@const reason = reasons.get(candidate.key)}
          <li>
            <span class="label">{candidate.label}</span>
            <span class="count">{candidate.count} articles</span>
            <span class="actions">
              <button
                type="button"
                class="primary"
                disabled={loading}
                aria-label={`Add as tag: ${candidate.label}`}
                onclick={() => press("promote", candidate)}
              >
                Add as tag
              </button>
              <button
                type="button"
                disabled={loading}
                aria-label={`Exclude: ${candidate.label}`}
                onclick={() => press("exclude", candidate)}
              >
                Exclude
              </button>
            </span>
            {#if reason !== undefined}
              <p class="error reason" role="alert">{reason}</p>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    <!-- 押した分を裏で送っている間（離れても送り続ける） -->
    <p class="notice" role="status">
      {queue.remaining > 0 ? `送っています（残り ${queue.remaining}）` : ""}
    </p>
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

  .create {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
    gap: 0.5rem 1rem;
    align-items: end;
  }

  /* 狭い画面では、欄を縦に並べる */
  @media (max-width: 40rem) {
    .create {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .field {
    display: grid;
    gap: 0.25rem;
  }

  .field label {
    font-size: 0.875rem;
    font-weight: 600;
  }

  .field input {
    width: 100%;
    min-width: 0;
  }

  .create-actions {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    grid-column: 1 / -1;
  }

  .create > p {
    grid-column: 1 / -1;
    margin: 0;
    font-size: 0.875rem;
  }

  .create-status,
  .info {
    color: var(--muted);
    font-size: 0.875rem;
  }

  .tag-list {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
    border-top: 1px solid var(--border);
  }

  .tag-list li {
    display: grid;
    gap: 0.125rem;
    padding: 0.5rem 0;
    border-bottom: 1px solid var(--border);
    overflow-wrap: anywhere;
  }

  .tag-name {
    font-weight: 600;
  }

  .tag-description {
    color: var(--muted);
    font-size: 0.875rem;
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

  .reason {
    flex-basis: 100%;
    font-size: 0.875rem;
  }

  .notice {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
