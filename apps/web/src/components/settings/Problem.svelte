<script lang="ts">
  import { ApiError } from "@sendo-reader/core";
  import { useReader } from "../../lib/context";
  import { describeError } from "../../lib/errors";
  import { isAccountChanged } from "../../lib/settings/account";
  import { startSignIn } from "../../lib/settings/login";

  /** sendo に聞けなかったときの表示。届かなければ読み込み直し、セッションが切れていればログインし直す */
  let {
    error,
    retry,
    retryLabel = "Reload",
    busy = false,
  }: { error: unknown; retry: () => void; retryLabel?: string; busy?: boolean } = $props();

  const reader = useReader();
  // ユーザーが替わったとき（account_changed）は、ログインは切れていないので、ログインし直しを促さない
  const unauthorized = $derived(
    error instanceof ApiError && error.kind === "unauthorized" && !isAccountChanged(error),
  );
  let signInError = $state<string | null>(null);

  async function signInAgain() {
    try {
      await startSignIn(reader);
    } catch (e) {
      signInError = describeError(e);
    }
  }
</script>

<div class="problem" role="alert">
  <p>{signInError ?? describeError(error)}</p>
  {#if unauthorized}
    <button type="button" onclick={signInAgain}>Sign in again</button>
  {:else}
    <button type="button" disabled={busy} onclick={retry}>{retryLabel}</button>
  {/if}
</div>

<style>
  .problem {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    color: var(--danger);
  }

  p {
    margin: 0;
  }
</style>
