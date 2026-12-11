// 閲覧の見張りのコントローラー（article-viewing.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import type { ArticleViewStart, ArticleViewValues, LinkOpenInput } from "@sendo-reader/core";
import { flushSync } from "svelte";
import { afterEach, describe, expect, test } from "vitest";
import { depthOf } from "../src/lib/article/article-view-tracker";
import { contentWith, ViewingViewLike } from "./article-view-parts.svelte";

/**
 * 記事の画面（ArticleView）の閲覧の見張り（#605。docs/decisions/activity.md）。測って積む決まりは
 * article-view-tracker.test.ts で確かめているので、ここは、画面の状態と出来事を tracker につなぐところを
 * 確かめる。部品と同じく connect でつなぎ（article-view-parts.svelte.ts）、記事を替えるときと、
 * かたまりが画面に入るときをテストから決める
 */

function client() {
  const begun: string[] = [];
  const records: ArticleViewValues[] = [];
  const links: LinkOpenInput[] = [];
  return {
    begun,
    records,
    links,
    async beginArticleView(articleId: string): Promise<ArticleViewStart> {
      begun.push(articleId);
      return {
        userId: "user",
        articleId,
        eventId: `event-${begun.length}`,
        startedAt: 0,
        activeMs: 0,
        depth: 0,
        updatedAt: 0,
      };
    },
    async touchArticleView() {},
    async recordArticleView(values: ArticleViewValues) {
      records.push(values);
    },
    async recordLinkOpen(input: LinkOpenInput) {
      links.push(input);
    },
  };
}

let view: ViewingViewLike;
afterEach(() => view.destroy());

describe("記事の画面の閲覧の見張り", () => {
  test("見えている記事の画面に記事を出したら閲覧を始め、裏に回ったら終えて積む", async () => {
    const c = client();
    view = new ViewingViewLike(c);
    view.open("a");
    await view.viewing.settled();
    expect(c.begun).toEqual(["a"]);

    view.visibility("hidden");
    await view.viewing.settled();
    expect(c.records.map((record) => record.articleId)).toEqual(["a"]);

    // 前に戻ったら、同じ記事で新しい閲覧を始める
    view.visibility("visible");
    await view.viewing.settled();
    expect(c.begun).toEqual(["a", "a"]);
  });

  test("一覧の範囲を確かめている間と、開いた記事をまだ出していない間は、閲覧にしない", async () => {
    const c = client();
    view = new ViewingViewLike(c);
    view.scopeChecking = true;
    view.open("a");
    await view.viewing.settled();
    expect(c.begun).toEqual([]);

    view.scopeChecking = false;
    flushSync();
    await view.viewing.settled();
    expect(c.begun).toEqual(["a"]);

    // 次の記事を開いたが、手元の DB の答えを待っていて、まだ前の記事を出している
    view.articleId = "b";
    flushSync();
    await view.viewing.settled();
    expect(c.begun).toEqual(["a"]);
    expect(c.records.map((record) => record.articleId)).toEqual(["a"]);

    view.shownId = "b";
    flushSync();
    await view.viewing.settled();
    expect(c.begun).toEqual(["a", "b"]);
  });

  test("ページを離れたら終えて積み、ログアウトしたら積まずに捨てる", async () => {
    const c = client();
    view = new ViewingViewLike(c);
    view.open("a");
    view.window.dispatchEvent(new Event("pagehide"));
    await view.viewing.settled();
    expect(c.records.map((record) => record.articleId)).toEqual(["a"]);

    view.open("b");
    await view.viewing.settled();
    view.clear();
    view.visibility("hidden");
    await view.viewing.settled();
    expect(c.records.map((record) => record.articleId)).toEqual(["a"]);
  });

  test("本文を取り終えてから、画面に入ったいちばん深いかたまりまでを、どこまで読んだかにする", async () => {
    const c = client();
    view = new ViewingViewLike(c);
    const paragraphs = ["one", "two two", "three three three", "four"];
    const { element, blocks } = contentWith(paragraphs);
    view.content = element;
    view.pending = true;
    view.open("a");
    await view.viewing.settled();
    // 本文を取っている間は、かたまりを見張らない
    expect(view.observers).toEqual([]);

    view.pending = false;
    flushSync();
    expect(view.observers).toHaveLength(1);
    const [observer] = view.observers;
    expect(observer?.targets).toEqual(blocks);
    observer?.callback([
      { target: blocks[0] as Element, isIntersecting: true },
      { target: blocks[1] as Element, isIntersecting: true },
    ]);
    observer?.callback([{ target: blocks[0] as Element, isIntersecting: false }]);

    view.visibility("hidden");
    await view.viewing.settled();
    const lengths = paragraphs.map((text) => text.length);
    expect(c.records).toHaveLength(1);
    expect(c.records[0]?.depth).toBe(depthOf(lengths, 1));
  });

  test("出す本文が替わったら、かたまりを選び直す", () => {
    view = new ViewingViewLike(client());
    view.content = contentWith(["summary"]).element;
    view.open("a");
    expect(view.observers).toHaveLength(1);

    const full = contentWith(["full", "text"]);
    view.content = full.element;
    view.body = "全文";
    flushSync();
    expect(view.observers).toHaveLength(2);
    expect(view.observers[0]?.disconnected).toBe(true);
    expect(view.observers[1]?.targets).toEqual(full.blocks);
  });

  test("記事を替えた直後に前の記事の見張りから届いた値を、新しい記事のどこまで読んだかに書かない", async () => {
    const c = client();
    view = new ViewingViewLike(c);
    const a = contentWith(["a1", "a2", "a3"]);
    view.content = a.element;
    view.open("a");
    await view.viewing.settled();
    const [previous] = view.observers;

    // 次の記事を開いた。前の記事の本文が残っている間に、前の見張りから知らせが届く
    view.articleId = "b";
    view.shownId = "b";
    view.pending = true;
    flushSync();
    await view.viewing.settled();
    expect(c.begun).toEqual(["a", "b"]);
    expect(previous?.disconnected).toBe(true);
    previous?.callback(a.blocks.map((block) => ({ target: block, isIntersecting: true })));

    view.visibility("hidden");
    await view.viewing.settled();
    const b = c.records.find((record) => record.articleId === "b");
    expect(b?.depth).toBe(0);
  });
});
