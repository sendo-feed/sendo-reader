import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  YOUTUBE_READY_TIMEOUT_MS,
  YouTubePlayers,
  type YouTubeVideo,
} from "../src/lib/youtube.svelte";

/**
 * 押してから隔離フレームで再生する動画の、同時に 1 つ、10 秒の待ち、受けるメッセージの確かめ
 * （docs/decisions/embeds.md の 8〜10）。部品（YouTubeVideo.svelte）と同じ順で呼ぶ：connect、add、
 * play、iframe の load で hello、外すときは remove
 */

const ORIGIN = "https://embed.example";

let onLine = true;
let stop: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  onLine = true;
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", {
    get onLine() {
      return onLine;
    },
  });
});

afterEach(() => {
  stop?.();
  stop = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type FakeWindow = { postMessage: ReturnType<typeof vi.fn> };

function frame(): { iframe: HTMLIFrameElement; window: FakeWindow } {
  const window = { postMessage: vi.fn() };
  return { iframe: { contentWindow: window } as unknown as HTMLIFrameElement, window };
}

function element(): Element {
  const inside = new Set<unknown>();
  return { contains: (other: unknown) => inside.has(other) } as unknown as Element;
}

/** 窓に届くメッセージ（読むのは origin、source、data だけ） */
function message(origin: string, source: unknown, data: unknown): void {
  const event = new Event("message");
  Object.defineProperties(event, {
    origin: { value: origin },
    source: { value: source },
    data: { value: data },
  });
  window.dispatchEvent(event);
}

function start(origin: string | null = ORIGIN): YouTubePlayers {
  const players = new YouTubePlayers(origin);
  stop = players.connect();
  return players;
}

/** 押して、iframe の load で挨拶する */
function playAndLoad(video: YouTubeVideo): FakeWindow {
  video.play();
  const { iframe, window } = frame();
  video.hello(iframe);
  return window;
}

describe("YouTubePlayers", () => {
  test("押したら、隔離フレームの URL に動画の ID だけを渡し、load で隔離フレームのオリジンに挨拶する", () => {
    const players = start();
    const video = players.add("dQw4w9WgXcQ", element());
    const inner = playAndLoad(video);
    expect(video.src).toBe(`${ORIGIN}/youtube#id=dQw4w9WgXcQ`);
    expect(inner.postMessage).toHaveBeenCalledWith({ type: "sendo:embed:hello" }, ORIGIN);
  });

  test("準備ができたと届けば、10 秒たっても外さない", () => {
    const players = start();
    const video = players.add("aaaaaaaaaaa", element());
    const inner = playAndLoad(video);
    message(ORIGIN, inner, { type: "sendo:embed:ready" });
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS * 2);
    expect(video.src).not.toBeNull();
    expect(video.failed).toBe(false);
  });

  test("10 秒のちょうど前は待ち、10 秒で外して、読み込めなかったことにする", () => {
    const players = start();
    const video = players.add("aaaaaaaaaaa", element());
    playAndLoad(video);
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS - 1);
    expect(video.src).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(video.src).toBeNull();
    expect(video.failed).toBe(true);
  });

  test.each([
    ["オリジンが違う", "https://other.example", "own", { type: "sendo:embed:ready" }],
    [
      "同じオリジンの、ほかの iframe（X の投稿のページなど）",
      ORIGIN,
      "other",
      { type: "sendo:embed:ready" },
    ],
    ["送り元がない", ORIGIN, null, { type: "sendo:embed:ready" }],
    ["型が違う", ORIGIN, "own", { type: "sendo:x-post:rendered", height: 10 }],
    ["オブジェクトでない", ORIGIN, "own", "sendo:embed:ready"],
  ])("%s知らせは受けない（10 秒で失敗になる）", (_, origin, from, data) => {
    const players = start();
    const video = players.add("aaaaaaaaaaa", element());
    const inner = playAndLoad(video);
    const source = from === "own" ? inner : from === "other" ? frame().window : null;
    message(origin, source, data);
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS);
    expect(video.failed).toBe(true);
  });

  test("load の前（挨拶の前）に届いた知らせは受けない", () => {
    const players = start();
    const video = players.add("aaaaaaaaaaa", element());
    video.play();
    const { iframe, window: inner } = frame();
    message(ORIGIN, inner, { type: "sendo:embed:ready" });
    video.hello(iframe);
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS);
    expect(video.failed).toBe(true);
  });

  test("ほかの動画を押したら、前の動画を外して文も消す。外した動画の知らせは受けない", () => {
    const players = start();
    const first = players.add("aaaaaaaaaaa", element());
    const second = players.add("bbbbbbbbbbb", element());
    playAndLoad(first);
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS);
    expect(first.failed).toBe(true);
    const firstAgain = playAndLoad(first);
    expect(first.failed).toBe(false);
    const inner = playAndLoad(second);
    expect(first.src).toBeNull();
    expect(first.frame).toBeNull();
    // 外した動画の古い枠の知らせは、今の動画のものにしない
    message(ORIGIN, firstAgain, { type: "sendo:embed:ready" });
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS - 1);
    message(ORIGIN, inner, { type: "sendo:embed:ready" });
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS);
    expect(second.src).not.toBeNull();
    expect(first.failed).toBe(false);
  });

  test("押し直したら、最初から読み込む（前の知らせと時間を引き継がない）", () => {
    const players = start();
    const video = players.add("aaaaaaaaaaa", element());
    const before = playAndLoad(video);
    message(ORIGIN, before, { type: "sendo:embed:ready" });
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS);
    const attempt = video.attempt;
    playAndLoad(video);
    expect(video.attempt).toBe(attempt + 1);
    expect(video.ready).toBe(false);
    // 前の枠の知らせは受けない
    message(ORIGIN, before, { type: "sendo:embed:ready" });
    vi.advanceTimersByTime(YOUTUBE_READY_TIMEOUT_MS);
    expect(video.failed).toBe(true);
  });

  test("準備の前に本文から消えたら、時間を残さない（失敗にもしない）", () => {
    const players = start();
    const video = players.add("aaaaaaaaaaa", element());
    playAndLoad(video);
    players.remove(video);
    expect(video.src).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(video.failed).toBe(false);
    // 登録していない動画は押せない
    video.play();
    expect(video.src).toBeNull();
  });

  test("記事の画面が消えたら（connect を止めたら）、プレイヤーと時間を残さない", () => {
    const players = new YouTubePlayers(ORIGIN);
    const disconnect = players.connect();
    const video = players.add("aaaaaaaaaaa", element());
    playAndLoad(video);
    disconnect();
    expect(video.src).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("未設定とオフラインでは押せない。online で押せるようになり、押したあとのオフラインでは外さない", () => {
    const unset = start(null);
    expect(unset.playable).toBe(false);
    const quiet = unset.add("aaaaaaaaaaa", element());
    quiet.play();
    expect(quiet.src).toBeNull();
    stop?.();

    onLine = false;
    const players = start();
    expect(players.playable).toBe(false);
    const video = players.add("aaaaaaaaaaa", element());
    video.play();
    expect(video.src).toBeNull();
    onLine = true;
    window.dispatchEvent(new Event("online"));
    expect(players.playable).toBe(true);
    const inner = playAndLoad(video);
    message(ORIGIN, inner, { type: "sendo:embed:ready" });
    onLine = false;
    window.dispatchEvent(new Event("offline"));
    expect(players.playable).toBe(false);
    expect(video.src).not.toBeNull();
  });
});
