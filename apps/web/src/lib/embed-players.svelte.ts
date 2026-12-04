/**
 * 記事の中の埋め込みのプレイヤー（YouTube の動画と Speaker Deck のスライド）を、押してから隔離フレームで
 * 出す（docs/decisions/embeds.md の 8〜11、13〜16）。
 *
 * 記事の画面（ArticleView）が 1 つ作り、本文の中の部品（YouTubeVideo、SpeakerDeckSlides）が、自分を
 * 登録する。サービスごとに違うのは、隔離フレームのページのパスだけ。
 *
 * - 押せる（再生 ／「開く」のボタンを出せる）のは、隔離フレームのオリジンが設定してあり、オンラインの
 *   とき。オフラインから online になったら、出す
 * - 押したら、その枠に隔離フレームの iframe を出す。同時に出すプレイヤーは、サービスを合わせて 1 つで、
 *   ほかを押したら、前のものの iframe を外して、押す前の形に戻す。表示範囲から出ても、押したあとに
 *   オフラインになっても外さない
 * - 押してから 10 秒たっても隔離フレームから「準備ができた」（sendo:embed:ready）が来なければ、iframe を
 *   外して押す前の形に戻し、読み込めなかったことを出す。もう一度押すか、ほかを押したら、その文を消す
 * - メッセージは、送り元のオリジンが隔離フレームのオリジンで、送り元の窓が、出しているプレイヤーの
 *   iframe のものだけを受ける
 */
import { getContext, setContext } from "svelte";

/** 押してから、これだけたっても「準備ができた」が来なければ、読み込めなかったことにする（ms） */
export const EMBED_READY_TIMEOUT_MS = 10_000;

/** 隔離フレームのページ（パス）。YouTube の動画は /youtube、Speaker Deck のスライドは /speakerdeck */
export type EmbedPage = "youtube" | "speakerdeck";

const HELLO = "sendo:embed:hello";
const READY = "sendo:embed:ready";

/** 本文の中の埋め込み 1 つ。部品は src と failed を見て、押す前の形とプレイヤーを出し分ける */
export class EmbedPlayer {
  /** 隔離フレームの iframe の src。null の間は、押す前の形（サムネイルや表紙と、押すボタン）を出す */
  src = $state<string | null>(null);
  /** 押した回数。部品は、これが替わるたびに iframe を作り直す */
  attempt = $state(0);
  /** 読み込めなかった（10 秒たっても準備ができなかった）。枠の下に、その文を出す */
  failed = $state(false);

  /** 読み込んでいる iframe（load のあと）。メッセージの送り元を確かめるのに使う */
  frame: HTMLIFrameElement | null = null;
  /** 準備ができた */
  ready = false;
  timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly page: EmbedPage,
    readonly id: string,
    readonly element: Element,
    readonly players: EmbedPlayers,
  ) {}

  /** 再生 ／「開く」のボタンを押した */
  play(): void {
    this.players.play(this);
  }

  /** 枠の load で、隔離フレームに挨拶する（送り先は、隔離フレームのオリジンだけ） */
  hello(frame: HTMLIFrameElement): void {
    const origin = this.players.origin;
    if (this.src === null || origin === null) return;
    this.frame = frame;
    frame.contentWindow?.postMessage({ type: HELLO }, origin);
  }
}

export class EmbedPlayers {
  /** 隔離フレームのオリジン。未設定なら null（押すボタンを出さない） */
  readonly origin: string | null;
  /** オンラインか。オフラインの間は、押す前の枠に押すボタンを出さない */
  online = $state(navigator.onLine);
  readonly #players = new Set<EmbedPlayer>();
  /** プレイヤーを出しているもの（サービスを合わせて、同時に 1 つ） */
  #playing: EmbedPlayer | null = null;

  constructor(origin: string | null) {
    this.origin = origin;
  }

  /** 押すボタン（再生 ／「開く」）を出せるか */
  get playable(): boolean {
    return this.origin !== null && this.online;
  }

  /** 窓のイベント（メッセージ、オンライン ／ オフライン）を受け始める。戻り値で止める */
  connect(): () => void {
    const onMessage = (event: MessageEvent) => this.#receive(event);
    const onOnline = () => {
      this.online = true;
    };
    const onOffline = () => {
      this.online = false;
    };
    this.online = navigator.onLine;
    window.addEventListener("message", onMessage);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      if (this.#playing !== null) this.#stop(this.#playing);
    };
  }

  /** 本文の中の埋め込み（YouTube の動画か Speaker Deck のスライド）を登録する */
  add(page: EmbedPage, id: string, element: Element): EmbedPlayer {
    const player = new EmbedPlayer(page, id, element, this);
    this.#players.add(player);
    return player;
  }

  /** 本文から消えた（本文の差し替え、記事の切り替え、記事を閉じた）。プレイヤーと時間を残さない */
  remove(player: EmbedPlayer): void {
    if (this.#playing === player) this.#stop(player);
    this.#players.delete(player);
  }

  /** 要素が、本文の中の埋め込み（のプレイヤーの iframe など）か */
  contains(element: Element): boolean {
    for (const player of this.#players) if (player.element.contains(element)) return true;
    return false;
  }

  /**
   * 押したもののプレイヤーを出す。前のもののプレイヤーは（サービスによらず）外し、読み込めなかった文も
   * 消す。押す前の形に押すボタンを出していないとき（未設定、オフライン）は、何もしない
   */
  play(player: EmbedPlayer): void {
    if (!this.playable || this.origin === null || !this.#players.has(player)) return;
    for (const other of this.#players) other.failed = false;
    if (this.#playing !== null) this.#stop(this.#playing);
    this.#playing = player;
    player.attempt += 1;
    player.frame = null;
    player.ready = false;
    // 渡すのは、動画かスライドの ID だけ
    player.src = `${this.origin}/${player.page}#id=${player.id}`;
    player.timer = setTimeout(() => this.#fail(player), EMBED_READY_TIMEOUT_MS);
  }

  /** プレイヤーを外して、押す前の形に戻す */
  #stop(player: EmbedPlayer): void {
    if (player.timer !== null) clearTimeout(player.timer);
    player.timer = null;
    player.frame = null;
    player.ready = false;
    player.src = null;
    if (this.#playing === player) this.#playing = null;
  }

  #fail(player: EmbedPlayer): void {
    if (this.#playing !== player || player.ready) return;
    this.#stop(player);
    player.failed = true;
  }

  #receive(event: MessageEvent): void {
    const player = this.#playing;
    if (player === null || event.origin !== this.origin || event.source === null) return;
    if (player.frame === null || player.frame.contentWindow !== event.source) return;
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null) return;
    if ((data as { type?: unknown }).type !== READY || player.ready) return;
    player.ready = true;
    if (player.timer !== null) clearTimeout(player.timer);
    player.timer = null;
  }
}

const KEY = Symbol("embed-players");

/** 記事の画面が、本文の中の動画とスライドに渡す */
export function setEmbedPlayers(players: EmbedPlayers | null): void {
  setContext(KEY, players);
}

export function useEmbedPlayers(): EmbedPlayers | null {
  return getContext<EmbedPlayers | null | undefined>(KEY) ?? null;
}
