<script lang="ts">
  import ApiVersionNotice from "./components/ApiVersionNotice.svelte";
  import LeaveStalled from "./components/LeaveStalled.svelte";
  import NotificationSuggestion from "./components/NotificationSuggestion.svelte";
  import UpdateReady from "./components/UpdateReady.svelte";
  import VersionMismatch from "./components/VersionMismatch.svelte";
  import { apiVersionNotice } from "./lib/app/api-version-notice.svelte";
  import { reloadGuard } from "./lib/app/reload-guard.svelte";
  import { selectNotice, updateNotice } from "./lib/app/update-notice.svelte";
  import { useReader } from "./lib/context";
  import { canReloadPage } from "./lib/reload-paths";
  import { router } from "./lib/router.svelte";
  import Login from "./routes/Login.svelte";
  import Reader from "./routes/Reader.svelte";

  const state = useReader();
  const notice = $derived(
    selectNotice({
      leaveStalled: state.leaveStalled,
      versionMismatch: state.versionMismatch !== null,
      apiVersion: apiVersionNotice.visible !== null,
      update: updateNotice.visible,
      // 画面を移ったとき、読み込み直すと消えるものを出し始めた ／ 閉じたときに決め直す
      canReload: canReloadPage(router.url.pathname, reloadGuard.held),
    }),
  );
</script>

{#if notice.top === "leaveStalled"}
  <LeaveStalled />
{:else if notice.top === "versionMismatch" && state.versionMismatch !== null}
  <VersionMismatch error={state.versionMismatch} />
{:else if notice.top === "apiVersion" && apiVersionNotice.visible !== null}
  <ApiVersionNotice kind={apiVersionNotice.visible} signedIn={state.signedIn === true} />
{/if}
{#if notice.update !== null}
  <UpdateReady failed={notice.update === "failed"} />
{/if}
<!-- このタブが使えないことを言う知らせが出ている間は、通知の勧めを出さない -->
{#if state.signedIn && notice.top !== "leaveStalled" && notice.top !== "versionMismatch"}
  <NotificationSuggestion />
{/if}
{#if state.signedIn === null}
  <p class="starting" aria-live="polite">Loading…</p>
{:else if state.signedIn}
  <Reader />
{:else}
  <Login />
{/if}

<style>
  .starting {
    padding: 2rem;
    color: var(--muted);
  }
</style>
