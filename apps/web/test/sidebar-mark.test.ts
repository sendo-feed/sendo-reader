// サイドバーの入口の印のきっかけ（sidebar-mark.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flush, SidebarMarkLike, settle } from "./manage-parts.svelte";

// 同じ道具（manage-parts.svelte.ts）が読み込む購読の管理の窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * サイドバーの Dashboard の入口の印を読むきっかけ（#621 で components/Sidebar.svelte から分けた。
 * docs/decisions/dashboard-issues.md の 7）。Sidebar.svelte と同じく、部品の初期化の中で SidebarMark を作って
 * connect を呼ぶ（manage-parts.svelte.ts）
 */

/** 画面の document の代わり（テストは Node で動く） */
class FakeDocument extends EventTarget {
  visibilityState: "visible" | "hidden" = "visible";
}

let fakeDocument: FakeDocument;
let sidebar: SidebarMarkLike | undefined;

beforeEach(() => {
  fakeDocument = new FakeDocument();
  vi.stubGlobal("document", fakeDocument);
});

afterEach(() => {
  sidebar?.destroy();
  sidebar = undefined;
  vi.unstubAllGlobals();
});

function open(setup?: ConstructorParameters<typeof SidebarMarkLike>[0]): SidebarMarkLike {
  sidebar = new SidebarMarkLike(setup);
  return sidebar;
}

describe("読む範囲", () => {
  test("All を選んでいれば、ユーザーと範囲の頼みを出す", () => {
    const { reader } = open();
    expect(reader.issuesMark.requests).toEqual([
      {
        key: JSON.stringify(["u1", JSON.stringify({ kind: "all" })]),
        userId: "u1",
        scope: { kind: "all" },
      },
    ]);
  });

  test("ワークスペースを選んでいれば、手元にあるものだけの範囲で頼む。範囲が同じなら頼み直さない", () => {
    const { reader } = open((reader) => {
      reader.workspaces = [{ id: "w1" }, { id: "w2" }];
      reader.workspaceIds = ["w2", "gone", "w1"];
    });
    expect(reader.issuesMark.requests.at(-1)?.scope).toEqual({ kind: "ids", ids: ["w1", "w2"] });
    const count = reader.issuesMark.requests.length;

    // 中身が同じ選択を置き直しても、頼み直さない
    reader.workspaceIds = ["w1", "w2"];
    flush();
    expect(reader.issuesMark.requests).toHaveLength(count);
  });

  test("0 件選択と、引き継いだ選択を照らす前は、読まない（印を出さない）", () => {
    const { reader } = open((reader) => {
      reader.workspaceIds = ["w1"];
      reader.workspaceSelectionInherited = true;
    });
    expect(reader.issuesMark.requests).toEqual([null]);

    reader.workspaceSelectionInherited = false;
    reader.workspaceIds = [];
    flush();
    expect(reader.issuesMark.requests.at(-1)).toBeNull();
  });

  test("同期で手元の一覧を読み直している間は、前の範囲のまま", () => {
    const { reader } = open((reader) => {
      reader.workspaces = [{ id: "w1" }];
      reader.workspaceIds = ["w1"];
    });
    const before = reader.issuesMark.requests.length;
    reader.workspaceDataReady = false;
    reader.workspaces = [];
    flush();
    expect(reader.issuesMark.requests).toHaveLength(before);

    reader.workspaces = [{ id: "w1" }];
    reader.workspaceDataReady = true;
    flush();
    expect(reader.issuesMark.requests).toHaveLength(before);
  });

  test("読み直している間にユーザーが替わったら、前のユーザーの範囲を残さず、読まない", () => {
    const { reader } = open((reader) => {
      reader.workspaces = [{ id: "w1" }];
      reader.workspaceIds = ["w1"];
    });
    reader.workspaceDataReady = false;
    reader.user = { id: "u2" };
    flush();
    expect(reader.issuesMark.requests.at(-1)).toBeNull();
  });

  test("ログアウトしたら読まない。ユーザーが替わったら、そのユーザーで頼み直す", () => {
    const { reader } = open();
    reader.user = null;
    flush();
    expect(reader.issuesMark.requests.at(-1)).toBeNull();

    reader.user = { id: "u2" };
    flush();
    expect(reader.issuesMark.requests.at(-1)?.userId).toBe("u2");
  });

  test("同じユーザーの値を置き直しただけでは、頼み直さず、送られていない操作も確かめ直さない", () => {
    const { reader } = open();
    const requests = reader.issuesMark.requests.length;
    const checks = reader.client.pendingChecks.length;
    reader.user = { id: "u1" };
    flush();
    expect(reader.issuesMark.requests).toHaveLength(requests);
    expect(reader.client.pendingChecks).toHaveLength(checks);
  });
});

describe("送られていない操作", () => {
  test("開いたときに確かめ、答えを印に渡す", async () => {
    const { reader } = open();
    expect(reader.client.pendingChecks).toHaveLength(1);
    reader.client.pendingChecks[0]?.resolve(true);
    await settle();
    expect(reader.issuesMark.pending).toEqual([true]);
  });

  test("記事の表が変わったときと、未送信の数が変わったときに確かめ直し、前の答えは使わない", async () => {
    const { reader } = open();
    reader.articlesVersion += 1;
    flush();
    reader.status = { pending: 1, syncing: false };
    flush();
    expect(reader.client.pendingChecks).toHaveLength(3);

    // 古い答えが遅れて届いても使わない
    reader.client.pendingChecks[2]?.resolve(false);
    reader.client.pendingChecks[0]?.resolve(true);
    reader.client.pendingChecks[1]?.resolve(true);
    await settle();
    expect(reader.issuesMark.pending).toEqual([false]);
  });

  test("確かめられない（版の違うタブなど）ときは、送り終えたとみなして読む", async () => {
    const { reader } = open();
    reader.client.pendingChecks[0]?.reject(new Error("version mismatch"));
    await settle();
    expect(reader.issuesMark.pending).toEqual([false]);
  });

  test("ログアウトしている間は確かめない", () => {
    const { reader } = open((reader) => {
      reader.user = null;
    });
    reader.articlesVersion += 1;
    flush();
    expect(reader.client.pendingChecks).toHaveLength(0);
  });
});

describe("ほかのきっかけ", () => {
  test("画面が前に戻ったときだけ印に知らせ、裏に回ったときは知らせない", () => {
    const { reader } = open();
    fakeDocument.visibilityState = "hidden";
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(reader.issuesMark.visibles).toBe(0);
    fakeDocument.visibilityState = "visible";
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(reader.issuesMark.visibles).toBe(1);
  });

  test("手元のデータを消したら印も消す。閉じたら知らせを受けるのをやめる", () => {
    const { reader, destroy } = open();
    reader.client.clear();
    expect(reader.issuesMark.discards).toBe(1);

    destroy();
    sidebar = undefined;
    expect(reader.client.listeners).toBe(0);
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    expect(reader.issuesMark.visibles).toBe(0);
  });
});
