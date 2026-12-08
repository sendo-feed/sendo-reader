/**
 * フォルダ、ワークスペース、購読、ベルへの書き込み。手元にすぐ反映し、操作キュー（sync/operations/ の操作）に
 * 積む。送るのは同期。ReaderCore の窓口から呼ぶ。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。書き込みが DB の
 * 列で待っている間にログインし直したら、前のアカウントの操作を積まない。手元で作ったフォルダの ID は、まとめた先
 * の ID に読み替えてから積む（./folder-ids.ts）。
 */
import { ApiError } from "../api/client";
import { BELL_WORDS_PROBLEMS, type BellWords, parseBellWords } from "../bell-words";
import {
  type BellChange,
  bellRemoval,
  bellTarget,
  feedBellChange,
  feedBellWordsChange,
  wordBellChange,
} from "../bells";
import { listBells } from "../db/bells";
import type { Executor } from "../db/database";
import { effectiveWorkspaceDefault } from "../db/workspaces";
import type { Bell, Table } from "../models";
import { feedListPath, folderListPath } from "../settings";
import { FOLDER_ID_PATTERN, type Operation, type WorkspaceOperation } from "../sync/ops";
import { type CoreContext, throwIfSessionEnded } from "./context";
import type { FolderIdRemaps } from "./folder-ids";
import { enqueueListSettingsRemoval } from "./settings";
import { writeOperation } from "./write";

/** フォルダ名の長さの上限（sendo と同じ） */
export const MAX_FOLDER_NAME_LENGTH = 200;

/** Sendo の購読更新 API に合わせた表示名の上限（UTF-16） */
export const MAX_FEED_DISPLAY_NAME_LENGTH = 200;

/** 有効なベルの数の上限（sendo の docs/decisions/notifications.md の 3） */
export const MAX_BELLS = 100;

export class FeedWrites {
  readonly #ctx: CoreContext;
  readonly #folderIds: FolderIdRemaps;

  constructor(ctx: CoreContext, folderIds: FolderIdRemaps) {
    this.#ctx = ctx;
    this.#folderIds = folderIds;
  }

  // --- フォルダ ---

  /**
   * フォルダを作り、その ID を返す。ID は小文字の UUID で、sendo にもこの ID で作る（送る前も
   * 送ったあとも同じ ID で使える）。ID は呼ぶ側で決めてもよい（送り直しても二重に作らないように）。
   * sendo に同じ名前の別のフォルダがあれば、送ったときにそれにまとめる。
   */
  async createFolder(name: string, folderId: string = crypto.randomUUID()): Promise<string> {
    if (!FOLDER_ID_PATTERN.test(folderId)) {
      throw new RangeError("フォルダの ID は小文字の UUID にする");
    }
    await writeOperation(
      this.#ctx,
      { kind: "createFolder", folderId, name: normalizeFolderName(name), at: this.#ctx.now() },
      ["folders"],
    );
    return folderId;
  }

  /** フォルダの名前を変える */
  renameFolder(folderId: string, name: string): Promise<void> {
    const id = this.#folderIds.resolve(folderId);
    return writeOperation(
      this.#ctx,
      { kind: "renameFolder", folderId: id, name: normalizeFolderName(name) },
      ["folders"],
    );
  }

  /**
   * フォルダを消す。入っていたフィードはフォルダなしに戻す（フィードは消さない）。そのフォルダの
   * 一覧の設定も消す
   */
  deleteFolder(folderId: string): Promise<void> {
    const id = this.#folderIds.resolve(folderId);
    return this.#writeWithListSettings(
      { kind: "deleteFolder", folderId: id },
      [...new Set([folderId, id])].map(folderListPath),
      ["folders", "feeds"],
    );
  }

  // --- ワークスペース ---

  /** ワークスペースを作り、その ID を返す。ID は小文字の UUID（呼ぶ側で決めてもよい） */
  async createWorkspace(name: string, id: string = crypto.randomUUID()): Promise<string> {
    if (!FOLDER_ID_PATTERN.test(id)) {
      throw new RangeError("ワークスペースの ID は小文字の UUID にする");
    }
    const normalized = normalizeWorkspaceName(name);
    await this.#writeWorkspace(() => ({
      kind: "createWorkspace",
      workspaceId: id,
      name: normalized,
      at: this.#ctx.now(),
    }));
    return id;
  }

  /** ワークスペースの名前を変える */
  renameWorkspace(id: string, name: string): Promise<void> {
    const normalized = normalizeWorkspaceName(name);
    return this.#writeWorkspace(() => ({
      kind: "renameWorkspace",
      workspaceId: id,
      name: normalized,
    }));
  }

  /** 新しく購読したときに入れるワークスペース（デフォルト）を替える。手元にないワークスペースなら断る */
  setDefaultWorkspace(id: string): Promise<void> {
    return this.#writeWorkspace(async (tx) => {
      await requireLocalWorkspace(tx, id);
      return { kind: "setDefaultWorkspace", workspaceId: id };
    });
  }

  /** ワークスペースを消す。デフォルトのものと、購読が入っているものは断る */
  deleteWorkspace(id: string): Promise<void> {
    return this.#writeWorkspace(async (tx) => {
      const defaultId = await effectiveWorkspaceDefault(tx);
      if (id === defaultId) {
        throw new ApiError(
          "invalid",
          "先に別のワークスペースをデフォルトにしてください",
          409,
          "workspace_is_default",
        );
      }
      const [member] = await tx.all("select 1 from feeds where workspace_id = ? limit 1", [id]);
      if (member !== undefined) {
        throw new ApiError(
          "invalid",
          "購読を先に移動するか解除してください",
          409,
          "workspace_not_empty",
        );
      }
      return { kind: "deleteWorkspace", workspaceId: id };
    });
  }

  /**
   * 購読を別のワークスペースに移す。null ならワークスペースから外す。購読が替わっていたか、手元にない
   * ワークスペースなら断る
   */
  moveFeedToWorkspace(
    feedId: string,
    subscriptionId: string,
    workspaceId: string | null,
  ): Promise<void> {
    return this.#writeWorkspace(async (tx) => {
      const [feed] = await tx.all("select 1 from feeds where id = ? and subscription_id = ?", [
        feedId,
        subscriptionId,
      ]);
      if (feed === undefined) {
        throw new ApiError("not_found", "購読が変わったため、現在の購読を選び直してください");
      }
      if (workspaceId !== null) await requireLocalWorkspace(tx, workspaceId);
      return {
        kind: "moveFeedToWorkspace",
        feedId,
        subscriptionId,
        workspaceId,
      };
    });
  }

  async #writeWorkspace(
    build: (tx: Executor) => WorkspaceOperation | Promise<WorkspaceOperation>,
  ): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const op = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const op = await build(tx);
      await this.#ctx.enqueue(tx, op);
      return op;
    });
    this.#ctx.emit(new Set<Table>(op.kind === "moveFeedToWorkspace" ? ["feeds"] : ["workspaces"]));
  }

  // --- 購読 ---

  /** フィードを別のフォルダに移す。null ならフォルダなし */
  moveFeed(feedId: string, folderId: string | null): Promise<void> {
    const resolved = folderId === null ? null : this.#folderIds.resolve(folderId);
    return writeOperation(this.#ctx, { kind: "moveFeed", feedId, folderId: resolved }, ["feeds"]);
  }

  /** 購読の表示名を変える。null なら配信元の名前に戻す */
  async renameFeed(feedId: string, displayName: string | null): Promise<void> {
    const name = displayName === null ? null : displayName.trim();
    if (name !== null && (name.length === 0 || name.length > MAX_FEED_DISPLAY_NAME_LENGTH)) {
      throw new RangeError("表示名は1〜200文字で入力してください。");
    }
    await writeOperation(this.#ctx, { kind: "renameFeed", feedId, displayName: name }, ["feeds"]);
  }

  /**
   * 購読に自動のタグを付けるか（true）／付けないか（false）を切り替える
   * （sendo の docs/decisions/auto-tagging.md の 9）。記事のタグは手元では変えない（sendo が変え、同期で届く）
   */
  async setFeedAutoTagging(feedId: string, autoTagging: boolean): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await this.#ctx.enqueue(tx, { kind: "setFeedAutoTagging", feedId, autoTagging });
    });
    this.#ctx.emit(new Set<Table>(["feeds"]));
  }

  /** 購読をやめる。記事はスターを付けたものだけが残る。そのフィードの一覧の設定も消す */
  unsubscribe(feedId: string): Promise<void> {
    return this.#writeWithListSettings(
      { kind: "unsubscribe", feedId },
      [feedListPath(feedId)],
      ["feeds", "articles", "bells"],
    );
  }

  /**
   * 操作と、なくなる一覧の設定の削除を、同じトランザクションで積む。
   */
  async #writeWithListSettings(op: Operation, paths: string[], tables: Table[]): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const removed = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await this.#ctx.enqueue(tx, op);
      return enqueueListSettingsRemoval(this.#ctx, tx, paths);
    });
    this.#ctx.emit(new Set<Table>(removed ? [...tables, "settings"] : tables));
  }

  // --- ベル ---

  /**
   * 購読のベルを付ける（true）／外す（false）。決まりは bells.ts の feedBellChange。すでにその状態
   * なら何もしない（代表のタブが替わって同じ頼みを送り直しても、2 回付けない）
   */
  setFeedBell(feedId: string, on: boolean): Promise<void> {
    return this.#changeBells((visible) => feedBellChange(visible, feedId, on));
  }

  /**
   * 購読のベルを、購読 AND 言葉のベルにする。言葉が空なら、購読だけのベルにする（bells.ts の
   * feedBellWordsChange）。外す操作と付ける操作を、同じトランザクションで積む
   *
   * @throws ApiError（invalid） 言葉が sendo の上限を超える（送る前に断る）
   */
  async setFeedBellWords(feedId: string, input: string): Promise<void> {
    const parsed = parseBellWords(input);
    const words = parsed === "empty" ? null : toBellWords(parsed);
    return this.#changeBells((visible) => feedBellWordsChange(visible, feedId, words));
  }

  /**
   * 言葉だけのベルを付ける（true）／外す（false）。言葉の並びや大文字と小文字が違っても、照合用の
   * 言葉が同じなら同じベル（bells.ts の wordBellChange）
   *
   * @throws ApiError（invalid） 言葉が空か、sendo の上限を超える（送る前に断る）
   */
  async setWordBell(input: string, on: boolean): Promise<void> {
    const words = toBellWords(parseBellWords(input));
    return this.#changeBells((visible) => wordBellChange(visible, words, on));
  }

  /** 手元に見えるベルを 1 つ外す。もう見えなければ何もしない */
  removeBell(bellId: string): Promise<void> {
    return this.#changeBells((visible) => bellRemoval(visible, bellId));
  }

  /** 手元に見えるベルへの変更を決めて、外す操作と付ける操作を同じトランザクションで積む */
  async #changeBells(plan: (visible: Bell[]) => BellChange): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const changed = await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      const visible = await listBells(tx);
      const { remove, add } = plan(visible);
      if (add !== undefined && visible.length - remove.length >= MAX_BELLS) {
        throw new ApiError("invalid", `ベルは ${MAX_BELLS} 個まで付けられます。`);
      }
      const at = this.#ctx.now();
      for (const bell of remove) {
        await this.#ctx.enqueue(tx, {
          kind: "setBell",
          ...bellTarget(bell),
          bellId: bell.id,
          on: false,
          at,
        });
      }
      if (add !== undefined) {
        await this.#ctx.enqueue(tx, {
          kind: "setBell",
          ...add,
          bellId: crypto.randomUUID(),
          on: true,
          at,
        });
      }
      return remove.length > 0 || add !== undefined;
    });
    if (changed) this.#ctx.emit(new Set<Table>(["bells"]));
  }
}

/** 手元にある（手元で消していない）ワークスペースか。なければ ApiError（not_found）。購読するときにも使う */
export async function requireLocalWorkspace(db: Executor, id: string): Promise<void> {
  const [row] = await db.all("select 1 from workspaces where id = ? and deleted_locally = 0", [id]);
  if (row === undefined) throw new ApiError("not_found", "ワークスペースがありません");
}

function normalizeWorkspaceName(value: string): string {
  const name = value.trim();
  if (name.length === 0 || name.length > 200) {
    throw new RangeError("ワークスペース名は1〜200文字で指定してください");
  }
  return name;
}

/**
 * フォルダ名の空白をまとめ、長すぎれば切り詰める。sendo と同じく、UTF-16 の長さで数え、
 * サロゲートペアの途中では切らない（手元と sendo で名前がずれないように）。空なら投げる。
 */
export function normalizeFolderName(value: string): string {
  const name = value.replace(/\s+/g, " ").trim();
  if (name === "") throw new RangeError("フォルダ名が空");
  let out = "";
  for (const char of name) {
    if (out.length + char.length > MAX_FOLDER_NAME_LENGTH) break;
    out += char;
  }
  return out;
}

/** 受けた言葉。sendo の上限に合わなければ、送る前に断る（文は画面にそのまま出す） */
function toBellWords(parsed: ReturnType<typeof parseBellWords>): BellWords {
  if (typeof parsed === "string") throw new ApiError("invalid", BELL_WORDS_PROBLEMS[parsed]);
  return parsed;
}
