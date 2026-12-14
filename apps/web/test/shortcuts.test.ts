// 部品のソースを文字のまま読む（?raw）の型は vite が持つ
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import helpSource from "../src/components/ShortcutHelp.svelte?raw";
import sidebarSource from "../src/components/Sidebar.svelte?raw";
import {
  CHORD_TIMEOUT_MS,
  SHORTCUTS,
  type ShortcutActions,
  type ShortcutId,
  type ShortcutKeyEvent,
  ShortcutKeys,
  type ShortcutPlace,
  shortcutHelp,
  usableIn,
} from "../src/lib/reader/shortcuts";
import readerSource from "../src/routes/Reader.svelte?raw";

/**
 * キーボードの操作の表（lib/reader/shortcuts.ts）。Reader.svelte の onKeydown と同じく、ShortcutKeys.handle に
 * キーの知らせを順に渡して、呼ばれた操作を見る
 */

const LIST: ShortcutPlace = { list: true, dashboardArticle: false };
const DASHBOARD_ARTICLE: ShortcutPlace = { list: false, dashboardArticle: true };
/** 一覧も Dashboard の記事もない画面（Dashboard、Settings など） */
const OTHER: ShortcutPlace = { list: false, dashboardArticle: false };

/** 画面の要素の代わり（テストは Node で動き、HTMLElement がない） */
class FakeElement {
  constructor(
    readonly tagName: string,
    readonly isContentEditable = false,
  ) {}
}

interface FakeKey extends ShortcutKeyEvent {
  prevented: boolean;
}

function keydown(key: string, init: Partial<ShortcutKeyEvent> = {}): FakeKey {
  const event: FakeKey = {
    key,
    target: null,
    defaultPrevented: false,
    isComposing: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    ...init,
  };
  return event;
}

/** 呼ばれた操作を順に記録する操作の一覧 */
function recorder(): { actions: ShortcutActions; calls: ShortcutId[] } {
  const calls: ShortcutId[] = [];
  const actions = Object.fromEntries(
    Object.keys(SHORTCUTS).map((id) => [id, () => void calls.push(id as ShortcutId)]),
  ) as unknown as ShortcutActions;
  return { actions, calls };
}

let dialogOpen = false;
let keys: ShortcutKeys;
let actions: ShortcutActions;
let calls: ShortcutId[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("HTMLElement", FakeElement);
  dialogOpen = false;
  keys = new ShortcutKeys(() => dialogOpen);
  ({ actions, calls } = recorder());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** キーを順に押し、最後のキーで呼ばれた操作（なければ null）と、既定の動きを止めたか */
function press(place: ShortcutPlace, ...sequence: (string | FakeKey)[]) {
  let last: FakeKey | undefined;
  for (const item of sequence) {
    calls.length = 0;
    last = typeof item === "string" ? keydown(item) : item;
    keys.handle(last, place, actions);
  }
  return { called: calls[0] ?? null, prevented: last?.prevented ?? false };
}

describe("表の引き方", () => {
  // 表にする前の onKeydown の割り当てと同じか
  const SINGLE: [string, ShortcutId][] = [
    ["j", "openNext"],
    ["k", "openPrevious"],
    ["n", "selectNext"],
    ["p", "selectPrevious"],
    ["o", "openSelected"],
    ["Enter", "openSelected"],
    ["Escape", "close"],
    ["m", "toggleRead"],
    ["s", "toggleSaved"],
    ["v", "openOriginal"],
    ["t", "toggleTranslation"],
    ["A", "markAllRead"],
    ["J", "nextUnreadFeed"],
    ["K", "previousUnreadFeed"],
    ["/", "search"],
    ["r", "syncNow"],
    ["?", "showShortcuts"],
  ];
  const ANYWHERE = new Set<ShortcutId>(["close", "search", "syncNow", "showShortcuts"]);
  const ARTICLE = new Set<ShortcutId>([
    "toggleRead",
    "toggleSaved",
    "openOriginal",
    "toggleTranslation",
  ]);

  test.each(SINGLE)("一覧のある画面で %s は %s", (key, id) => {
    expect(press(LIST, key)).toEqual({ called: id, prevented: true });
  });

  test.each(SINGLE)("Dashboard から開いた記事の画面で %s", (key, id) => {
    const expected = ANYWHERE.has(id) || ARTICLE.has(id) ? id : null;
    expect(press(DASHBOARD_ARTICLE, key)).toEqual({
      called: expected,
      prevented: expected !== null,
    });
  });

  test.each(SINGLE)("一覧も記事もない画面で %s", (key, id) => {
    const expected = ANYWHERE.has(id) ? id : null;
    expect(press(OTHER, key)).toEqual({ called: expected, prevented: expected !== null });
  });

  const CHORDS: [string, ShortcutId][] = [
    ["a", "goAll"],
    ["r", "goRecentlyRead"],
    ["s", "goSaved"],
    ["m", "goManage"],
  ];

  test.each(CHORDS)("g %s は %s（どの画面でも）", (key, id) => {
    for (const place of [LIST, DASHBOARD_ARTICLE, OTHER]) {
      expect(press(place, "g", key)).toEqual({ called: id, prevented: true });
    }
  });

  test("g だけでは何も呼ばず、既定の動きは止める", () => {
    expect(press(LIST, "g")).toEqual({ called: null, prevented: true });
  });

  test("g のあと 2 打目にないキーは、1 打目として引く", () => {
    expect(press(LIST, "g", "j")).toEqual({ called: "openNext", prevented: true });
    // 2 打目を待つのは 1 回だけ
    expect(press(LIST, "a")).toEqual({ called: null, prevented: false });
  });

  test("g g は、2 打目を待ち直す", () => {
    expect(press(LIST, "g", "g", "a")).toEqual({ called: "goAll", prevented: true });
  });

  test("g のあと 1.5 秒たつと、2 打目として引かない", () => {
    press(LIST, "g");
    vi.advanceTimersByTime(CHORD_TIMEOUT_MS - 1);
    expect(press(LIST, "a")).toEqual({ called: "goAll", prevented: true });
    press(LIST, "g");
    vi.advanceTimersByTime(CHORD_TIMEOUT_MS);
    expect(press(LIST, "a")).toEqual({ called: null, prevented: false });
    press(LIST, "g");
    vi.advanceTimersByTime(CHORD_TIMEOUT_MS);
    expect(press(LIST, "s")).toEqual({ called: "toggleSaved", prevented: true });
  });

  test("表にないキーは何もしない", () => {
    for (const key of ["x", "a", "G", "ArrowDown", " "]) {
      expect(press(LIST, key)).toEqual({ called: null, prevented: false });
    }
  });

  test("1 つのキーに当たる行は、使える画面が重なる中で 1 つだけ", () => {
    for (const place of [LIST, DASHBOARD_ARTICLE, OTHER]) {
      const seen = new Set<string>();
      for (const [id, shortcut] of Object.entries(SHORTCUTS)) {
        if (!usableIn(shortcut.where, place)) continue;
        for (const key of shortcut.keys) {
          const entry = `${shortcut.chord ? "g " : ""}${key}`;
          expect(seen.has(entry), `${entry}（${id}）`).toBe(false);
          seen.add(entry);
        }
      }
    }
  });
});

describe("キーの操作をしないとき", () => {
  test("文字を打つ欄の中", () => {
    for (const target of [
      new FakeElement("INPUT"),
      new FakeElement("TEXTAREA"),
      new FakeElement("SELECT"),
      new FakeElement("DIV", true),
    ]) {
      expect(press(LIST, keydown("j", { target: target as unknown as EventTarget }))).toEqual({
        called: null,
        prevented: false,
      });
    }
  });

  test("ボタン・リンク・summary の上の Enter はそれを押す。ほかのキーは引く", () => {
    for (const tag of ["BUTTON", "A", "SUMMARY"]) {
      const target = new FakeElement(tag) as unknown as EventTarget;
      expect(press(LIST, keydown("Enter", { target }))).toEqual({
        called: null,
        prevented: false,
      });
      expect(press(LIST, keydown("j", { target }))).toEqual({
        called: "openNext",
        prevented: true,
      });
    }
    const target = new FakeElement("DIV") as unknown as EventTarget;
    expect(press(LIST, keydown("Enter", { target }))).toEqual({
      called: "openSelected",
      prevented: true,
    });
  });

  test("窓を開いている", () => {
    dialogOpen = true;
    expect(press(LIST, "?")).toEqual({ called: null, prevented: false });
    expect(press(LIST, "Escape")).toEqual({ called: null, prevented: false });
  });

  test("Ctrl・Cmd・Alt を押している", () => {
    for (const modifier of ["ctrlKey", "metaKey", "altKey"] as const) {
      expect(press(LIST, keydown("r", { [modifier]: true }))).toEqual({
        called: null,
        prevented: false,
      });
      // 2 打目を待っていても、待ったまま何もしない
      expect(press(LIST, "g", keydown("a", { [modifier]: true }))).toEqual({
        called: null,
        prevented: false,
      });
      expect(press(LIST, "a")).toEqual({ called: "goAll", prevented: true });
    }
  });

  test("文字を変換している、ほかが先に扱った", () => {
    expect(press(LIST, keydown("j", { isComposing: true }))).toEqual({
      called: null,
      prevented: false,
    });
    expect(press(LIST, keydown("j", { defaultPrevented: true }))).toEqual({
      called: null,
      prevented: false,
    });
  });
});

describe("ヘルプの一覧", () => {
  test("表にする前の一覧と同じ（分類、並び、文）", () => {
    expect(shortcutHelp()).toEqual([
      {
        title: "Navigate",
        rows: [
          { keys: ["j"], label: "Open next" },
          { keys: ["k"], label: "Open previous" },
          { keys: ["n"], label: "Select next" },
          { keys: ["p"], label: "Select previous" },
          { keys: ["o", "Enter"], label: "Open selected" },
          { keys: ["Esc"], label: "Close" },
        ],
      },
      {
        title: "Actions",
        rows: [
          { keys: ["m"], label: "Toggle read" },
          { keys: ["s"], label: "Save / Unsave" },
          { keys: ["v"], label: "Open original in new tab" },
          { keys: ["t"], label: "Translate / switch translation and original" },
          { keys: ["Shift", "A"], label: "Mark all as read" },
        ],
      },
      {
        title: "Go to",
        rows: [
          { keys: ["g", "a"], label: "All" },
          { keys: ["g", "r"], label: "Recently Read" },
          { keys: ["g", "s"], label: "Saved" },
          { keys: ["Shift", "J"], label: "Next unread feed" },
          { keys: ["Shift", "K"], label: "Previous unread feed" },
          { keys: ["/"], label: "Search articles" },
          { keys: ["g", "m"], label: "Manage feeds" },
          { keys: ["r"], label: "Sync now" },
          { keys: ["?"], label: "Show shortcuts" },
        ],
      },
    ]);
  });

  test("表の行は、どれもヘルプに出る", () => {
    const labels = shortcutHelp().flatMap((group) => group.rows.map((row) => row.label));
    expect(labels).toHaveLength(Object.keys(SHORTCUTS).length);
    expect(new Set(labels)).toEqual(new Set(Object.values(SHORTCUTS).map((s) => s.label)));
  });
});

// キーの割り当てとヘルプの一覧を、表のほかに書いていないか（表を通さない割り当てや行を止める）
describe("表のほかに書いていない", () => {
  test("Reader.svelte は押されたキーを自分で読まない", () => {
    const reader = readerSource;
    expect(reader).not.toMatch(/\.(key|keyCode|which)\b|\bevent\.code\b/);
    // キーを受けるのは onKeydown の 1 か所だけで、そこは表を引く
    expect(reader.match(/\w*(keydown|keyup|keypress)/gi)).toEqual([
      "onKeydown",
      "onkeydown",
      "onKeydown",
    ]);
    expect(reader).toMatch(/shortcutKeys\.handle\(/);
  });

  test("ShortcutHelp.svelte は表から作った一覧だけを出す", () => {
    const help = helpSource;
    const markup = help.slice(help.indexOf("</script>"), help.indexOf("<style>"));
    expect(help).toMatch(/const GROUPS = shortcutHelp\(\);/);
    expect(markup.match(/<kbd\b[^>]*>[^<]*<\/kbd>/g)).toEqual(["<kbd>{key}</kbd>"]);
    expect(markup.match(/<(dt|dd)\b/g)).toEqual(["<dt", "<dd"]);
    expect(markup.match(/<dd\b[^>]*>[^<]*<\/dd>/g)).toEqual(["<dd>{label}</dd>"]);
    expect(markup.match(/\{#each .*\}$/gm)?.map((line: string) => line.trim())).toEqual([
      "{#each GROUPS as group (group.title)}",
      "{#each group.rows as { keys, label } (label)}",
      "{#each keys as key (key)}",
    ]);
  });
});

/**
 * 検査：窓全体（window、document、body）で受けたキーを、表のほかで読まない。
 * apps/web/src の部品とコントローラー（.svelte、.ts）を見る。窓全体でキーを受けるファイル（<svelte:window> などの
 * onkeydown ／ onkeyup ／ onkeypress、window や document の addEventListener や onkeydown）が、押されたキー
 * 窓全体で受ける処理（同じファイルで名前から引いた定義を含む）の中で、受けた出来事の .key、.code、.keyCode、.which か、
 * 分割代入の { key } を読んでいたら落とす。処理の外（欄の上のキーや、catch のエラーの e.code）は見ない。欄やボタンなど、その要素の上で受けるキーは見ない。
 * キーを受けても読まないもの（Reader.svelte は表を引くだけ、閲覧の見張りは操作の時刻を覚えるだけ）はよい
 */
const SOURCES = import.meta.glob<string>("../src/**/*.{svelte,ts}", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** start の開きかっこ（( { [）に対応する閉じかっこの次の位置。文字列の中のかっこは数えない */
function closeOf(source: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (quote !== null) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(" || char === "{" || char === "[") depth += 1;
    else if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

/**
 * start から、かっこと文字列の外の , ; ) } の手前までの式と、その終わりの位置。先頭の空白と改行は読み飛ばす。
 * 改行は、式が => や演算子で終わっていない（続きがない）ときだけ、式の終わりとみなす
 */
function expressionEnd(source: string, start: number): { text: string; end: number } {
  let i = start;
  while (i < source.length && /\s/.test(source[i] ?? "")) i += 1;
  const from = i;
  while (i < source.length) {
    const char = source[i] ?? "";
    if ("({[".includes(char)) i = closeOf(source, i);
    else if (char === '"' || char === "'" || char === "`") {
      i += 1;
      while (i < source.length && source[i] !== char) i += source[i] === "\\" ? 2 : 1;
      i += 1;
    } else if (",;)}]".includes(char)) break;
    else if (char === "\n" && !/(?:=>|[=&|?:+\-*/!<>,(])\s*$/.test(source.slice(from, i))) break;
    else i += 1;
  }
  return { text: source.slice(from, i).trim(), end: i };
}

function expressionAt(source: string, start: number): string {
  return expressionEnd(source, start).text;
}

/** 呼び出しの引数（start は開きかっこ）。かっこの外の , で分ける */
function argumentsAt(source: string, start: number): string[] {
  const inner = source.slice(0, closeOf(source, start) - 1);
  const args: string[] = [];
  let i = start + 1;
  while (i < inner.length) {
    const { text, end } = expressionEnd(inner, i);
    if (text !== "") args.push(text);
    if (inner[end] !== ",") break;
    i = end + 1;
  }
  return args;
}

const KEY_TYPE = /^["'`]key(?:down|up|press)["'`]$/;
const STRING = /^["'`]/;
const WINDOW_TARGET = String.raw`(?:window|document|document\.documentElement|document\.body|globalThis)`;

/**
 * 窓全体でキーを受ける処理（式）。<svelte:window> などの onkeydown ／ onkeyup ／ onkeypress、window や document の
 * addEventListener と onkeydown、svelte/events の on(window, …)。受ける出来事の名前が文字でないとき（一覧を回して
 * 足すなど）は、ファイルにキーの出来事の名前があれば、キーを受ける処理とみなす
 */
function windowKeyHandlers(source: string): string[] {
  const handlers: string[] = [];
  for (const match of source.matchAll(/<svelte:(?:window|document|body)\b/g)) {
    let end = match.index;
    for (let depth = 0; end < source.length; end += 1) {
      const char = source[end];
      if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      else if (char === ">" && depth === 0) break;
    }
    const element = source.slice(match.index, end);
    for (const attribute of element.matchAll(/\bonkey(?:down|up|press)\s*=\s*\{/g)) {
      const open = attribute.index + attribute[0].length - 1;
      handlers.push(element.slice(open + 1, closeOf(element, open) - 1).trim());
    }
  }
  const mentionsKeyEvent = /["'`]key(?:down|up|press)["'`]/.test(source);
  const calls = [
    {
      pattern: new RegExp(String.raw`\b${WINDOW_TARGET}\s*\.\s*addEventListener\s*\(`, "g"),
      type: 0,
    },
    { pattern: new RegExp(String.raw`\bon\s*\(\s*(?=${WINDOW_TARGET}\s*,)`, "g"), type: 1 },
  ];
  for (const { pattern, type } of calls) {
    for (const match of source.matchAll(pattern)) {
      const open = source.lastIndexOf("(", match.index + match[0].length);
      const args = argumentsAt(source, open);
      const name = args[type] ?? "";
      const handler = args[type + 1];
      if (handler === undefined) continue;
      if (KEY_TYPE.test(name) || (!STRING.test(name) && mentionsKeyEvent)) handlers.push(handler);
    }
  }
  const property = new RegExp(
    String.raw`\b${WINDOW_TARGET}\s*\.\s*onkey(?:down|up|press)\s*=(?!=)`,
    "g",
  );
  for (const match of source.matchAll(property)) {
    handlers.push(expressionAt(source, match.index + match[0].length));
  }
  return handlers;
}

/** 名前で渡した処理を、同じファイルの定義（function、const、クラスの欄と手続き）から引く */
function resolveHandler(source: string, handler: string): string | null {
  const name = handler.match(/^(?:this\s*\.\s*)?#?([A-Za-z_$][\w$]*)$/)?.[1];
  if (name === undefined) return handler;
  const definitions = [
    new RegExp(String.raw`\bfunction\s+${name}\s*(?=\()`),
    new RegExp(
      String.raw`(?:^|[\s;{])#?${name}\s*(?::[^=\n]*)?=\s*(?:async\s+)?(?:function\b[^(]*)?(?=\(|[A-Za-z_$][\w$]*\s*=>)`,
      "m",
    ),
    // クラスの手続き（呼び出しと分けるため、引数のあとに { が続くものだけ）
    new RegExp(
      String.raw`(?:^|[\s{;}])(?:(?:private|protected|public|static|async)\s+)*#?${name}\s*(?=\([^()]*\)\s*(?::[^{=;]*)?\{)`,
    ),
  ];
  for (const definition of definitions) {
    const match = source.match(definition);
    if (match?.index === undefined) continue;
    let start = match.index + match[0].length;
    if (!source.startsWith("(", start) && !/^[A-Za-z_$]/.test(source.slice(start))) {
      start = source.indexOf("(", start);
    }
    const rest = source.slice(start);
    const params = rest.startsWith("(")
      ? closeOf(rest, 0)
      : (rest.match(/^[\w$]+/)?.[0].length ?? 0);
    const after = rest.slice(params);
    const body = after.search(/\{|=>/);
    if (body === -1) return null;
    const arrow = after.slice(body).startsWith("=>");
    const bodyStart = arrow ? body + 2 : body;
    const bodyText = after.slice(bodyStart).trimStart();
    const bodyEnd = bodyText.startsWith("{")
      ? closeOf(bodyText, 0)
      : expressionAt(bodyText, 0).length;
    return `${rest.slice(0, params)} => ${bodyText.slice(0, bodyEnd)}`;
  }
  return null;
}

const KEY_PROPERTY = "(?:key|code|keyCode|which)";

/**
 * 処理が、受けた出来事の押されたキーを読むところ（なければ null）。出来事は 1 つ目の引数。出来事を 1 つ目の引数に
 * して同じファイルの手続きへ渡していれば、その先も見る（2 段まで。表の ShortcutKeys.handle のような、ほかの
 * ものの手続きへ渡すのは見ない）
 */
function keyReadIn(handler: string, source = "", depth = 0): string | null {
  const head = handler.match(/^\s*(?:async\s+)?(?:function\b[^(]*)?(\(|[A-Za-z_$][\w$]*\s*=>)/);
  if (head?.index === undefined) return null;
  let param: string;
  let body: string;
  if (head[1] === "(") {
    const open = handler.indexOf("(", head.index);
    const close = closeOf(handler, open);
    param = argumentsAt(handler, open)[0] ?? "";
    body = handler.slice(close);
  } else {
    param = (head[1] ?? "").replace(/\s*=>$/, "");
    body = handler.slice(head[0].length);
  }
  param = param.replace(/\s*[:=][^{}]*$/, "").trim();
  if (param.startsWith("{")) {
    return new RegExp(String.raw`\b${KEY_PROPERTY}\b`).test(param)
      ? `{ ${param.slice(1, -1).trim()} }`
      : null;
  }
  if (!/^[A-Za-z_$][\w$]*$/.test(param)) return null;
  const read = body.match(new RegExp(String.raw`\b${param}\s*\??\.\s*${KEY_PROPERTY}\b`))?.[0];
  if (read !== undefined) return read;
  if (depth >= 2) return null;
  const forward = new RegExp(
    String.raw`(?:(?<![\w$.#])|\bthis\s*\.\s*)(#?[A-Za-z_$][\w$]*)\s*\(\s*${param}\s*[,)]`,
    "g",
  );
  for (const [, callee] of body.matchAll(forward)) {
    if (callee === undefined || /^(?:if|while|for|switch|return)$/.test(callee)) continue;
    const resolved = resolveHandler(source, callee.replace(/^#/, ""));
    const next = resolved === null ? null : keyReadIn(resolved, source, depth + 1);
    if (next !== null) return next;
  }
  return null;
}

/** 窓全体で受けたキーを読んでいれば、その説明 */
function windowKeyViolation(source: string): string | null {
  for (const handler of windowKeyHandlers(source)) {
    const resolved = resolveHandler(source, handler);
    const read = resolved === null ? null : keyReadIn(resolved, source);
    if (read !== null) return `窓全体で受けたキーを読んでいる（${read}）`;
  }
  return null;
}

describe("窓全体で受けたキーを、表のほかで読まない", () => {
  test("部品とコントローラーのソースを読めている", () => {
    const paths = Object.keys(SOURCES);
    expect(paths).toContain("../src/routes/Reader.svelte");
    expect(paths).toContain("../src/components/Sidebar.svelte");
    expect(paths).toContain("../src/lib/reader/shortcuts.ts");
    expect(paths).toContain("../src/lib/article/article-viewing.svelte.ts");
  });

  test("今の窓全体でキーを受ける処理を見つけて、定義まで引けている", () => {
    expect(windowKeyHandlers(readerSource)).toEqual(["onKeydown"]);
    expect(resolveHandler(readerSource, "onKeydown")).toMatch(/shortcutKeys\.handle\(/);
    const viewing = SOURCES["../src/lib/article/article-viewing.svelte.ts"] ?? "";
    expect(windowKeyHandlers(viewing)).toContain("operation");
    expect(resolveHandler(viewing, "operation")).not.toBeNull();
  });

  test("どのファイルにもない", () => {
    const violations = Object.entries(SOURCES).flatMap(([path, source]) => {
      const violation = windowKeyViolation(source);
      return violation === null ? [] : [`${path}: ${violation}`];
    });
    expect(violations).toEqual([]);
  });

  test("Sidebar.svelte に、window の keydown で event.key を見る処理を書くと落ちる", () => {
    expect(windowKeyViolation(sidebarSource)).toBeNull();
    const handler = `<script lang="ts">
  function onKeydown(event: KeyboardEvent) {
    if (event.key === "b") open = !open;
  }
</script>
<svelte:window onkeydown={onKeydown} />
`;
    expect(windowKeyViolation(`${sidebarSource}\n${handler}`)).toBe(
      "窓全体で受けたキーを読んでいる（event.key）",
    );
  });

  test.each([
    '<svelte:document onkeydown={(e) => e.code === "KeyB" && toggle()} />',
    '<svelte:body onkeyup={(e) => e.key === "b" && toggle()} />',
    'window.addEventListener("keydown", (e) => { if (e.key === "b") toggle(); });',
    "document.addEventListener('keyup', (e) => e.keyCode === 66 && toggle());",
    "window.onkeydown = (e) => e.which === 66 && toggle();",
    // 前にほかの属性（=> を含む）があっても
    '<svelte:window onresize={() => r()} onkeydown={(e) => e.key === "b" && t()} />',
    'on(window, "keydown", (event) => event.key === "b" && toggle());',
    'document.documentElement.addEventListener("keydown", (e) => e.key === "b" && t());',
    // 閉じタグを書く形、引数を分割代入で受ける形、引数に別の名前を付ける形
    '<svelte:window onkeydown={(e) => e.key === "b" && t()}></svelte:window>',
    '<svelte:window onkeydown={({ key }) => key === "b" && t()} />',
    '<svelte:window onkeydown={onKey} />\nfunction onKey(k: KeyboardEvent) { if (k.key === "b") t(); }',
    // 引数を複数行に分けて書く形
    'window.addEventListener(\n  "keydown",\n  (e) => {\n    if (e.key === "b") toggle();\n  },\n);',
    'on(\n  window,\n  "keydown",\n  (event) =>\n    event.key === "b" && toggle(),\n);',
    'window.onkeydown =\n  (e) => e.key === "b" && toggle();',
    // 名前付きの関数とクラスの手続きで、引数を分割代入で受ける形
    '<svelte:window onkeydown={onKey} />\nfunction onKey({ key }: KeyboardEvent) { if (key === "b") toggle(); }',
    'class C { onKey({ code }: KeyboardEvent) { if (code === "KeyB") t(); }\n  connect() { window.addEventListener("keydown", (e) => this.onKey(e)); } }',
    // 同じファイルのほかの catch (e) があっても
    'window.addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "b") toggle(); });\ntry { save(); } catch (e) { report(e); }',
    // コントローラーのクラスの欄に置いた処理
    'class C { #onKey = (event: KeyboardEvent) => { if (event.key === "b") t(); };\n  connect() { window.addEventListener("keydown", this.#onKey); } }',
    'class C { onKey(event: KeyboardEvent) { if (event.code === "KeyB") t(); }\n  connect() { document.addEventListener("keydown", (e) => this.onKey(e)); } }',
    // 受ける出来事の名前を一覧に持ち、回して足す
    'const TYPES = ["keydown"]; for (const t of TYPES) window.addEventListener(t, (e) => read(e.key));',
  ])("窓全体で受けたキーを読むと落ちる：%s", (source) => {
    expect(windowKeyViolation(source)).not.toBeNull();
  });

  test.each([
    // 欄やボタンの上で受けるキー
    '<input onkeydown={(e) => e.key === "Enter" && save()} />',
    // 窓全体で受けても、キーを読まない（表を引く、操作の時刻を覚える）
    "<svelte:window onkeydown={onKeydown} />\nfunction onKeydown(e) { keys.handle(e, place, actions); }",
    'const OPERATIONS = ["keydown", "pointerdown"]; for (const t of OPERATIONS) window.addEventListener(t, touch);',
    // 窓全体でキーを受けて表を引くファイルに、エラーの符号や一覧の key がある
    '<svelte:window onkeydown={onKeydown} />\nif (error.code === "server_outdated") stop();\n{#each rows as row (row.key)}{/each}',
    // catch で受けたエラーの符号
    '<svelte:window onkeydown={onKeydown} />\ntry { go(); } catch (e) { if (e.code === "server_outdated") stop(); }',
    // 閉じタグを書く window のあとの、欄の上で受けるキー
    '<svelte:window onresize={r}></svelte:window>\n<input onkeydown={(e) => e.key === "Enter" && s()} />',
    // 窓全体でキーを受けて時刻を覚えるだけで、キーは欄の上で読む
    '<svelte:window onkeydown={touch} />\n<input onkeydown={(e) => e.key === "Enter" && save()} />',
    // 窓全体で受けるのはキーでなく、キーは欄の上で受ける
    '<svelte:window onresize={resize} />\n<input onkeydown={(e) => e.key === "Enter" && save()} />',
    // 窓全体で受けるのがキーでない
    "<svelte:window onpageshow={onPageShow} />\n{#each rows as row (row.key)}{/each}",
  ])("当たらない：%s", (source) => {
    expect(windowKeyViolation(source)).toBeNull();
  });
});
