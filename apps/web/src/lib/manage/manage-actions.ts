import type { Folder, OpmlImportResult, Workspace } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";

/** 購読の管理のフォルダ・ワークスペース・表示名・OPML が呼ぶ窓口（reader.client）と手元の状態 */
export interface ManageActionsReader {
  readonly client: Pick<
    ReaderClient,
    | "createFolder"
    | "renameFolder"
    | "deleteFolder"
    | "createWorkspace"
    | "renameWorkspace"
    | "deleteWorkspace"
    | "setDefaultWorkspace"
    | "renameFeed"
    | "importOpml"
  >;
  readonly user: { id: string } | null;
  /** タブで選んでいるワークスペース（All なら undefined） */
  readonly workspaceIds: readonly string[] | undefined;
}

/**
 * 購読の管理の、フォルダ（components/manage/Folders.svelte）、ワークスペース（Workspaces.svelte）、購読の表示名
 * （FeedName.svelte）、OPML の取り込み（ImportOpml.svelte）の操作。部品は入力と窓と失敗の文を持ち、ここの操作は
 * 失敗を投げる。
 *
 * フォルダ・ワークスペース・表示名は手元に積んで同期で送る。ワークスペースの作成・名前の変更・削除・デフォルトと、
 * OPML の取り込みは sendo に届かないとできない（core の窓口がそう決める）。
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ManageActions {
  readonly #reader: ManageActionsReader;

  constructor(reader: ManageActionsReader) {
    this.#reader = reader;
  }

  /**
   * フォルダを作る（folder が null）か、名前を変える。作ったフォルダを開いて見せてよいときだけ、その ID を返す。
   * 作っている間にワークスペースの選択かユーザーが替わったら、見せる先が違うので返さない
   */
  async saveFolder(folder: Folder | null, name: string): Promise<string | null> {
    const reader = this.#reader;
    if (folder !== null) {
      await reader.client.renameFolder(folder.id, name);
      return null;
    }
    const scope = reader.workspaceIds;
    const userId = reader.user?.id;
    const id = await reader.client.createFolder(name);
    return scope === reader.workspaceIds && userId === reader.user?.id ? id : null;
  }

  /** フォルダを消す。中の購読はフォルダなしに移り、購読は続く */
  deleteFolder(folder: Folder): Promise<void> {
    return this.#reader.client.deleteFolder(folder.id);
  }

  /** ワークスペースを作る（editing が null）か、名前を変える */
  async saveWorkspace(editing: Workspace | null, name: string): Promise<void> {
    const client = this.#reader.client;
    if (editing === null) await client.createWorkspace(name);
    else await client.renameWorkspace(editing.id, name);
  }

  deleteWorkspace(workspace: Workspace): Promise<void> {
    return this.#reader.client.deleteWorkspace(workspace.id);
  }

  setDefaultWorkspace(workspace: Workspace): Promise<void> {
    return this.#reader.client.setDefaultWorkspace(workspace.id);
  }

  /**
   * 購読の表示名を変える（null は表示名を外して、フィードの名前に戻す）。今出している名前（current）と同じなら
   * 積まない
   */
  async renameFeed(feedId: string, current: string, displayName: string | null): Promise<void> {
    if (displayName !== current) await this.#reader.client.renameFeed(feedId, displayName);
  }

  /** 選んだ OPML のファイルを sendo に取り込んでもらう */
  async importOpml(file: Blob): Promise<OpmlImportResult> {
    return this.#reader.client.importOpml(await file.text());
  }
}
