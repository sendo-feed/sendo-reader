/**
 * キーボードの操作の表と、その引き方。
 *
 * キーの割り当て（routes/Reader.svelte の onKeydown）とヘルプの一覧（components/ShortcutHelp.svelte）は、
 * どちらもこの表（SHORTCUTS）から作る。キーを足すときは、表に 1 行足し、Reader.svelte の操作
 * （ShortcutActions。表の行ごとに 1 つ要る）を書く。ヘルプにはそれで出る。
 *
 * 守っていること：
 * - Reader.svelte は、押されたキー（event.key）を自分で読まず、ShortcutKeys.handle に渡す。ヘルプは
 *   shortcutHelp() の結果だけを出す（apps/web/test/shortcuts.test.ts で確かめている）
 * - 窓全体（window、document、body）で受けたキーは、ここのほかで読まない。apps/web/src のどの部品と
 *   コントローラーも、窓全体でキーを受けて event.key などを読むと、同じテストの検査で落ちる
 * - 1 つのキー（2 打目かどうかも含む）に当たる行は、使える画面が重なる中で 1 つだけにする
 * - 次のときは何もしない：ほかが先に扱った、文字を変換している、Ctrl・Cmd・Alt を押している、文字を
 *   打つ欄の中、ボタン・リンク・summary の上の Enter（それを押す）、窓（dialog）を開いている
 * - g のあと CHORD_TIMEOUT_MS のうちに押したキーは、2 打目（g a など）として引く。2 打目に当たる行が
 *   なければ、1 打目として引き直す
 */

/** ヘルプの分類（この順に出す） */
export const SHORTCUT_GROUPS = ["Navigate", "Actions", "Go to"] as const;
export type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number];

/**
 * どの画面で使えるか
 * - anywhere：どの画面でも
 * - list：一覧のある画面（記事を開いていても）
 * - listOrDashboardArticle：一覧のある画面と、Dashboard から開いた記事の画面（Dashboard から開いた記事には
 *   前後の記事への移動がない。docs/decisions/dashboard.md の 6）
 */
export type ShortcutWhere = "anywhere" | "list" | "listOrDashboardArticle";

/** 今の画面 */
export interface ShortcutPlace {
  /** 一覧のある画面か */
  list: boolean;
  /** Dashboard から開いた記事の画面か */
  dashboardArticle: boolean;
}

interface ShortcutDefinition {
  /** 押すキー（KeyboardEvent.key）。英大文字は Shift と一緒に押すキー */
  keys: readonly string[];
  /** CHORD_KEY のあとに押す 2 打目か */
  chord: boolean;
  where: ShortcutWhere;
  group: ShortcutGroup;
  /** ヘルプの文 */
  label: string;
}

/** 2 打目を待つ 1 打目のキー */
export const CHORD_KEY = "g";
/** 1 打目のあと、2 打目を待つ時間 */
export const CHORD_TIMEOUT_MS = 1500;

/** キーボードの操作の表。ヘルプには、分類ごとにこの順で出す */
export const SHORTCUTS = {
  openNext: { keys: ["j"], chord: false, where: "list", group: "Navigate", label: "Open next" },
  openPrevious: {
    keys: ["k"],
    chord: false,
    where: "list",
    group: "Navigate",
    label: "Open previous",
  },
  selectNext: { keys: ["n"], chord: false, where: "list", group: "Navigate", label: "Select next" },
  selectPrevious: {
    keys: ["p"],
    chord: false,
    where: "list",
    group: "Navigate",
    label: "Select previous",
  },
  openSelected: {
    keys: ["o", "Enter"],
    chord: false,
    where: "list",
    group: "Navigate",
    label: "Open selected",
  },
  close: { keys: ["Escape"], chord: false, where: "anywhere", group: "Navigate", label: "Close" },
  toggleRead: {
    keys: ["m"],
    chord: false,
    where: "listOrDashboardArticle",
    group: "Actions",
    label: "Toggle read",
  },
  toggleSaved: {
    keys: ["s"],
    chord: false,
    where: "listOrDashboardArticle",
    group: "Actions",
    label: "Save / Unsave",
  },
  openOriginal: {
    keys: ["v"],
    chord: false,
    where: "listOrDashboardArticle",
    group: "Actions",
    label: "Open original in new tab",
  },
  toggleTranslation: {
    keys: ["t"],
    chord: false,
    where: "listOrDashboardArticle",
    group: "Actions",
    label: "Translate / switch translation and original",
  },
  markAllRead: {
    keys: ["A"],
    chord: false,
    where: "list",
    group: "Actions",
    label: "Mark all as read",
  },
  goAll: { keys: ["a"], chord: true, where: "anywhere", group: "Go to", label: "All" },
  goRecentlyRead: {
    keys: ["r"],
    chord: true,
    where: "anywhere",
    group: "Go to",
    label: "Recently Read",
  },
  goSaved: { keys: ["s"], chord: true, where: "anywhere", group: "Go to", label: "Saved" },
  nextUnreadFeed: {
    keys: ["J"],
    chord: false,
    where: "list",
    group: "Go to",
    label: "Next unread feed",
  },
  previousUnreadFeed: {
    keys: ["K"],
    chord: false,
    where: "list",
    group: "Go to",
    label: "Previous unread feed",
  },
  search: {
    keys: ["/"],
    chord: false,
    where: "anywhere",
    group: "Go to",
    label: "Search articles",
  },
  goManage: { keys: ["m"], chord: true, where: "anywhere", group: "Go to", label: "Manage feeds" },
  syncNow: { keys: ["r"], chord: false, where: "anywhere", group: "Go to", label: "Sync now" },
  showShortcuts: {
    keys: ["?"],
    chord: false,
    where: "anywhere",
    group: "Go to",
    label: "Show shortcuts",
  },
} as const satisfies Record<string, ShortcutDefinition>;

export type ShortcutId = keyof typeof SHORTCUTS;
/** 表の行ごとの操作。表にない操作は書けず、表の行の操作は省けない */
export type ShortcutActions = Record<ShortcutId, () => void>;

const ENTRIES = Object.entries(SHORTCUTS) as [ShortcutId, ShortcutDefinition][];

/** where の行を、place で使えるか */
export function usableIn(where: ShortcutWhere, place: ShortcutPlace): boolean {
  if (where === "anywhere") return true;
  if (where === "list") return place.list;
  return place.list || place.dashboardArticle;
}

/** key（2 打目なら chord）に当たる、place で使える行 */
export function findShortcut(
  key: string,
  chord: boolean,
  place: ShortcutPlace,
): ShortcutId | undefined {
  for (const [id, shortcut] of ENTRIES) {
    if (shortcut.chord === chord && shortcut.keys.includes(key) && usableIn(shortcut.where, place))
      return id;
  }
  return undefined;
}

/** ヘルプに出すキーの名前（英大文字は Shift と一緒に押す） */
function keyCaps(key: string): string[] {
  if (key === "Escape") return ["Esc"];
  if (/^[A-Z]$/.test(key)) return ["Shift", key];
  return [key];
}

export interface ShortcutHelpRow {
  /** 並べて出すキーの名前 */
  keys: string[];
  label: string;
}

/** ヘルプの一覧。分類ごとに、表の順 */
export function shortcutHelp(): { title: ShortcutGroup; rows: ShortcutHelpRow[] }[] {
  return SHORTCUT_GROUPS.map((title) => ({
    title,
    rows: ENTRIES.filter(([, shortcut]) => shortcut.group === title).map(([, shortcut]) => ({
      keys: [...(shortcut.chord ? [CHORD_KEY] : []), ...shortcut.keys.flatMap(keyCaps)],
      label: shortcut.label,
    })),
  }));
}

/** handle に渡すキーの知らせ（KeyboardEvent のうち、使うところ） */
export type ShortcutKeyEvent = Pick<
  KeyboardEvent,
  | "key"
  | "target"
  | "defaultPrevented"
  | "isComposing"
  | "ctrlKey"
  | "metaKey"
  | "altKey"
  | "preventDefault"
>;

/** 押されたキーを表で引いて、操作を呼ぶ。2 打目を待っているかを覚える */
export class ShortcutKeys {
  #chord = false;
  #chordTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #dialogOpen: () => boolean;

  /** dialogOpen は、窓を開いているか（テストで差し替える） */
  constructor(dialogOpen = () => document.querySelector("dialog[open]") !== null) {
    this.#dialogOpen = dialogOpen;
  }

  /** 表に当たれば、ブラウザーの既定の動きを止めて操作を呼ぶ */
  handle(event: ShortcutKeyEvent, place: ShortcutPlace, actions: ShortcutActions): void {
    if (this.#ignored(event)) return;
    let id: ShortcutId | undefined;
    if (this.#chord) {
      this.#chord = false;
      clearTimeout(this.#chordTimer);
      id = findShortcut(event.key, true, place);
    }
    id ??= findShortcut(event.key, false, place);
    if (id !== undefined) {
      event.preventDefault();
      actions[id]();
      return;
    }
    if (event.key === CHORD_KEY) {
      event.preventDefault();
      this.#chord = true;
      this.#chordTimer = setTimeout(() => {
        this.#chord = false;
      }, CHORD_TIMEOUT_MS);
    }
  }

  /** キーの操作をしないときか（文字を打っている、窓を開いている、など） */
  #ignored(event: ShortcutKeyEvent): boolean {
    if (event.defaultPrevented || event.isComposing) return true;
    if (event.ctrlKey || event.metaKey || event.altKey) return true;
    const target = event.target;
    if (target instanceof HTMLElement) {
      if (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return true;
      // ボタンやリンクの上の Enter は、それを押す
      if (event.key === "Enter" && /^(BUTTON|A|SUMMARY)$/.test(target.tagName)) return true;
    }
    return this.#dialogOpen();
  }
}
