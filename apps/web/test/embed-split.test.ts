import type { ContentElement, ContentNode } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  elementsWithEmbeds,
  firstImage,
  isEmbedLink,
  needsEmbedSplit,
  type SpeakerDeckLink,
  splitAtEmbeds,
  textLength,
  type YouTubeLink,
} from "../src/lib/embeds/embed-split";

/**
 * 段落の文の中の埋め込みの印のリンク（YouTube の動画と Speaker Deck のスライド）で、段落を分ける
 * （docs/decisions/embeds.md の 8、13）
 */

const WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const IMAGE = "/api/v1/images?url=a&sig=1";
const video = (text = WATCH, id = "dQw4w9WgXcQ"): YouTubeLink => ({
  tag: "a",
  href: WATCH,
  youtube: id,
  children: [{ tag: "img", children: [], src: IMAGE, alt: "" }, text],
});
const PLAYER = "https://speakerdeck.com/player/0123456789abcdef01234567";
const slide = (text = PLAYER): SpeakerDeckLink => ({
  tag: "a",
  href: PLAYER,
  speakerdeck: "0123456789abcdef01234567",
  children: [{ tag: "img", children: [], src: IMAGE }, text],
});
const el = (tag: string, children: ContentNode[]): ContentElement => ({ tag, children });

describe("splitAtEmbeds", () => {
  test("段落の文の中のリンクで、前の文、動画、あとの文に分ける。元の木は変えない", () => {
    const link = video();
    const paragraph = el("p", ["前の文 ", link, " あとの文"]);
    const before = structuredClone(paragraph);
    expect(splitAtEmbeds(paragraph)).toEqual([
      { kind: "content", node: el("p", ["前の文 "]) },
      { kind: "embed", node: link },
      { kind: "content", node: el("p", [" あとの文"]) },
    ]);
    // 動画は、元の木のリンクそのもの（本文が替わらない間は、同じ部品のまま）
    expect(splitAtEmbeds(paragraph)[1]?.node).toBe(link);
    expect(paragraph).toEqual(before);
  });

  test("強調などの中にあれば、その要素も写して分ける", () => {
    const link = video();
    const paragraph = el("p", ["a ", el("strong", ["b ", el("em", ["c", link, "d"]), " e"]), " f"]);
    expect(splitAtEmbeds(paragraph)).toEqual([
      { kind: "content", node: el("p", ["a ", el("strong", ["b ", el("em", ["c"])])]) },
      { kind: "embed", node: link },
      { kind: "content", node: el("p", [el("strong", [el("em", ["d"]), " e"]), " f"]) },
    ]);
  });

  test("段落がリンクだけなら、動画だけ。前後の空白や改行だけの文は出さない", () => {
    const link = video();
    expect(splitAtEmbeds(el("p", [link]))).toEqual([{ kind: "embed", node: link }]);
    expect(splitAtEmbeds(el("p", [" ", link, "\n", el("br", [])]))).toEqual([
      { kind: "embed", node: link },
    ]);
  });

  test("リンクが 2 つ並べば、間の文を挟んで 2 つの動画にする", () => {
    const first = video("1", "aaaaaaaaaaa");
    const second = video("2", "bbbbbbbbbbb");
    expect(splitAtEmbeds(el("p", [first, " と ", second]))).toEqual([
      { kind: "embed", node: first },
      { kind: "content", node: el("p", [" と "]) },
      { kind: "embed", node: second },
    ]);
    expect(splitAtEmbeds(el("p", [first, second]))).toEqual([
      { kind: "embed", node: first },
      { kind: "embed", node: second },
    ]);
  });

  test("ほかの要素の属性（ふつうのリンクの href など）は、写しにも残す", () => {
    const link = video();
    const other: ContentElement = { tag: "a", href: "https://example.com/", children: ["x"] };
    expect(splitAtEmbeds({ tag: "h2", children: [other, link] })).toEqual([
      { kind: "content", node: { tag: "h2", children: [other] } },
      { kind: "embed", node: link },
    ]);
  });
});

describe("Speaker Deck のスライド", () => {
  test("スライドの印のリンクも、動画と同じに分ける。動画と並べば、順のまま分ける", () => {
    const deck = slide("作者の書いた文字");
    const movie = video();
    expect(splitAtEmbeds(el("p", ["前 ", deck, " 間 ", movie, " 後"]))).toEqual([
      { kind: "content", node: el("p", ["前 "]) },
      { kind: "embed", node: deck },
      { kind: "content", node: el("p", [" 間 "]) },
      { kind: "embed", node: movie },
      { kind: "content", node: el("p", [" 後"]) },
    ]);
  });

  test("スライドの印のリンクを中に持つ、文だけを持てる要素を分ける", () => {
    const deck = slide();
    const p = el("p", [el("em", [deck])]);
    const li = el("li", [deck]);
    const found = elementsWithEmbeds([p, el("ol", [li])]);
    expect(needsEmbedSplit(p, found)).toBe(true);
    expect(needsEmbedSplit(li, found)).toBe(false);
    expect(isEmbedLink(deck)).toBe(true);
    expect(isEmbedLink({ tag: "a", href: PLAYER, children: ["x"] })).toBe(false);
  });
});

describe("needsEmbedSplit", () => {
  test("文だけを持てる要素で、中に動画がある要素だけを分ける", () => {
    const link = video();
    const p = el("p", [el("strong", [link])]);
    const strong = p.children[0] as ContentElement;
    const li = el("li", [link]);
    const plain = el("p", ["x"]);
    const blockquote = el("blockquote", [el("p", ["y"]), video()]);
    const nodes = [p, el("ul", [li]), plain, blockquote];
    const found = elementsWithEmbeds(nodes);
    expect(needsEmbedSplit(p, found)).toBe(true);
    expect(needsEmbedSplit(strong, found)).toBe(true);
    // リストの項目、引用、表のセルなどは、中にかたまりを置けるので分けない
    expect(needsEmbedSplit(li, found)).toBe(false);
    expect(needsEmbedSplit(blockquote, found)).toBe(false);
    expect(needsEmbedSplit(plain, found)).toBe(false);
    // 印のリンクそのものは、分けるものではない
    expect(needsEmbedSplit(link, found)).toBe(false);
  });
});

describe("textLength と firstImage", () => {
  test("文字の数は、入れ子の中の文字も数える", () => {
    expect(textLength(["ab", el("strong", ["cd", el("em", ["e"])])])).toBe(5);
    expect(textLength([])).toBe(0);
  });

  test("リンクの中の先頭の画像。なければ null", () => {
    expect(firstImage(video().children)).toEqual({ tag: "img", children: [], src: IMAGE, alt: "" });
    const nested: ContentNode[] = ["a", el("span", [{ tag: "img", children: [], src: "/2" }])];
    expect(firstImage(nested)?.src).toBe("/2");
    expect(firstImage(["文字だけ"])).toBeNull();
  });
});
