/**
 * 本文の中の YouTube の動画の印のリンクを、段落の文の中から出すために、段落を分ける
 * （docs/decisions/embeds.md の 8）。
 *
 * 印のリンクは、置かれた入れ物の幅いっぱいの 16:9 の枠に替えて出す。枠はかたまり（div）なので、
 * 文だけを持てる要素（段落、見出し、強調など）の中にあれば、そこで要素を分け、リンクの前の文、枠、
 * リンクのあとの文の順に並べる。分けるのは画面に出すときだけで、core の本文の木は変えない（ここで
 * 作るのは、元の要素の写しで、元の木には触れない）。
 */
import type { ContentElement, ContentNode } from "@sendo-reader/core";

/** YouTube の動画の印の付いたリンク */
export type YouTubeLink = ContentElement & { youtube: string };

/** 分けたあとの 1 つ。文の要素の写しか、動画の印のリンク（元の木の、そのもの） */
export type YouTubePiece =
  | { kind: "content"; node: ContentElement }
  | { kind: "youtube"; node: YouTubeLink };

/**
 * 中にかたまり（div）を置けない要素。この中に動画の印のリンクがあれば、分けて出す。リスト、引用、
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

/**
 * 動画の印のリンクを中に持つ要素を、木を 1 回たどって集める（部品が、要素ごとに木をたどり直さない
 * ように）。印のリンクそのものは入れない
 */
export function elementsWithYouTube(nodes: readonly ContentNode[]): WeakSet<ContentElement> {
  const found = new WeakSet<ContentElement>();
  // 深さは core の上限（100）までなので、再帰で足りる
  const visit = (node: ContentNode): boolean => {
    if (typeof node === "string") return false;
    if (isYouTubeLink(node)) return true;
    let has = false;
    for (const child of node.children) if (visit(child)) has = true;
    if (has) found.add(node);
    return has;
  };
  for (const node of nodes) visit(node);
  return found;
}

/** 分けて出す要素か（文だけを持てる要素で、中に動画の印のリンクがある） */
export function needsYouTubeSplit(
  node: ContentElement,
  withYouTube: WeakSet<ContentElement>,
): boolean {
  return PHRASING_ONLY.has(node.tag) && withYouTube.has(node);
}

/**
 * 要素を、動画の印のリンクのところで分ける。前後の文は、元の要素（と、リンクまでの間の文の要素）の
 * 写しに入れる。出すもののない写し（空、空白だけ、改行だけ）は落とす
 */
export function splitAtYouTube(element: ContentElement): YouTubePiece[] {
  return splitChildren(element.children).flatMap((part): YouTubePiece[] => {
    if (!Array.isArray(part)) return [{ kind: "youtube", node: part }];
    return hasVisible(part) ? [{ kind: "content", node: { ...element, children: part } }] : [];
  });
}

/** 子を、印のリンクのところで区切る。文の並び（配列）と、印のリンクが交互に並ぶ */
function splitChildren(children: readonly ContentNode[]): Array<ContentNode[] | YouTubeLink> {
  const parts: Array<ContentNode[] | YouTubeLink> = [];
  let run: ContentNode[] = [];
  parts.push(run);
  const next = () => {
    run = [];
    parts.push(run);
  };
  for (const child of children) {
    if (isYouTubeLink(child)) {
      parts.push(child);
      next();
    } else if (typeof child === "string" || !containsYouTube(child)) {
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

function containsYouTube(node: ContentElement): boolean {
  return node.children.some(
    (child) => typeof child !== "string" && (isYouTubeLink(child) || containsYouTube(child)),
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

/** リンクの中の先頭の画像（sendo が入れたサムネイル）。なければ null */
export function firstImage(nodes: readonly ContentNode[]): ContentElement | null {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    if (node.tag === "img") return node;
    const found = firstImage(node.children);
    if (found !== null) return found;
  }
  return null;
}
