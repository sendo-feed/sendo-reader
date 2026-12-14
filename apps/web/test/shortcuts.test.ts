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
 * （event、e、KeyboardEvent と型を書いた引数の .key、.code、.keyCode、.which か、分割代入の { key }）を読んでいたら落とす。欄やボタンなど、その要素の上で受けるキーは見ない。
 * キーを受けても読まないもの（Reader.svelte は表を引くだけ、閲覧の見張りは操作の時刻を覚えるだけ）はよい
 */
const SOURCES = import.meta.glob<string>("../src/**/*.{svelte,ts}", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** <svelte:window> などの開きタグ。属性の {…} の中（=> の > など）では閉じない */
function windowElements(source: string): string[] {
  const elements: string[] = [];
  for (const match of source.matchAll(/<svelte:(?:window|document|body)\b/g)) {
    let depth = 0;
    let end = match.index;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      else if (char === ">" && depth === 0) break;
    }
    elements.push(source.slice(match.index, end + 1));
  }
  return elements;
}
const KEY_ATTRIBUTE = /\bonkey(?:down|up|press)\b/;
const WINDOW_KEY_LISTENERS = [
  /\b(?:window|document|documentElement|body|globalThis)\s*\.\s*addEventListener\(\s*["'`]key(?:down|up|press)["'`]/,
  /\b(?:window|document|documentElement|body|globalThis)\s*\.\s*onkey(?:down|up|press)\s*=/,
  // svelte/events の on(window, "keydown", …)
  /\bon\(\s*(?:window|document|document\.documentElement|document\.body)\s*,\s*["'`]key(?:down|up|press)["'`]/,
];
/** キーの名前を文字で持ち、window か document で受ける（受ける出来事の一覧を回して足すなど） */
const KEY_EVENT_NAME = /["'`]key(?:down|up|press)["'`]/;
const WINDOW_LISTENER =
  /\b(?:window|document|documentElement)\s*\.\s*addEventListener\(|\bon\(\s*(?:window|document)\b/;
const KEY_PROPERTY = "(?:key|code|keyCode|which)";
/** 出来事によく付ける名前。KeyboardEvent と型を書いた引数の名前も足し、catch で受けたエラーの名前は除く */
const EVENT_NAMES = ["e", "ev", "evt", "event", "keyEvent", "keyboardEvent"];
/** 引数を分割代入で受けて、押されたキーを取り出す（({ key }) => …） */
const KEY_DESTRUCTURE = new RegExp(`\\(\\s*\\{[^}]*\\b${KEY_PROPERTY}\\b[^}]*\\}`);

/** 押されたキーを読むところ（なければ null） */
function keyRead(source: string): string | null {
  const typed = [...source.matchAll(/\b(\w+)\s*:\s*KeyboardEvent\b/g)].map(([, name]) => name);
  const caught = new Set([...source.matchAll(/\bcatch\s*\(\s*(\w+)/g)].map(([, name]) => name));
  const names = [...new Set([...EVENT_NAMES, ...typed])].filter(
    (name) => name !== undefined && !caught.has(name),
  );
  const read =
    names.length === 0
      ? null
      : source.match(new RegExp(`\\b(?:${names.join("|")})\\s*\\.\\s*${KEY_PROPERTY}\\b`));
  return read?.[0] ?? source.match(KEY_DESTRUCTURE)?.[0] ?? null;
}

/** 窓全体で受けたキーを読んでいれば、その説明 */
function windowKeyViolation(source: string): string | null {
  const listens =
    windowElements(source).some((element) => KEY_ATTRIBUTE.test(element)) ||
    WINDOW_KEY_LISTENERS.some((pattern) => pattern.test(source)) ||
    (KEY_EVENT_NAME.test(source) && WINDOW_LISTENER.test(source));
  if (!listens) return null;
  const read = keyRead(source);
  return read === null ? null : `窓全体で受けたキーを読んでいる（${read}）`;
}

describe("窓全体で受けたキーを、表のほかで読まない", () => {
  test("部品とコントローラーのソースを読めている", () => {
    const paths = Object.keys(SOURCES);
    expect(paths).toContain("../src/routes/Reader.svelte");
    expect(paths).toContain("../src/components/Sidebar.svelte");
    expect(paths).toContain("../src/lib/reader/shortcuts.ts");
    expect(paths).toContain("../src/lib/article/article-viewing.svelte.ts");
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
    // 窓全体で受けるのはキーでなく、キーは欄の上で受ける
    '<svelte:window onresize={resize} />\n<input onkeydown={(e) => e.key === "Enter" && save()} />',
    // 窓全体で受けるのがキーでない
    "<svelte:window onpageshow={onPageShow} />\n{#each rows as row (row.key)}{/each}",
  ])("当たらない：%s", (source) => {
    expect(windowKeyViolation(source)).toBeNull();
  });
});
