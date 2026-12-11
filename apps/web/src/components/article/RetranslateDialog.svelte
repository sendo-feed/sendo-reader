<script lang="ts">
  import type { ArticleTranslation } from "../../lib/article/article-translation.svelte";
  import Dialog from "../Dialog.svelte";

  /**
   * 訳し直しの確かめの窓（docs/decisions/translation.md の 5、6）。訳し直した訳文は、同じ元記事のほかの
   * 記事も含めて全員分を置き換えるので、確かめてから頼む。記事を替えたら閉じる（コントローラーの open）
   */
  let { translation, online }: { translation: ArticleTranslation; online: boolean } = $props();
</script>

<Dialog bind:open={translation.confirmOpen} title="Retranslate (High quality)">
  <p class="confirm">
    品質を優先するモデルで訳し直します。訳し直した訳文は、この記事と、同じ元記事のほかの記事を読むすべての人の訳文を置き換えます。訳し直せるのは
    1 回だけです。
  </p>
  <div class="choices">
    <button
      type="button"
      class="primary"
      disabled={!translation.canRetranslate || translation.translating || !online}
      onclick={() => translation.retranslate()}
    >
      Retranslate
    </button>
    <button type="button" class="link" onclick={() => (translation.confirmOpen = false)}>
      Cancel
    </button>
  </div>
</Dialog>

<style>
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
</style>
