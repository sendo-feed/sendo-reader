import type { Folder, Workspace } from "@sendo-reader/core";
import { describe, expect, test } from "vitest";
import { ManageActions, type ManageActionsReader } from "../src/lib/manage/manage-actions";

/**
 * 購読の管理のフォルダ・ワークスペース・表示名・OPML の操作（#621 で components/manage/ の部品から分けた）。
 * 部品と同じく、reader を渡して作り、押した操作を呼ぶ
 */

function harness(fail?: Error) {
  const calls: unknown[][] = [];
  let created: (id: string) => void = () => {};
  const call =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      if (fail !== undefined) throw fail;
    };
  const reader: {
    -readonly [K in keyof ManageActionsReader]: ManageActionsReader[K];
  } = {
    user: { id: "u1" },
    workspaceIds: undefined,
    client: {
      createFolder: (name: string) => {
        calls.push(["createFolder", name]);
        if (fail !== undefined) return Promise.reject(fail);
        return new Promise<string>((resolve) => (created = resolve));
      },
      renameFolder: call("renameFolder"),
      deleteFolder: call("deleteFolder"),
      createWorkspace: call("createWorkspace"),
      renameWorkspace: call("renameWorkspace"),
      deleteWorkspace: call("deleteWorkspace"),
      setDefaultWorkspace: call("setDefaultWorkspace"),
      renameFeed: call("renameFeed"),
      importOpml: async (text: string) => {
        calls.push(["importOpml", text]);
        if (fail !== undefined) throw fail;
        return { added: 1, skipped: [] } as never;
      },
    } as unknown as ManageActionsReader["client"],
  };
  return {
    actions: new ManageActions(reader),
    reader,
    calls,
    created: (id: string) => created(id),
  };
}

const FOLDER = { id: "folder", name: "Tech" } as Folder;
const WORKSPACE = { id: "w1", name: "Work" } as Workspace;

describe("フォルダ", () => {
  test("作ったら、作り始めたときと同じ範囲とユーザーのままなら ID を返す", async () => {
    const { actions, calls, created } = harness();
    const done = actions.saveFolder(null, "Tech");
    created("new");
    expect(await done).toBe("new");
    expect(calls).toEqual([["createFolder", "Tech"]]);
  });

  test("作っている間に範囲かユーザーが替わったら、ID を返さない", async () => {
    for (const change of [
      (reader: ReturnType<typeof harness>["reader"]) => {
        reader.workspaceIds = ["w1"];
      },
      (reader: ReturnType<typeof harness>["reader"]) => {
        reader.user = { id: "u2" };
      },
    ]) {
      const { actions, reader, created } = harness();
      const done = actions.saveFolder(null, "Tech");
      change(reader);
      created("new");
      expect(await done).toBeNull();
    }
  });

  test("名前を変えたら ID を返さない。消すときはフォルダの ID を渡す", async () => {
    const { actions, calls } = harness();
    expect(await actions.saveFolder(FOLDER, "Science")).toBeNull();
    await actions.deleteFolder(FOLDER);
    expect(calls).toEqual([
      ["renameFolder", "folder", "Science"],
      ["deleteFolder", "folder"],
    ]);
  });

  test("失敗したら投げる", async () => {
    const { actions } = harness(new Error("offline"));
    await expect(actions.saveFolder(null, "Tech")).rejects.toThrow("offline");
    await expect(actions.deleteFolder(FOLDER)).rejects.toThrow("offline");
  });
});

describe("ワークスペース", () => {
  test("作る、名前を変える、消す、デフォルトにする", async () => {
    const { actions, calls } = harness();
    await actions.saveWorkspace(null, "Work");
    await actions.saveWorkspace(WORKSPACE, "Home");
    await actions.deleteWorkspace(WORKSPACE);
    await actions.setDefaultWorkspace(WORKSPACE);
    expect(calls).toEqual([
      ["createWorkspace", "Work"],
      ["renameWorkspace", "w1", "Home"],
      ["deleteWorkspace", "w1"],
      ["setDefaultWorkspace", "w1"],
    ]);
  });

  test("失敗したら投げる", async () => {
    const { actions } = harness(new Error("offline"));
    await expect(actions.saveWorkspace(WORKSPACE, "Home")).rejects.toThrow("offline");
  });
});

describe("表示名と OPML", () => {
  test("表示名は、今出している名前と違うときだけ積む。null は表示名を外す", async () => {
    const { actions, calls } = harness();
    await actions.renameFeed("f1", "Site", "Site");
    await actions.renameFeed("f1", "Site", "My site");
    await actions.renameFeed("f1", "My site", null);
    expect(calls).toEqual([
      ["renameFeed", "f1", "My site"],
      ["renameFeed", "f1", null],
    ]);
  });

  test("OPML は選んだファイルの中身を渡し、結果を返す。失敗したら投げる", async () => {
    const { actions, calls } = harness();
    expect(await actions.importOpml(new Blob(["<opml/>"]))).toEqual({ added: 1, skipped: [] });
    expect(calls).toEqual([["importOpml", "<opml/>"]]);

    const failing = harness(new Error("offline"));
    await expect(failing.actions.importOpml(new Blob(["<opml/>"]))).rejects.toThrow("offline");
  });
});
