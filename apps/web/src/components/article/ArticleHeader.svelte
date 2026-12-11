<script lang="ts">
  import type { Article } from "@sendo-reader/core";
  import type { ArticleTags } from "../../lib/article/article-tags.svelte";
  import type { ArticleTranslation } from "../../lib/article/article-translation.svelte";
  import { articleTranslationLabel, translationFailureText } from "../../lib/article/translation";
  import { useReader } from "../../lib/context";
  import { RETRANSLATION_FAILED, TRANSLATION_FAILED } from "../../lib/errors";
  import { formatDateTime } from "../../lib/format";
  import { handleLink, viewHref } from "../../lib/router.svelte";
  import Icon from "../Icon.svelte";
  import TranslationLabel from "../TranslationLabel.svelte";

  /**
   * 記事の画面（../ArticleView.svelte）の見出し：フィード、タイトル（元の記事へのリンク）、日時と著者、
   * 翻訳の状態と Translate、付いているタグ、翻訳を頼めなかった・訳せなかった理由
   */
  let {
    article,
    link,
    translation,
    tags,
    online,
  }: {
    article: Article;
    /** 元の記事の URL（http ／ https のものだけ。記事のデータは信頼できない） */
    link: string | null;
    translation: ArticleTranslation;
    tags: ArticleTags;
    /** オフラインのときは翻訳を頼めない（docs/decisions/translation.md の 6） */
    online: boolean;
  } = $props();

  const reader = useReader();
  // 元の言語と翻訳の状態の枠。Translated なら、訳したモデルと思考量の枠を足す（docs/decisions/translation.md
  // の 1）。出している本文ではなく、届いた翻訳（手元の DB）から出す
  const translationChips = $derived(articleTranslationLabel(article.translation));
  // 訳せなかった理由の文（決定の 1）。頼んだ印のある間は、状態が translating なので出さない
  const failureText = $derived(translationFailureText(article.translation));
  const feedHref = $derived(viewHref({ kind: "feed", id: article.feedId }));
</script>

<header>
  <p class="meta">
    <a class="feed" href={feedHref} onclick={(e) => handleLink(e, feedHref)}>
      {reader.feedTitle(article.feedId)}
    </a>
  </p>
  <h1>
    {#if link !== null}
      <a
        class="original-title"
        href={link}
        target="_blank"
        rel="noopener noreferrer"
        title="Open original (v)"
      >
        {translation.heading ?? "(Untitled)"}
        <Icon name="external" />
      </a>
    {:else}
      {translation.heading ?? "(Untitled)"}
    {/if}
  </h1>
  <p class="meta">
    <time datetime={new Date(article.publishedAt).toISOString()}>
      {formatDateTime(article.publishedAt)}
    </time>
    {#if article.author !== null}
      <span>・ {article.author}</span>
    {/if}
    {#if translationChips !== null}
      <!-- 枠で分かれるので、区切りの「・」は付けない。入りきらなければ、ラベルごと次の行に送る -->
      <TranslationLabel chips={translationChips} />
    {/if}
    {#if translation.canTranslate}
      <!-- 訳文のない記事を、押したときだけ訳してもらう（ラベルのすぐ横。決定の 4） -->
      <button
        type="button"
        class="translate"
        disabled={translation.translating || !online}
        title={online ? "Translate (t)" : "オフラインのときは訳してもらえません"}
        onclick={() => translation.translate()}
      >
        Translate
      </button>
    {/if}
  </p>
  {#if tags.all.length > 0}
    <!-- 付いているタグと、タグの窓を開くボタン。タグがなければ何も出さない（決定の 5） -->
    <div class="tags-row">
      {#if tags.attached.length > 0}
        <ul class="tags" aria-label="Tags">
          {#each tags.attached as tag (tag.tagId)}
            <li>
              <span>{tag.name}</span>
              <button
                type="button"
                class="remove-tag"
                aria-label={`Remove ${tag.name}`}
                title="Remove tag"
                onclick={() => tags.change(tag.tagId, "off")}
              >
                <Icon name="close" />
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      <button
        type="button"
        class="icon-button edit-tags"
        aria-label="Edit tags"
        title="Edit tags"
        aria-haspopup="dialog"
        aria-expanded={tags.dialogOpen}
        onclick={() => (tags.dialogOpen = true)}
      >
        <Icon name="tag" />
      </button>
    </div>
  {/if}
  {#if translation.error !== null}
    <p class="content-note" role="alert">{translation.error}</p>
  {:else if article.translationRequest === "failed" &&
    !translation.translating &&
    failureText === null}
    <!-- 訳し直しの失敗では、もとの訳文（translated）に戻っている。その場の翻訳で理由が
      届いていれば、下の理由の文だけを出す（決定の 6。同じことを 2 つ出さない） -->
    <p class="content-note" role="alert">
      {article.translation?.status === "translated" ? RETRANSLATION_FAILED : TRANSLATION_FAILED}
    </p>
  {/if}
  {#if failureText !== null}
    <!-- 訳せなかった理由（決定の 1）。この端末で頼んで訳せなかったときは、知らせる -->
    <p
      class="content-note translation-failure"
      role={article.translationRequest === "failed" ? "alert" : null}
    >
      {failureText}
    </p>
  {/if}
</header>

<style>
  h1 {
    margin: 0.375rem 0 0.5rem;
    font-size: 1.625rem;
    line-height: 1.4;
    letter-spacing: 0.01em;
    overflow-wrap: anywhere;
  }

  .meta {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }

  /* 記事に付いているタグ。名前は文字のまま出す（利用者が付けた名前でも、HTML として扱わない） */
  .tags-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.375rem;
    margin-top: 0.5rem;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .tags li {
    display: inline-flex;
    align-items: center;
    gap: 0.125rem;
    min-width: 0;
    padding: 0.0625rem 0.125rem 0.0625rem 0.5rem;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    color: var(--muted);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }

  /* 押せる大きさは 24px 以上にする */
  .remove-tag {
    display: inline-grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: none;
    color: var(--faint);
    cursor: pointer;
  }

  .remove-tag:hover {
    background: var(--hover);
    color: var(--text);
  }

  .remove-tag :global(svg) {
    width: 0.75rem;
    height: 0.75rem;
  }

  .edit-tags :global(svg) {
    width: 1rem;
    height: 1rem;
  }

  .feed {
    color: var(--accent);
    font-weight: 600;
    text-decoration: none;
  }

  .feed:hover {
    text-decoration: underline;
  }

  header {
    margin-bottom: 1.5rem;
    padding-bottom: 1.25rem;
    border-bottom: 1px solid var(--border);
  }

  .content-note {
    margin: 0 0 1.25em;
    color: var(--muted);
    font-size: 0.875rem;
  }

  /* Translate はラベルの横に、メタと同じ大きさの文字で出す（決定の 4） */
  .translate {
    margin-left: 0.375rem;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    cursor: pointer;
  }

  .translate:disabled {
    color: var(--faint);
    cursor: default;
  }

  .original-title {
    color: inherit;
    text-decoration: none;
  }

  .original-title:hover {
    text-decoration: underline;
  }

  .original-title :global(.icon) {
    display: inline;
    width: 0.65em;
    height: 0.65em;
    color: var(--muted);
  }

  @media (max-width: 56rem) {
    h1 {
      font-size: 1.375rem;
    }
  }
</style>
