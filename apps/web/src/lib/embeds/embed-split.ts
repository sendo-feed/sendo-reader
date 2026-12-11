/**
 * 本文の中の埋め込みの印のリンク（YouTube の動画と Speaker Deck のスライド）を、段落の文の中から出す
 * ために、段落を分ける（docs/decisions/embeds.md の 8、13）。
 *
 * 印のリンクは、置かれた入れ物の幅いっぱいの枠に替えて出す。枠はかたまり（div）なので、
 * 文だけを持てる要素（段落、見出し、強調など）の中にあれば、そこで要素を分け、リンクの前の文、枠、
 * リンクのあとの文の順に並べる。分けるのは画面に出すときだけで、core の本文の木は変えない（ここで
 * 作るのは、元の要素の写しで、元の木には触れない）。
 *
 * 分けたものは、閲覧の記録の 1 つのかたまりにし、文字数は元のリンクの文字で数える
 * （lib/article/article-view-tracker.ts の depthLength）。
 */
import type { ContentElement, ContentNode } from "@sendo-reader/core";

/** YouTube の動画の印の付いたリンク */
export type YouTubeLink = ContentElement & { youtube: string };

/** Speaker Deck のスライドの印の付いたリンク */
export type SpeakerDeckLink = ContentElement & { speakerdeck: string };

/** 埋め込みの印の付いたリンク */
export type EmbedLink = YouTubeLink | SpeakerDeckLink;

/** 分けたあとの 1 つ。文の要素の写しか、埋め込みの印のリンク（元の木の、そのもの） */
export type EmbedPiece =
  | { kind: "content"; node: ContentElement }
  | { kind: "embed"; node: EmbedLink };

/**
 * 中にかたまり（div）を置けない要素。この中に埋め込みの印のリンクがあれば、分けて出す。リスト、引用、
 * 表のセル、図などは、中にかたまりを置けるので分けない（枠はその中に出る）
 */
const PHRASING_ONLY = new Set([
  ...["p", "h1", "h2", "h3", "h4", "h5", "h6", "pre"],
  ...["q", "cite", "code", "kbd", "strong", "b", "em", "i", "u", "s", "del", "ins"],
  ...["sub", "sup", "small", "mark", "abbr"],
]);

export function isYouTubeLink(node: ContentNode): node is YouTubeLink {
  return typeof node !== "string" && node.tag === "a" && node.youtube !== undefined;
}

export function isSpeakerDeckLink(node: ContentNode): node is SpeakerDeckLink {
  return typeof node !== "string" && node.tag === "a" && node.speakerdeck !== undefined;
}

export function isEmbedLink(node: ContentNode): node is EmbedLink {
  return isYouTubeLink(node) || isSpeakerDeckLink(node);
}

/**
 * 埋め込みの印のリンクを中に持つ要素を、木を 1 回たどって集める（部品が、要素ごとに木をたどり直さない
 * ように）。印のリンクそのものは入れない
 */
export function elementsWithEmbeds(nodes: readonly ContentNode[]): WeakSet<ContentElement> {
  const found = new WeakSet<ContentElement>();
  // 深さは core の上限（100）までなので、再帰で足りる
  const visit = (node: ContentNode): boolean => {
    if (typeof node === "string") return false;
    if (isEmbedLink(node)) return true;
    let has = false;
    for (const child of node.children) if (visit(child)) has = true;
    if (has) found.add(node);
    return has;
  };
  for (const node of nodes) visit(node);
  return found;
}

/** 分けて出す要素か（文だけを持てる要素で、中に埋め込みの印のリンクがある） */
export function needsEmbedSplit(
  node: ContentElement,
  withEmbeds: WeakSet<ContentElement>,
): boolean {
  return PHRASING_ONLY.has(node.tag) && withEmbeds.has(node);
}

/**
 * 要素を、埋め込みの印のリンクのところで分ける。前後の文は、元の要素（と、リンクまでの間の文の要素）の
 * 写しに入れる。出すもののない写し（空、空白だけ、改行だけ）は落とす
 */
export function splitAtEmbeds(element: ContentElement): EmbedPiece[] {
  return splitChildren(element.children).flatMap((part): EmbedPiece[] => {
    if (!Array.isArray(part)) return [{ kind: "embed", node: part }];
    return hasVisible(part) ? [{ kind: "content", node: { ...element, children: part } }] : [];
  });
}

/** 子を、印のリンクのところで区切る。文の並び（配列）と、印のリンクが交互に並ぶ */
function splitChildren(children: readonly ContentNode[]): Array<ContentNode[] | EmbedLink> {
  const parts: Array<ContentNode[] | EmbedLink> = [];
  let run: ContentNode[] = [];
  parts.push(run);
  const next = () => {
    run = [];
    parts.push(run);
  };
  for (const child of children) {
    if (isEmbedLink(child)) {
      parts.push(child);
      next();
    } else if (typeof child === "string" || !containsEmbed(child)) {
      run.push(child);
    } else {
      for (const part of splitChildren(child.children)) {
        if (!Array.isArray(part)) {
          parts.push(part);
          next();
        } else if (part.length > 0) {
          run.push({ ...child, children: part });
        }
      }
    }
  }
  return parts;
}

function containsEmbed(node: ContentElement): boolean {
  return node.children.some(
    (child) => typeof child !== "string" && (isEmbedLink(child) || containsEmbed(child)),
  );
}

/** 出すもの（空白でない文字、画像、X の投稿）があるか */
function hasVisible(nodes: readonly ContentNode[]): boolean {
  return nodes.some((node) =>
    typeof node === "string"
      ? node.trim() !== ""
      : node.tag === "img" || node.xPost !== undefined || hasVisible(node.children),
  );
}

/** 要素の中の文字の数（閲覧の記録のかたまりの文字数を、元の木の文字で数えるのに使う） */
export function textLength(nodes: readonly ContentNode[]): number {
  let length = 0;
  for (const node of nodes)
    length += typeof node === "string" ? node.length : textLength(node.children);
  return length;
}

/** リンクの中の先頭の画像（sendo が入れたサムネイルか表紙）。なければ null */
export function firstImage(nodes: readonly ContentNode[]): ContentElement | null {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    if (node.tag === "img") return node;
    const found = firstImage(node.children);
    if (found !== null) return found;
  }
  return null;
}
