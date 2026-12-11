<script lang="ts">
  import {
    type ApiVersionKind,
    apiVersionMessage,
    apiVersionNotice,
  } from "../lib/app/api-version-notice.svelte";

  /**
   * sendo に版が合わないと断られて送れないことを知らせる（docs/decisions/ui.md の 5、local-first.md の 7）。
   * 読み込み直しても直らないので Reload は置かず、Dismiss で閉じられる。手元にユーザーがないとき（ログインの
   * 前）は、残す操作の文を除く
   */
  let { kind, signedIn }: { kind: ApiVersionKind; signedIn: boolean } = $props();
</script>

<div class="api-version" role="alert">
  <p>{apiVersionMessage(kind, signedIn)}</p>
  <button type="button" onclick={() => apiVersionNotice.dismiss()}>Dismiss</button>
</div>

<style>
  /* 版の違うタブの知らせ（VersionMismatch.svelte）と同じく、画面の上に浮かせ、失敗の色を使う */
  .api-version {
    position: fixed;
    top: calc(1rem + env(safe-area-inset-top, 0px));
    right: 1rem;
    left: 1rem;
    /* 読み終えたときのお祝い（z-index 5）より上に出す */
    z-index: 6;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: fit-content;
    max-width: min(36rem, calc(100vw - 2rem));
    margin-inline: auto;
    padding: 0.75rem 1rem;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    background: var(--raised);
    color: var(--text);
    font-size: 0.9375rem;
    box-shadow: var(--shadow);
  }

  p {
    margin: 0;
  }

  button {
    flex: none;
  }
</style>
