import type { ContentElement, ContentNode } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import {
  elementsWithYouTube,
  firstImage,
  needsYouTubeSplit,
  splitAtYouTube,
  textLength,
  type YouTubeLink,
} from "../src/lib/youtube-split";

/**
 * 段落の文の中の YouTube の動画の印のリンクで、段落を分ける（docs/decisions/embeds.md の 8）
 */

const WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const IMAGE = "/api/v1/images?url=a&sig=1";
const video = (text = WATCH, id = "dQw4w9WgXcQ"): YouTubeLink => ({
  tag: "a",
  href: WATCH,
  youtube: id,
  children: [{ tag: "img", children: [], src: IMAGE, alt: "" }, text],
});
const el = (tag: string, children: ContentNode[]): ContentElement => ({ tag, children });

describe("splitAtYouTube", () => {
  test("段落の文の中のリンクで、前の文、動画、あとの文に分ける。元の木は変えない", () => {
    const link = video();
    const paragraph = el("p", ["前の文 ", link, " あとの文"]);
    const before = structuredClone(paragraph);
    expect(splitAtYouTube(paragraph)).toEqual([
      { kind: "content", node: el("p", ["前の文 "]) },
      { kind: "youtube", node: link },
      { kind: "content", node: el("p", [" あとの文"]) },
    ]);
    // 動画は、元の木のリンクそのもの（本文が替わらない間は、同じ部品のまま）
    expect(splitAtYouTube(paragraph)[1]?.node).toBe(link);
    expect(paragraph).toEqual(before);
  });

  test("強調などの中にあれば、その要素も写して分ける", () => {
    const link = video();
    const paragraph = el("p", ["a ", el("strong", ["b ", el("em", ["c", link, "d"]), " e"]), " f"]);
    expect(splitAtYouTube(paragraph)).toEqual([
      { kind: "content", node: el("p", ["a ", el("strong", ["b ", el("em", ["c"])])]) },
      { kind: "youtube", node: link },
      { kind: "content", node: el("p", [el("strong", [el("em", ["d"]), " e"]), " f"]) },
    ]);
  });

  test("段落がリンクだけなら、動画だけ。前後の空白や改行だけの文は出さない", () => {
    const link = video();
    expect(splitAtYouTube(el("p", [link]))).toEqual([{ kind: "youtube", node: link }]);
    expect(splitAtYouTube(el("p", [" ", link, "\n", el("br", [])]))).toEqual([
      { kind: "youtube", node: link },
    ]);
  });

  test("リンクが 2 つ並べば、間の文を挟んで 2 つの動画にする", () => {
    const first = video("1", "aaaaaaaaaaa");
    const second = video("2", "bbbbbbbbbbb");
    expect(splitAtYouTube(el("p", [first, " と ", second]))).toEqual([
      { kind: "youtube", node: first },
      { kind: "content", node: el("p", [" と "]) },
      { kind: "youtube", node: second },
    ]);
    expect(splitAtYouTube(el("p", [first, second]))).toEqual([
      { kind: "youtube", node: first },
      { kind: "youtube", node: second },
    ]);
  });

  test("ほかの要素の属性（ふつうのリンクの href など）は、写しにも残す", () => {
    const link = video();
    const other: ContentElement = { tag: "a", href: "https://example.com/", children: ["x"] };
    expect(splitAtYouTube({ tag: "h2", children: [other, link] })).toEqual([
      { kind: "content", node: { tag: "h2", children: [other] } },
      { kind: "youtube", node: link },
    ]);
  });
});

describe("needsYouTubeSplit", () => {
  test("文だけを持てる要素で、中に動画がある要素だけを分ける", () => {
    const link = video();
    const p = el("p", [el("strong", [link])]);
    const strong = p.children[0] as ContentElement;
    const li = el("li", [link]);
    const plain = el("p", ["x"]);
    const blockquote = el("blockquote", [el("p", ["y"]), video()]);
    const nodes = [p, el("ul", [li]), plain, blockquote];
    const found = elementsWithYouTube(nodes);
    expect(needsYouTubeSplit(p, found)).toBe(true);
    expect(needsYouTubeSplit(strong, found)).toBe(true);
    // リストの項目、引用、表のセルなどは、中にかたまりを置けるので分けない
    expect(needsYouTubeSplit(li, found)).toBe(false);
    expect(needsYouTubeSplit(blockquote, found)).toBe(false);
    expect(needsYouTubeSplit(plain, found)).toBe(false);
    // 印のリンクそのものは、分けるものではない
    expect(needsYouTubeSplit(link, found)).toBe(false);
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
