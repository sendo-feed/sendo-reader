<script lang="ts">
  import {
    ApiError,
    AuthorizationError,
    type AuthorizationRequest,
    type User,
  } from "@sendo-reader/core";
  import { onMount } from "svelte";
  import ApiVersionNotice from "../components/ApiVersionNotice.svelte";
  import { apiVersionNotice } from "../lib/app/api-version-notice.svelte";
  import { describeError } from "../lib/errors";
  import { truncate } from "../lib/format";
  import { AUTHORIZE_PATH } from "../lib/reload-paths";
  import { account, accountAs } from "../lib/settings/account";
  import { saveAuthorizeQuery, takeAuthorizeQuery } from "../lib/settings/authorize";
  import { goToSignIn } from "../lib/settings/login";

  /**
   * OAuth の許可の画面（docs/decisions/account.md の 5、sendo の docs/decisions/mcp.md の 4）。
   *
   * sendo のセッションだけで動き、reader の手元のデータ（ログインしたユーザー、同期）は使わない。DB のワーカーも
   * 起こさない。求め（リクエストの確かめ、許可・拒否の送信）には、/me で確かめて画面に出したアカウントを名乗る。
   * 違うと断られたら（user_mismatch）、誤りを出してどこへも移らず、/me を聞き直して出すアカウントを今のものにする。
   * 断られた求めは自動で送り直さない（docs/decisions/account.md の 5）。
   * アプリの情報源を表示する。公開文書の照合は提供元の本人確認ではない。
   * 許可か拒否かは、毎回、利用者が押して決め、sendo が返したリダイレクト先へだけ移る。
   * 読み取りには、閲覧の記録と開いたリンク先も含む（sendo の docs/decisions/mcp.md の 6）。
   */
  type View =
    | { kind: "loading" }
    | { kind: "ready"; request: AuthorizationRequest; user: User }
    /** ログインしていない */
    | { kind: "signIn" }
    /** 認可のリクエストが正しくなく、クライアントに返す先もない。どこへも移らない */
    | { kind: "invalid"; message: string }
    /** sendo で OAuth を使う設定がない */
    | { kind: "disabled" }
    /** 認可のリクエストがない */
    | { kind: "missing" }
    /** 届かないなど。やり直せる */
    | { kind: "failed"; message: string }
    /** クライアントへ移っている */
    | { kind: "leaving" };

  const query = takeAuthorizeQuery(location.search);
  // ログインから戻ってきたら、置いておいたクエリを URL に戻す（読み込み直しても続けられるように）
  if (query !== null && location.search !== query) {
    history.replaceState(null, "", `${AUTHORIZE_PATH}${query}`);
  }

  let view = $state<View>(query === null ? { kind: "missing" } : { kind: "loading" });
  let busy = $state(false);
  let decideError = $state<string | null>(null);

  const INVALID: Record<string, string> = {
    invalid_client: "つなごうとしているアプリを確かめられませんでした。",
    invalid_redirect_uri: "許可したあとに戻る先が、アプリに登録されたものと違います。",
  };

  onMount(() => {
    void check();
  });

  async function check() {
    if (query === null) return;
    view = { kind: "loading" };
    try {
      // 許可するアカウントが分かるまで、許可の操作は出さない（分からなければ、やり直してもらう）。リクエストの
      // 確かめにも、そのアカウントを名乗る
      const user = await account.me();
      const request = await accountAs(user.id).checkAuthorization(query);
      view = { kind: "ready", request, user };
    } catch (error) {
      if (!isUserMismatch(error)) {
        handle(error);
        return;
      }
      // 確かめている間にアカウントが替わった。/me を聞き直し（401 ならログインに回す）、やり直してもらう。
      // やり直したら、今のアカウントで確かめ直す
      try {
        await account.me();
        view = { kind: "failed", message: ACCOUNT_REPLACED };
      } catch (failure) {
        handle(failure);
      }
    }
  }

  async function decide(approved: boolean) {
    if (query === null || busy || view.kind !== "ready") return;
    const shown = view;
    busy = true;
    decideError = null;
    try {
      // 出したアカウントを名乗って送る。別のタブで別のアカウントにログインし直されていたら、sendo が何もせずに
      // 断るので、出したものと違うアカウントで許可しない（docs/decisions/account.md の 5）
      leave(await accountAs(shown.user.id).decideAuthorization(query, approved));
    } catch (error) {
      if (isUserMismatch(error)) {
        // 送り直さない。/me を聞き直して今のアカウントを出し、利用者に改めて選んでもらう。聞き直せなければ
        // （401 はログインに回す、届かないなどはやり直す手段を出す）、前に出したアカウントのまま送れるようにはしない
        try {
          accountReplaced(shown, await account.me());
          return;
        } catch (failure) {
          busy = false;
          handle(failure);
          return;
        }
      }
      busy = false;
      // 届かないなどなら、この画面のまま、もう一度押せるようにする
      if (error instanceof ApiError && (error.kind === "network" || error.kind === "server")) {
        decideError = describeError(error);
      } else {
        handle(error);
      }
    }
  }

  const ACCOUNT_REPLACED =
    "ログインしているアカウントが替わりました。許可するアカウントを確かめてから、もう一度選んでください。";

  function isUserMismatch(error: unknown): boolean {
    return error instanceof ApiError && error.kind === "user_mismatch";
  }

  /** ログインしているアカウントが、出したものから替わっていた。今のアカウントを出し、選び直してもらう */
  function accountReplaced(shown: Extract<typeof view, { kind: "ready" }>, current: User) {
    view = { ...shown, user: current };
    decideError = ACCOUNT_REPLACED;
    busy = false;
  }

  function handle(error: unknown) {
    if (error instanceof AuthorizationError) {
      if (error.redirectTo !== null) {
        // 誤りをクライアントに返す（sendo が返した先へだけ移る）
        leave(error.redirectTo);
      } else {
        view = {
          kind: "invalid",
          message: INVALID[error.code] ?? "許可のリクエストが正しくありません。",
        };
      }
    } else if (error instanceof ApiError && error.kind === "unauthorized") {
      view = { kind: "signIn" };
    } else if (error instanceof ApiError && error.code === "oauth_disabled") {
      view = { kind: "disabled" };
    } else {
      view = { kind: "failed", message: describeError(error) };
    }
  }

  function leave(url: string) {
    view = { kind: "leaving" };
    location.assign(url);
  }

  /** ログインに回し、この画面に戻す（クエリは、そのタブの sessionStorage に置く） */
  function signIn() {
    if (query === null) return;
    saveAuthorizeQuery(query);
    goToSignIn(AUTHORIZE_PATH);
  }
</script>

<!-- sendo に版で断られたら知らせる（docs/decisions/local-first.md の 7。この画面には残す操作がない） -->
{#if apiVersionNotice.visible !== null}
  <ApiVersionNotice kind={apiVersionNotice.visible} signedIn={false} />
{/if}
<main class="authorize">
  {#if view.kind === "ready"}
    {@const client = view.request.client}
    <h1>sendo へのアクセスを許可しますか？</h1>
    <p class="lead">
      <strong class="client">{truncate(client.name ?? `ID: ${client.id}`)}</strong>
      が、あなたの sendo を使おうとしています。
    </p>
    <dl>
      <dt>アプリ情報</dt>
      {#if client.kind === "registered"}
        <dd class="warn">動的登録。名前は自己申告で未確認です。</dd>
      {:else}
        <dd>{truncate(client.host ?? "")} の公開文書で ID と戻り先を照合</dd>
      {/if}
      <dt>許可したあとに戻る先</dt>
      <dd>{truncate(view.request.redirectHost)}</dd>
      <dt>許可すること</dt>
      <dd>
        <ul>
          <!-- sendo が返す範囲は read または read write -->
          <li>購読、フォルダ、ワークスペース、記事、未読の数を読む</li>
          <li>記事を開いた日時、読書時間、どこまで読んだか、開いたリンク先を読む</li>
          <li>ベルの設定、タグの候補と却下した候補を読む</li>
          {#if view.request.scopes.includes("write")}
            <li>購読する・やめる、既読やスターを付けるなど、変更する</li>
          {/if}
        </ul>
      </dd>
      <dt>許可するアカウント</dt>
      <dd>{view.user.email}</dd>
    </dl>
    {#if view.request.loopbackRedirect}
      <p class="warn">
        戻る先はこの端末です。この端末で動いているほかのアプリも、許可を受け取れます。心当たりがなければ拒否してください。
      </p>
    {/if}
    <p class="hint">許可は設定で取り消せます。</p>
    <div class="actions">
      <button type="button" class="primary" onclick={() => decide(true)} disabled={busy}>
        許可する
      </button>
      <button type="button" onclick={() => decide(false)} disabled={busy}>拒否する</button>
    </div>
    {#if decideError !== null}
      <p class="error" role="alert">{decideError}</p>
    {/if}
  {:else}
    <h1>sendo へのアクセスの許可</h1>
    {#if view.kind === "loading"}
      <p class="hint" aria-live="polite">確かめています…</p>
    {:else if view.kind === "leaving"}
      <p class="hint" aria-live="polite">アプリに戻っています…</p>
    {:else if view.kind === "signIn"}
      <p>許可するには、sendo にログインしてください。ログインしたら、この画面に戻ります。</p>
      <div class="actions">
        <button type="button" class="primary" onclick={signIn}>ログインして続ける</button>
      </div>
    {:else if view.kind === "invalid"}
      <p class="error" role="alert">{view.message}</p>
      <p class="hint">アプリに戻ってやり直してください。</p>
    {:else if view.kind === "disabled"}
      <p class="error" role="alert">この sendo では、OAuth でつなぐ設定がされていません。</p>
      <p class="hint">MCP 用のトークンを、sendo-reader の設定の画面で発行して使ってください。</p>
    {:else if view.kind === "missing"}
      <p class="error" role="alert">許可のリクエストがありません。</p>
      <p class="hint">アプリに戻ってやり直してください。</p>
    {:else if view.kind === "failed"}
      <p class="error" role="alert">{view.message}</p>
      <div class="actions">
        <button type="button" onclick={check}>やり直す</button>
      </div>
    {/if}
  {/if}
</main>

<style>
  .authorize {
    display: grid;
    gap: 0.75rem;
    max-width: 32rem;
    margin: 3rem auto;
    padding: 0 1rem 3rem;
  }

  h1 {
    margin: 0;
    font-size: 1.4rem;
  }

  p {
    margin: 0;
  }

  .client {
    overflow-wrap: anywhere;
  }

  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.25rem 1rem;
    margin: 0;
  }

  dt {
    color: var(--muted);
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  ul {
    margin: 0;
    padding-left: 1.25rem;
  }

  .warn {
    padding: 0.5rem 0.75rem;
    border-left: 3px solid var(--danger);
    background: var(--surface);
  }

  .hint {
    color: var(--muted);
    font-size: 0.9rem;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .primary {
    font-weight: 600;
  }

  .error {
    color: var(--danger);
  }
</style>
