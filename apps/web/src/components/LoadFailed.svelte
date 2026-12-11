<script lang="ts">
  import { reloadGuard } from "../lib/app/reload-guard.svelte";

  /**
   * 開いたときに読み込む画面を読み込めなかったときの表示（docs/decisions/ui.md の 5）。出している間は、
   * 読み込み直すと消えるものを出している画面と同じに扱い（reloadGuard の印）、自動では読み込み直さず、
   * 新しい版の知らせも出さない（Reload を 2 か所に出さない）
   */
  $effect(() => reloadGuard.hold());
</script>

<div class="load-failed" role="alert">
  <p>この画面を読み込めませんでした。読み込み直してください。</p>
  <button type="button" onclick={() => location.reload()}>Reload</button>
</div>

<style>
  .load-failed {
    display: grid;
    gap: 0.75rem;
    justify-items: start;
    padding: 2rem 2.5rem;
  }

  .load-failed p {
    margin: 0;
  }

  @media (max-width: 56rem) {
    .load-failed {
      padding: 1.5rem 1rem;
    }
  }
</style>
