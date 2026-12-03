/**
 * 記事の中の YouTube の動画を、押してから隔離フレームで再生する（docs/decisions/embeds.md の 8〜11）。
 *
 * 記事の画面（ArticleView）が 1 つ作り、本文の中の動画の部品（YouTubeVideo）が、自分を登録する。
 *
 * - 再生のボタンを出せるのは、隔離フレームのオリジンが設定してあり、オンラインのとき。オフラインから
 *   online になったら、出す
 * - 押したら、その動画の枠に隔離フレームの iframe を出す。同時に出すプレイヤーは 1 つで、ほかの動画を
 *   押したら、前の動画の iframe を外して、押す前の形に戻す。表示範囲から出ても、押したあとにオフライン
 *   になっても外さない
 * - 押してから 10 秒たっても隔離フレームから「準備ができた」（sendo:embed:ready）が来なければ、iframe を
 *   外して押す前の形に戻し、読み込めなかったことを出す。もう一度押すか、ほかの動画を押したら、その文を消す
 * - メッセージは、送り元のオリジンが隔離フレームのオリジンで、送り元の窓が、再生している動画の iframe の
 *   ものだけを受ける
 */
import { getContext, setContext } from "svelte";

/** 押してから、これだけたっても「準備ができた」が来なければ、読み込めなかったことにする（ms） */
export const YOUTUBE_READY_TIMEOUT_MS = 10_000;

const HELLO = "sendo:embed:hello";
const READY = "sendo:embed:ready";

/** 本文の中の動画 1 つ。部品は src と failed を見て、押す前の形とプレイヤーを出し分ける */
export class YouTubeVideo {
  /** 隔離フレームの iframe の src。null の間は、押す前の形（サムネイルと再生のボタン）を出す */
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
    readonly id: string,
    readonly element: Element,
    readonly players: YouTubePlayers,
  ) {}

  /** 再生のボタンを押した */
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

export class YouTubePlayers {
  /** 隔離フレームのオリジン。未設定なら null（再生のボタンを出さない） */
  readonly origin: string | null;
  /** オンラインか。オフラインの間は、押す前の枠に再生のボタンを出さない */
  online = $state(navigator.onLine);
  readonly #videos = new Set<YouTubeVideo>();
  /** プレイヤーを出している動画（同時に 1 つ） */
  #playing: YouTubeVideo | null = null;

  constructor(origin: string | null) {
    this.origin = origin;
  }

  /** 再生のボタンを出せるか */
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

  /** 本文の中の動画を登録する */
  add(id: string, element: Element): YouTubeVideo {
    const video = new YouTubeVideo(id, element, this);
    this.#videos.add(video);
    return video;
  }

  /** 本文から動画が消えた（本文の差し替え、記事の切り替え、記事を閉じた）。プレイヤーと時間を残さない */
  remove(video: YouTubeVideo): void {
    if (this.#playing === video) this.#stop(video);
    this.#videos.delete(video);
  }

  /** 要素が、本文の中の動画（のプレイヤーの iframe など）か */
  contains(element: Element): boolean {
    for (const video of this.#videos) if (video.element.contains(element)) return true;
    return false;
  }

  /**
   * 押した動画のプレイヤーを出す。前の動画のプレイヤーは外し、読み込めなかった文も消す。押す前の
   * 形に再生のボタンを出していないとき（未設定、オフライン）は、何もしない
   */
  play(video: YouTubeVideo): void {
    if (!this.playable || this.origin === null || !this.#videos.has(video)) return;
    for (const other of this.#videos) other.failed = false;
    if (this.#playing !== null) this.#stop(this.#playing);
    this.#playing = video;
    video.attempt += 1;
    video.frame = null;
    video.ready = false;
    // 渡すのは、動画の ID だけ
    video.src = `${this.origin}/youtube#id=${video.id}`;
    video.timer = setTimeout(() => this.#fail(video), YOUTUBE_READY_TIMEOUT_MS);
  }

  /** プレイヤーを外して、押す前の形に戻す */
  #stop(video: YouTubeVideo): void {
    if (video.timer !== null) clearTimeout(video.timer);
    video.timer = null;
    video.frame = null;
    video.ready = false;
    video.src = null;
    if (this.#playing === video) this.#playing = null;
  }

  #fail(video: YouTubeVideo): void {
    if (this.#playing !== video || video.ready) return;
    this.#stop(video);
    video.failed = true;
  }

  #receive(event: MessageEvent): void {
    const video = this.#playing;
    if (video === null || event.origin !== this.origin || event.source === null) return;
    if (video.frame === null || video.frame.contentWindow !== event.source) return;
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null) return;
    if ((data as { type?: unknown }).type !== READY || video.ready) return;
    video.ready = true;
    if (video.timer !== null) clearTimeout(video.timer);
    video.timer = null;
  }
}

const KEY = Symbol("youtube-players");

/** 記事の画面が、本文の中の動画に渡す */
export function setYouTubePlayers(players: YouTubePlayers | null): void {
  setContext(KEY, players);
}

export function useYouTubePlayers(): YouTubePlayers | null {
  return getContext<YouTubePlayers | null | undefined>(KEY) ?? null;
}
