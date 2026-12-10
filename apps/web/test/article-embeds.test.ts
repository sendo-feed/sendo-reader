// 埋め込みのつなぎ（article-embeds.svelte.ts）は $effect を使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { flushSync } from "svelte";
import { afterEach, describe, expect, test } from "vitest";
import { EmbedsViewLike, iframe } from "./article-view-parts.svelte";

/**
 * 記事の画面（ArticleView）の、本文の中の埋め込みのつなぎ（#605。docs/decisions/embeds.md）。読み込む順番と
 * 時間は x-post.test.ts と embed-players.test.ts で確かめているので、ここは、表示範囲、読者の設定、読書位置を
 * 渡すところと、フォーカスを戻すところを確かめる
 */

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

let view: EmbedsViewLike;
afterEach(() => view.destroy());

describe("記事の画面の埋め込みのつなぎ", () => {
  test("表示範囲は、ツールバーに隠れる分を除く。狭い画面ではページ全体で、ツールバーは下にある", () => {
    view = new EmbedsViewLike();
    // 欄がまだなければ、範囲を決めない
    expect(view.xPosts.calls.filter((call) => call.startsWith("area"))).toEqual([]);
    view.scroller = {} as Element;
    flushSync();
    view.pageScroll = true;
    flushSync();
    expect(view.xPosts.calls.filter((call) => call.startsWith("area"))).toEqual([
      "area:scroller:-53px 0px 0px 0px",
      "area:page:0px 0px -53px 0px",
    ]);
  });

  test("読者の設定と読書位置を渡す。読書位置が決まるまでは、X の投稿を読み込まない", () => {
    view = new EmbedsViewLike();
    expect(view.xPosts.calls).toEqual(["connect", "enabled:true", "ready:false"]);
    expect(view.players.calls).toEqual(["connect"]);
    view.positioned = true;
    view.xPostsEnabled = false;
    flushSync();
    expect(view.xPosts.calls.slice(3)).toEqual(["enabled:false", "ready:true"]);
    view.destroy();
    expect(view.xPosts.calls.at(-1)).toBe("disconnect");
    expect(view.players.calls.at(-1)).toBe("disconnect");
  });

  test("隔離フレームのオリジンがなく X の投稿を作らなくても、プレイヤーはつなぐ", () => {
    view = new EmbedsViewLike(false);
    view.positioned = true;
    flushSync();
    expect(view.xPosts.calls).toEqual([]);
    expect(view.players.calls).toEqual(["connect"]);
  });

  test("ウィジェットかプレイヤーの iframe にフォーカスが移ったら、blur の処理のあとで本文に戻す", async () => {
    view = new EmbedsViewLike();
    const post = iframe();
    const player = iframe();
    view.xPosts.frames.add(post);
    view.players.frames.add(player);

    view.blurTo(post);
    // blur を受けた処理の中では戻さない
    expect(view.focused).toBe(0);
    await nextTask();
    expect(view.focused).toBe(1);

    view.blurTo(player);
    await nextTask();
    expect(view.focused).toBe(2);
  });

  test("ほかの窓やタブ、本文の外の iframe へ移ったときは、何もしない", async () => {
    view = new EmbedsViewLike();
    view.blurTo(null);
    view.blurTo(iframe());
    view.blurTo({ tagName: "DIV" } as Element);
    await nextTask();
    expect(view.focused).toBe(0);

    // 外したあとは聞かない
    const post = iframe();
    view.xPosts.frames.add(post);
    view.destroy();
    view.blurTo(post);
    await nextTask();
    expect(view.focused).toBe(0);
  });
});
