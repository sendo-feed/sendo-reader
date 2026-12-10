// 読書位置のコントローラー（article-position.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { flushSync } from "svelte";
import { afterEach, describe, expect, test } from "vitest";
import { PositionViewLike as ArticleViewLike } from "./article-view-parts.svelte";

/**
 * 記事の画面（ArticleView）の読書位置（#605）。部品と同じ順でつなぎ（article-view-parts.svelte.ts）、本文の
 * 高さが決まるときと、記事を替えるときをテストから決める
 */

/** 位置を戻すのを待つ（戻すのは、本文を描き終えた次の tick） */
const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

let view: ArticleViewLike;
afterEach(() => view.destroy());

describe("記事の画面の読書位置", () => {
  test("記事は先頭から出し、戻すものがなければ、本文の高さが決まったら位置が決まる", async () => {
    view = new ArticleViewLike();
    view.top = 500;
    view.open("a");
    expect(view.scrolled).toEqual([0]);
    expect(view.position.positioned).toBe(false);
    view.settle();
    await nextTick();
    expect(view.position.positioned).toBe(true);
    expect(view.scrolled).toEqual([0]);
  });

  test("戻る・進むで来たら、本文の高さが決まってから前に見ていた位置に戻す", async () => {
    view = new ArticleViewLike();
    view.open("a", { top: 300 });
    await nextTick();
    // 本文を取っている間は戻さない
    expect(view.scrolled).toEqual([0]);
    expect(view.position.positioned).toBe(false);
    view.settle();
    expect(view.position.positioned).toBe(false);
    await nextTick();
    expect(view.scrolled).toEqual([0, 300]);
    expect(view.position.positioned).toBe(true);
    expect(view.position.scrollTop()).toBe(300);
  });

  test("戻す前に読み始めていたら（先頭から動いていたら）、戻さない", async () => {
    view = new ArticleViewLike();
    view.open("a", { top: 300 });
    view.settle();
    view.top = 40;
    await nextTick();
    expect(view.scrolled).toEqual([0]);
    expect(view.position.positioned).toBe(true);
  });

  test("戻すのを待っている間に記事を替えたら、前の記事の位置を新しい記事に書かない", async () => {
    view = new ArticleViewLike();
    view.open("a", { top: 300 });
    view.settle();
    // 戻す tick の前に、次の記事に替えた
    view.open("b");
    await nextTick();
    expect(view.scrolled).toEqual([0, 0]);
    // 前の記事の戻し終わりで、新しい記事の位置を決まったことにしない
    expect(view.position.positioned).toBe(false);
    view.settle();
    await nextTick();
    expect(view.scrolled).toEqual([0, 0]);
    expect(view.position.positioned).toBe(true);
  });

  test("本文の高さが決まる前に記事を替えたら、前の記事の位置は捨てる", async () => {
    view = new ArticleViewLike();
    view.open("a", { top: 300 });
    view.open("b");
    view.settle();
    await nextTick();
    expect(view.scrolled).toEqual([0, 0]);
    expect(view.position.positioned).toBe(true);
  });

  test("一度戻したら、本文の高さが決まり直しても（全文に替わった、など）もう戻さない", async () => {
    view = new ArticleViewLike();
    view.open("a", { top: 300 });
    view.settle();
    await nextTick();
    view.top = 0;
    view.settled = false;
    flushSync();
    view.settle();
    await nextTick();
    expect(view.scrolled).toEqual([0, 300]);
  });

  test("記事を閉じたら、先頭に動かさず、位置が決まっていないことにする", async () => {
    view = new ArticleViewLike();
    view.open("a");
    view.settle();
    await nextTick();
    view.open(null);
    expect(view.scrolled).toEqual([0]);
    expect(view.position.positioned).toBe(false);
  });

  test("PDF を出したら、ページとその中の割合で戻す。PDF の部品がなければ px で戻す", async () => {
    view = new ArticleViewLike();
    view.pdfShown = true;
    view.pdf = { position: { page: 2, offset: 0.5 }, distance: (pdf) => pdf.page * 1000 };
    view.open("a", { top: 300, pdf: { page: 3, offset: 0.25 } });
    view.settle();
    await nextTick();
    expect(view.scrolled).toEqual([0, 3000]);

    view.pdf = null;
    view.open("b", { top: 400, pdf: { page: 3, offset: 0.25 } });
    view.settle();
    await nextTick();
    expect(view.scrolled).toEqual([0, 3000, 0, 400]);
  });

  test("PDF を出さなかったら、PDF の位置は使わず px で戻す", async () => {
    view = new ArticleViewLike();
    view.pdf = { position: { page: 2, offset: 0.5 }, distance: () => 9999 };
    view.open("a", { top: 300, pdf: { page: 3, offset: 0.25 } });
    view.settle();
    await nextTick();
    expect(view.scrolled).toEqual([0, 300]);
  });

  test("PDF の読書位置は、PDF を出して描き終えたときだけ答える", () => {
    view = new ArticleViewLike();
    view.pdf = { position: { page: 1, offset: 0.75 }, distance: () => 0 };
    view.open("a");
    expect(view.position.pdfPosition()).toBeNull();
    view.pdfShown = true;
    expect(view.position.pdfPosition()).toBeNull();
    view.pdfReady = true;
    expect(view.position.pdfPosition()).toEqual({ page: 1, offset: 0.75 });
    view.pdf = null;
    expect(view.position.pdfPosition()).toBeNull();
  });
});
