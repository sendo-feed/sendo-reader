<script lang="ts">
  import { toSafeHttpUrl } from "@sendo-reader/core";
  import { tick } from "svelte";
  import { reloadGuard } from "../lib/reload-guard.svelte";
  import { useYouTubePlayers, type YouTubeVideo } from "../lib/youtube.svelte";
  import { firstImage, textLength, type YouTubeLink } from "../lib/youtube-split";
  import Icon from "./Icon.svelte";
  import RemoteImage from "./RemoteImage.svelte";

  /**
   * 記事の中の YouTube の動画（docs/decisions/embeds.md の 8〜11）。sendo が印を付けたリンクを、置かれた
   * 入れ物の幅いっぱいの 16:9 の枠と、その下の「Open on YouTube」に替える。リンクの文字は出さない。
   *
   * - 枠には、リンクの中の先頭の画像（sendo の中継のサムネイル）を枠いっぱいに出し、その上に再生の
   *   ボタンを重ねる。押せるのは再生のボタンだけ。サムネイルがなければ、同じ枠に再生のボタンだけ
   * - 隔離フレームのオリジンが未設定のときと、オフラインのときは、再生のボタンを出さない。サムネイルも
   *   なければ、枠を出さずに「Open on YouTube」だけ
   * - 押したら、同じ枠に隔離フレームの iframe を出す（いつ外すかは lib/youtube.svelte.ts が決める）。
   *   押す前と後で枠の大きさは変わらないので、その下の本文は動かない
   * - 押したら、フォーカスを「Open on YouTube」に移す（ボタンが消えて、フォーカスを見失わないように）。
   *   プレイヤーの iframe は Tab キーの順に入れない
   *
   * 閲覧の記録のかたまりの文字数は、リンクの文字で数える（data-depth-length。activity.md の 3）
   */
  let { link }: { link: YouTubeLink } = $props();

  const href = $derived(toSafeHttpUrl(link.href));
  const thumbnail = $derived(firstImage(link.children));
  const length = $derived(textLength(link.children));
  const players = useYouTubePlayers();
  let element = $state<HTMLElement>();
  let video = $state<YouTubeVideo | null>(null);
  let openLink = $state<HTMLAnchorElement>();

  $effect(() => {
    if (players === null || element === undefined) return;
    const added = players.add(link.youtube, element);
    video = added;
    return () => {
      players.remove(added);
      video = null;
    };
  });

  const playing = $derived(video !== null && video.src !== null);
  const playable = $derived(video !== null && (players?.playable ?? false));
  /** サムネイルを読み込めなかった（オフラインで画像のキャッシュにない、など）。その URL */
  let failedThumbnail = $state<string | null>(null);
  const showsThumbnail = $derived(
    thumbnail !== null && thumbnail.src !== undefined && failedThumbnail !== thumbnail.src,
  );
  /**
   * 枠を出すか。プレイヤーを出しているか、サムネイルか再生のボタンがあれば出す。サムネイルを読み込め
   * なかったときは、ないものとして扱う（何も出ない枠を残さない）
   */
  const framed = $derived(playing || showsThumbnail || playable);

  /**
   * 再生している間は、読み込み直すと消えるものを出している印を付ける（docs/decisions/ui.md の 5）。
   * 裏で音だけ聞いている間に、新しい版への切り替えで再生が切れないように
   */
  $effect(() => (playing ? reloadGuard.hold() : undefined));

  async function play(): Promise<void> {
    video?.play();
    await tick();
    // 枠の大きさは変わらないので、移しても本文は動かない。リンクが画面の外にあっても、スクロールさせない
    openLink?.focus({ preventScroll: true });
  }
</script>

<!-- data-depth-length は、lib/article-view-tracker.ts の DEPTH_LENGTH_ATTRIBUTE -->
<div class="youtube" data-depth-length={length} bind:this={element}>
  {#if framed}
    <div class="frame">
      {#if video !== null && video.src !== null}
        {#key video.attempt}
          <iframe
            src={video.src}
            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
            referrerpolicy="no-referrer"
            title="YouTube の動画"
            tabindex="-1"
            onload={(event) => {
              if (event.currentTarget instanceof HTMLIFrameElement)
                video?.hello(event.currentTarget);
            }}
          ></iframe>
        {/key}
      {:else}
        {#if thumbnail !== null && showsThumbnail}
          <RemoteImage
            src={thumbnail.src ?? null}
            alt={thumbnail.alt ?? ""}
            onfail={() => (failedThumbnail = thumbnail.src ?? null)}
          />
        {/if}
        {#if playable}
          <button type="button" class="play" aria-label="YouTube の動画を再生する" onclick={play}>
            <Icon name="play" filled />
          </button>
        {/if}
      {/if}
    </div>
  {/if}
  {#if video?.failed}
    <p class="failed" role="status">動画を読み込めませんでした。</p>
  {/if}
  {#if href !== null}
    <a class="open" {href} target="_blank" rel="noopener noreferrer nofollow" bind:this={openLink}>
      <Icon name="external" />
      <span>Open on YouTube</span>
    </a>
  {/if}
</div>

<style>
  .youtube {
    margin: 0 0 1.25em;
  }

  /* 入れ物の幅いっぱいの 16:9。押す前と後で、大きさを変えない */
  .frame {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    margin-bottom: 0.5em;
    overflow: hidden;
    border-radius: var(--radius-small);
    background: var(--surface);
  }

  .frame :global(img) {
    position: absolute;
    inset: 0;
  }

  iframe {
    position: absolute;
    inset: 0;
    display: block;
    width: 100%;
    height: 100%;
    margin: 0;
    border: 0;
  }

  .play {
    position: absolute;
    top: 50%;
    left: 50%;
    display: grid;
    place-items: center;
    width: 4rem;
    height: 4rem;
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.65);
    color: #fff;
    font-size: 1.5rem;
    transform: translate(-50%, -50%);
    cursor: pointer;
  }

  /* app.css のボタンの hover の色（button:hover:not(:disabled)）で、塗り替えない */
  .play:hover:not(:disabled),
  .play:active {
    background: rgb(0 0 0 / 0.8);
  }

  .play :global(.icon) {
    width: 1em;
    height: 1em;
    /* 三角の重心を、円の真ん中に寄せる */
    margin-left: 0.15em;
  }

  .failed {
    margin: 0 0 0.25em;
    color: var(--danger);
    font-size: 0.875em;
    line-height: 1.6;
  }

  .open {
    display: inline-flex;
    align-items: center;
    gap: 0.375em;
    font-size: 0.875em;
    line-height: 1.6;
    text-decoration: none;
  }

  .open:hover span {
    text-decoration: underline;
  }

  .open :global(.icon) {
    width: 1.125em;
    height: 1.125em;
  }
</style>
