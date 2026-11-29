<script lang="ts">
  import { account } from "../../lib/account";
  import { handleLink } from "../../lib/router.svelte";

  /**
   * System の画面の入口（docs/decisions/system.md の 1）。Settings を開いたときに、sendo の GET /me の isAdmin
   * で管理者かを聞き、管理者にだけ出す。isAdmin のない古い sendo、聞けないとき（オフラインなど）は出さない。
   * 管理者かは手元に覚えない
   */
  let isAdmin = $state(false);

  $effect(() => {
    const controller = new AbortController();
    account.isAdmin(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) isAdmin = value;
      },
      () => {},
    );
    return () => controller.abort();
  });
</script>

{#if isAdmin}
  <p class="system">
    <a href="/system" onclick={(event) => handleLink(event, "/system")}>System</a>
    <span>Sendo の裏の仕事の実行状況（管理者だけに出ています）</span>
  </p>
{/if}

<style>
  .system {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: baseline;
    margin: 0;
    font-size: 0.875rem;
  }

  span {
    color: var(--muted);
  }
</style>
