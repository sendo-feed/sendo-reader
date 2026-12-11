<script lang="ts" module>
  import type { EmbedPage } from "../lib/embeds/embed-players.svelte";

  /** サービスごとの出し方（docs/decisions/embeds.md の 8〜11、13〜16） */
  export type EmbedService = {
    page: EmbedPage;
    /** 「Open on …」に出すサービスの名前 */
    name: string;
    /** 隔離フレームの iframe の title */
    title: string;
    /** 隔離フレームの iframe の allow（隔離フレームの中の iframe と同じもの） */
    allow: string;
    /** 押すボタンの読み上げの名前 */
    action: string;
    /** 読み込めなかったときの文 */
    failed: string;
    /**
     * 枠を表紙に合わせるか（Speaker Deck）。合わせるときは、枠の縦横比を表紙の画像の縦横比にし、表紙を
     * 読めなかったときは、表紙がないものとして扱う。合わせないとき（YouTube）は、16:9 に固定する
     */
    cover: boolean;
  };

  export const YOUTUBE: EmbedService = {
    page: "youtube",
    name: "YouTube",
    title: "YouTube の動画",
    allow: "autoplay; fullscreen; encrypted-media; picture-in-picture",
    action: "YouTube の動画を再生する",
    failed: "動画を読み込めませんでした。",
    cover: false,
  };

  export const SPEAKERDECK: EmbedService = {
    page: "speakerdeck",
    name: "Speaker Deck",
    title: "Speaker Deck のスライド",
    allow: "fullscreen",
    action: "Speaker Deck のスライドを開く",
    failed: "スライドを読み込めませんでした。",
    cover: true,
  };
</script>

<script lang="ts">
  import { toSafeHttpUrl } from "@sendo-reader/core";
  import { tick } from "svelte";
  import { type EmbedPlayer, useEmbedPlayers } from "../lib/embeds/embed-players.svelte";
  import { type EmbedLink, firstImage, textLength } from "../lib/embeds/embed-split";
  import { DEFAULT_SLIDE_ASPECT_RATIO, slideAspectRatio } from "../lib/embeds/speakerdeck";
  import Icon from "./Icon.svelte";
  import RemoteImage from "./RemoteImage.svelte";

  /**
   * 記事の中の埋め込み（YouTube の動画と Speaker Deck のスライド。docs/decisions/embeds.md の 8〜11、
   * 13〜16）。sendo が印を付けたリンクを、置かれた入れ物の幅いっぱいの枠と、その下の「Open on …」に
   * 替える。リンクの文字は出さない。
   *
   * - 枠には、リンクの中の先頭の画像（sendo の中継のサムネイルか表紙）を枠いっぱいに出し、その上に押す
   *   ボタン（再生 ／「開く」）を重ねる。押せるのはボタンだけ。画像がなければ、同じ枠にボタンだけ
   * - 枠の縦横比は、YouTube は 16:9。Speaker Deck は表紙の画像の縦横比（表紙がない、読めない、まだ
   *   読めていない、範囲の外なら 16:9。lib/embeds/speakerdeck.ts）で、押したあとは変えない
   * - 隔離フレームのオリジンが未設定のときと、オフラインのときは、押すボタンを出さない。画像も
   *   なければ（Speaker Deck は、読めないときも）、枠を出さずに「Open on …」だけ
   * - 押したら、同じ枠に隔離フレームの iframe を出す（いつ外すかは lib/embeds/embed-players.svelte.ts が
   *   決める）。押す前と後で枠の大きさは変わらないので、その下の本文は動かない
   * - 押したら、フォーカスを「Open on …」に移す（ボタンが消えて、フォーカスを見失わないように）。
   *   プレイヤーの iframe は Tab キーの順に入れない
   *
   * 閲覧の記録のかたまりの文字数は、リンクの文字で数える（data-depth-length。activity.md の 3）
   *
   * YouTube の動画（docs/decisions/embeds.md の 8〜12）と
   * Speaker Deck のスライド（docs/decisions/embeds.md の 13〜17）の、サービスごとの違いは、このファイルの
   * YOUTUBE と SPEAKERDECK に置く
   */
  let { link, id, service }: { link: EmbedLink; id: string; service: EmbedService } = $props();

  const href = $derived(toSafeHttpUrl(link.href));
  const image = $derived(firstImage(link.children));
  const length = $derived(textLength(link.children));
  const players = useEmbedPlayers();
  let element = $state<HTMLElement>();
  let player = $state<EmbedPlayer | null>(null);
  let openLink = $state<HTMLAnchorElement>();
  /** 表紙の画像の縦横比（Speaker Deck。読めるまでは null） */
  let coverRatio = $state<number | null>(null);
  /** 表紙の画像を読めなかった（Speaker Deck） */
  let coverFailed = $state(false);

  $effect(() => {
    if (players === null || element === undefined) return;
    const added = players.add(service.page, id, element);
    player = added;
    return () => {
      players.remove(added);
      player = null;
    };
  });

  const playing = $derived(player !== null && player.src !== null);
  const playable = $derived(player !== null && (players?.playable ?? false));
  /** 枠に出す画像があるか */
  const hasImage = $derived(image !== null && !(service.cover && coverFailed));
  /** 枠を出すか。プレイヤーを出しているか、画像か押すボタンがあれば出す */
  const framed = $derived(playing || hasImage || playable);
  /**
   * 枠の縦横比。押したあとは、押す前の画像が消えて新しく読み込まないので、押したときの値のまま
   * 変わらない
   */
  const aspectRatio = $derived(
    service.cover && coverRatio !== null ? coverRatio : DEFAULT_SLIDE_ASPECT_RATIO,
  );

  function loaded(loadedImage: HTMLImageElement): void {
    if (!service.cover || playing) return;
    coverFailed = false;
    coverRatio = slideAspectRatio(loadedImage.naturalWidth, loadedImage.naturalHeight);
  }

  function failed(): void {
    if (!service.cover) return;
    coverFailed = true;
    coverRatio = null;
  }

  async function play(): Promise<void> {
    player?.play();
    await tick();
    // 枠の大きさは変わらないので、移しても本文は動かない。リンクが画面の外にあっても、スクロールさせない
    openLink?.focus({ preventScroll: true });
  }
</script>

<!-- data-depth-length は、lib/article/article-view-tracker.ts の DEPTH_LENGTH_ATTRIBUTE -->
<div class={service.page} data-depth-length={length} bind:this={element}>
  {#if framed}
    <div class="frame" style:aspect-ratio={aspectRatio}>
      {#if player !== null && player.src !== null}
        {#key player.attempt}
          <iframe
            src={player.src}
            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            allow={service.allow}
            referrerpolicy="no-referrer"
            title={service.title}
            tabindex="-1"
            onload={(event) => {
              if (event.currentTarget instanceof HTMLIFrameElement)
                player?.hello(event.currentTarget);
            }}
          ></iframe>
        {/key}
      {:else}
        {#if image !== null}
          <RemoteImage
            src={image.src ?? null}
            alt={image.alt ?? ""}
            onloaded={loaded}
            onfailed={failed}
          />
        {/if}
        {#if playable}
          <button type="button" class="play" aria-label={service.action} onclick={play}>
            <Icon name="play" filled />
          </button>
        {/if}
      {/if}
    </div>
  {/if}
  {#if player?.failed}
    <p class="failed" role="status">{service.failed}</p>
  {/if}
  {#if href !== null}
    <a class="open" {href} target="_blank" rel="noopener noreferrer nofollow" bind:this={openLink}>
      <Icon name="external" />
      <span>Open on {service.name}</span>
    </a>
  {/if}
</div>

<style>
  .youtube,
  .speakerdeck {
    margin: 0 0 1.25em;
  }

  /*
   * 入れ物の幅いっぱい。縦横比は style:aspect-ratio で付ける（YouTube は 16:9、Speaker Deck は表紙の
   * 縦横比）。押す前と後で、大きさを変えない
   */
  .frame {
    position: relative;
    width: 100%;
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
