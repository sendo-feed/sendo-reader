import {
  ApiError,
  apiVersionRefusal,
  type Feed,
  type Folder,
  feedName,
  type SyncStatus,
  type Tag,
  type TagCount,
  type UnreadCounts,
  type User,
  type Workspace,
} from "@sendo-reader/core";
import { ProtocolMismatchError, type ReaderClient } from "@sendo-reader/core/web";
import { untrack } from "svelte";
import { apiVersionNotice } from "./app/api-version-notice.svelte";
import {
  chooseWorkspaceSelection,
  loadWorkspaceSelection,
  settleWorkspaceSelection,
} from "./app/workspace-selection";
import { IssuesMark } from "./dashboard/issues-mark.svelte";
import { takeLoginError } from "./settings/login";

/** 手元にユーザーがない起動で /me が版で断られ、どれが古いかも見分けられなかったときの文 */
const UNREACHABLE = "sendo とやり取りできませんでした。";

/**
 * sendo に届かないとできない操作のうち、通ったら版の知らせを消すもの（docs/decisions/ui.md の 5）。
 * 候補をまとめて送る applyTagCandidates は、1 件ごとの結果で返すので外す
 */
const ONLINE_METHODS = new Set([
  "discoverFeeds",
  "previewSubscription",
  "subscribe",
  "importOpml",
  "listTagCandidates",
  "createNamedTag",
  "returnTagToCandidates",
  "requestTranslation",
  "unsubscribeDiscord",
  "disconnectDiscord",
  // Dashboard と、その入口の印（docs/decisions/dashboard-issues.md の 6・7）
  "summarizeReading",
  "checkUserHealth",
]);

const emptyUnread = (): UnreadCounts => ({ total: 0, feeds: new Map(), folders: new Map() });

/**
 * 画面の状態（フォルダ、フィード、未読の数、同期の様子）。手元の DB を読み、手元の表が変わったら読み直す
 * （ネットワークは待たない）。
 * 記事の一覧は画面ごとに読むので、ここでは「記事が変わった」ことだけを数える。
 */
export class ReaderState {
  /** null はまだ分からない（起動したばかり） */
  signedIn = $state<boolean | null>(null);
  /** 手元に置いた、ログインしたユーザー */
  user = $state<User | null>(null);
  /** 起動したときに sendo に届かず、ログインしているかを確かめられなかった */
  offline = $state(false);
  /** sendo がログインに失敗して戻した理由（画面に出す文） */
  loginError = $state<string | null>(null);
  status = $state<SyncStatus | null>(null);
  #folders = $state.raw<Folder[]>([]);
  allFeeds = $state.raw<Feed[]>([]);
  /** 手元のタグ（作った順。docs/decisions/tags.md の 6）。人ごとのもので、範囲では絞らない */
  tags = $state.raw<Tag[]>([]);
  /** 手元のタグを読み終えたか（読み終える前は、タグの一覧のタグがないとは決めない） */
  tagsReady = $state(false);
  #tagRead = 0;
  /** タグごとの、今の範囲で付いて見える記事の数と未読の数（サイドバーのタグの箱） */
  tagCounts = $state.raw<Map<string, TagCount>>(new Map());
  #tagCountRead = 0;
  workspaces = $state.raw<Workspace[]>([]);
  defaultWorkspaceId = $state<string | null>(null);
  /** 同期のページを一度受けたか（受けるまでは、ワークスペースと購読先の選び方を出さない） */
  workspacesSynced = $state(false);
  workspaceIds = $state.raw<readonly string[] | undefined>([]);
  workspaceDataReady = $state(false);
  workspaceScopeComplete = $state(false);
  workspaceReadCursor = $state<string | null>(null);
  #selectedWorkspaces = $derived(
    this.workspaceIds?.filter((id) => this.workspaces.some((workspace) => workspace.id === id)),
  );
  /**
   * 選んでいるワークスペースの名前（サイドバーの切替と、狭い画面の一覧の見出しの下に出す。
   * docs/decisions/workspaces.md の 1）。照らす前も、手元の一覧にない ID の名前は出さず、選んだものが
   * 手元に 1 つもなければ 0 件選択と同じに出す。All は null
   */
  workspaceSelectionLabel = $derived.by(() => {
    const ids = this.workspaceIds;
    if (ids === undefined) return null;
    const names = this.workspaces
      .filter((workspace) => ids.includes(workspace.id))
      .map((workspace) => workspace.name);
    return names.length === 0 ? "No workspace selected" : names.join(", ");
  });
  visibleWorkspaceIds = $derived(
    this.workspaceIds === undefined
      ? undefined
      : this.workspaceDataReady
        ? this.#selectedWorkspaces
        : [],
  );
  scopeFeeds = $derived.by(() => {
    const ids = this.#selectedWorkspaces;
    if (ids === undefined) return this.allFeeds;
    const selected = new Set(ids);
    return this.allFeeds.filter(
      (feed) =>
        feed.subscriptionId !== undefined &&
        feed.workspaceId != null &&
        selected.has(feed.workspaceId),
    );
  });
  feeds = $derived(
    this.workspaceDataReady || this.workspaceIds === undefined ? this.scopeFeeds : [],
  );
  folders = $derived.by(() => {
    if (this.workspaceIds === undefined) return this.#folders;
    const visible = new Set(this.feeds.map((feed) => feed.folderId));
    return this.#folders.filter((folder) => visible.has(folder.id));
  });
  #createdFolderIds = $state.raw<readonly string[]>([]);
  folderDestinations = $derived.by(() => {
    const visible = new Set(this.folders.map((folder) => folder.id));
    return this.#folders.filter(
      (folder) => visible.has(folder.id) || this.#createdFolderIds.includes(folder.id),
    );
  });
  unread = $state<UnreadCounts>(emptyUnread());
  /** 今日（この端末の日付で）既読にした記事の数。進み具合の内訳に出す */
  readToday = $state(0);
  /** 記事が変わるたびに増える。一覧や記事の画面は、これを見て読み直す */
  articlesVersion = $state(0);
  /** 手元のタグか記事のタグが変わるたびに増える（記事の画面のタグを読み直す） */
  tagsVersion = $state(0);
  /**
   * 版の違うタブが開いていて、代表のワーカーとやり取りできない（docs/decisions/local-first.md
   * の 5）。どの呼び出しの失敗でも覚え、番号の合う代表に替わって同期の様子が届いたら消す
   */
  versionMismatch = $state<ProtocolMismatchError | null>(null);

  readonly client: ReaderClient;
  /**
   * reader の外へページごと移る（Google のログイン、Discord の連携）。DB のワーカーを止めてから移る
   * （lib/app/back-forward-cache.ts）。移ったあとは client が答えない
   */
  readonly leave: (url: string) => Promise<void>;
  /**
   * leave で移ったのに、しばらくしてもページが残っている。DB のワーカーを止めているので、
   * 読み込み直せることを知らせる（components/LeaveStalled.svelte）
   */
  leaveStalled = $state(false);
  /**
   * サイドバーの Dashboard の入口の印（docs/decisions/dashboard-issues.md の 7）。読む時機はサイドバーが知らせ、
   * Dashboard を開いている間は Dashboard がタブの数を渡す
   */
  readonly issuesMark: IssuesMark;
  /** 起動の途中で、版の違うタブのために止まった。番号の合う代表に替わったら、起動し直す */
  #startBlocked = false;
  /**
   * 手元にユーザーがない起動で、/me が版で断られた。ログインしているかが分からないので、同期の時機に
   * 聞き直す（recheckSignIn。docs/decisions/local-first.md の 7）
   */
  #signInRefused = false;
  /** 聞き直している途中（時機が重なっても 1 つだけ聞く） */
  #rechecking = false;
  #workspaceRead = 0;
  #unreadRead = 0;
  /**
   * workspaceIds を、最後の選択の写しから引き継いだまま、まだ手元のワークスペースの一覧と照らして
   * いない（docs/decisions/workspaces.md の 2）
   */
  #inheritedSelection = $state(false);

  /**
   * 引き継いだ選択を、まだ手元のワークスペースの一覧と照らしていない（範囲がまだ決まっていない。
   * docs/decisions/workspaces.md の 2）。Dashboard は、照らすまで sendo に聞かない（dashboard.md の 3）
   */
  get workspaceSelectionInherited(): boolean {
    return this.#inheritedSelection;
  }

  constructor(client: ReaderClient, leave: (url: string) => Promise<void>) {
    this.leave = leave;
    this.client = watchVersionMismatch(client, (error) => {
      this.versionMismatch = error;
    });
    this.issuesMark = new IssuesMark((userId, query) => this.client.checkUserHealth(userId, query));
    client.onChange((tables) => {
      if (tables.has("workspaces") || tables.has("feeds") || tables.has("folders")) {
        void this.#loadWorkspaceData();
      }
      if (tables.has("tags")) {
        this.tagsVersion += 1;
        // 読み直し終えるまでは、手元にタグがないとは決めない（同期の最後のページでタグが届いたとき、
        // 古い一覧でタグの一覧を閉じない）
        this.tagsReady = false;
        void this.#loadTags();
      }
      if (
        tables.has("articles") ||
        tables.has("feeds") ||
        tables.has("workspaces") ||
        tables.has("folders") ||
        tables.has("tags")
      ) {
        // タグが変わると、タグの数とタグで絞った一覧も変わる
        void this.#loadUnread();
        this.articlesVersion += 1;
      }
    });
    client.onStatus((status) => {
      // 同期の様子は、番号の合う代表（か自分）からしか届かない
      this.versionMismatch = null;
      const previous = this.status;
      const syncFinished = previous?.syncing === true && !status.syncing;
      this.status = status;
      // 代表のタブが版で断られたら見分けて知らせ、同期が通ったら消す（docs/decisions/local-first.md の 7）。
      // 止めている間の同期の時機に断られ直したら、見分け直す。代表が替わったばかりの様子（まだ同期していない）
      // では消さない
      if (status.apiVersion !== null) {
        if (previous?.apiVersion !== status.apiVersion || syncFinished)
          void apiVersionNotice.refused(status.apiVersion);
      } else if (status.lastSyncedAt !== null && status.lastSyncedAt !== previous?.lastSyncedAt)
        apiVersionNotice.passed();
      const accountChanged = this.#setUser(status.user);
      if (this.#startBlocked) {
        // ログインしているかは、起動の続きで確かめる（Google のログインから戻ってきたときは、
        // sendo のセッションを見る）
        this.#startBlocked = false;
        void this.#start();
        return;
      }
      if (accountChanged || this.signedIn !== status.signedIn) {
        this.signedIn = status.signedIn;
        if (status.signedIn) void this.#loadAll();
      } else if (syncFinished && status.error === null && !this.workspaceScopeComplete) {
        // 同期がそろったことは、範囲によらず読み直して知る（All でも、手元にないタグの一覧を閉じる）
        void this.#loadWorkspaceData();
      } else if (syncFinished && this.workspaceIds !== undefined) {
        void this.#loadUnread();
      }
      // タグを読めなかった（版の違う代表だった、など）ままなら、同期のあとに読み直す
      if (syncFinished && status.signedIn && !this.tagsReady) void this.#loadTags();
    });
  }

  /**
   * 起動したときに呼ぶ。手元にユーザーがいれば、ネットワークを待たずに画面を出す。いなければ
   * sendo のセッションを見る（Google のログインから戻ってきたとき）
   */
  async init(): Promise<void> {
    this.loginError = takeLoginError();
    await this.#start();
  }

  /**
   * ログインしていると初めて分かったときに、1 回だけ呼ぶ。起動が版の違うタブのために止まったら、
   * init は先に返るので、止まりが解けて分かったときに呼ぶ
   */
  onceSignedIn(run: () => void): void {
    let done = false;
    const destroy = $effect.root(() => {
      $effect(() => {
        if (done || this.signedIn !== true) return;
        done = true;
        untrack(run);
        // 効果の中では壊せないので、終わってから壊す（destroy は、まだ代入前のこともある）
        queueMicrotask(() => destroy());
      });
    });
  }

  async #start(): Promise<void> {
    try {
      await this.#signIn();
    } catch (error) {
      // 版の違うタブのために止まったら、知らせを出し（versionMismatch）、番号の合う代表に
      // 替わるのを待つ
      if (error instanceof ProtocolMismatchError) {
        this.#startBlocked = true;
        return;
      }
      throw error;
    }
  }

  async #signIn(): Promise<void> {
    let signedIn: boolean;
    try {
      signedIn = await this.client.restoreSession();
      // 版で断られていた /me が通った（ログインしていなくても）。知らせを消す
      if (this.#signInRefused) {
        this.#signInRefused = false;
        this.offline = false;
        apiVersionNotice.passed();
        if (this.loginError === UNREACHABLE) this.loginError = null;
      }
    } catch (error) {
      if (error instanceof ProtocolMismatchError) throw error;
      const refusal = apiVersionRefusal(error);
      if (refusal !== null) {
        // ログインの画面の上に、版の知らせを出す。見分けられなければ、やり取りできなかったことを出す
        this.#signInRefused = true;
        void apiVersionNotice.refused(refusal).then((known) => {
          if (!known) this.loginError ??= UNREACHABLE;
        });
      }
      // 手元にユーザーがいれば restoreSession は待たずに答えるので、ここに来るのは、手元に
      // いなくて sendo に聞けなかったとき
      this.offline = error instanceof ApiError && error.kind === "network";
      signedIn = await this.client.isSignedIn();
    }
    // 画面は、どのユーザーかが分かってから出す（設定の画面は、手元のユーザーと照らして sendo に聞く）
    this.#setUser(signedIn ? await this.client.currentUser() : null);
    this.signedIn = signedIn;
    if (signedIn) await this.#loadAll();
  }

  /**
   * 同期の時機（前に出たとき、オンラインに戻ったとき、一定の間隔）に呼ぶ。手元にユーザーがない起動で /me が
   * 版で断られていたら、聞き直す（通るまで。届かなかったときも、次の時機にまた聞く）
   */
  recheckSignIn(): void {
    if (!this.#signInRefused || this.signedIn !== false || this.#rechecking) return;
    this.#rechecking = true;
    void this.#start().finally(() => {
      this.#rechecking = false;
    });
  }

  /** ログアウトする。この端末のデータをすぐ消し、sendo へは裏で送る（ネットワークを待たない） */
  async signOut(): Promise<void> {
    await this.client.signOut();
    this.signedIn = false;
    this.#setUser(null);
    this.loginError = null;
  }

  /** タグの名前（手元にないタグなら null） */
  tagName(tagId: string): string | null {
    return this.tags.find((tag) => tag.id === tagId)?.name ?? null;
  }

  feedTitle(feedId: string): string {
    const feed = this.feeds.find((f) => f.id === feedId);
    return feed === undefined ? "（購読していないフィード）" : feedName(feed);
  }

  /** フィードのアイコンの URL（sendo が中継する画像。なければ null） */
  feedIcon(feedId: string): string | null {
    return this.feeds.find((f) => f.id === feedId)?.iconUrl ?? null;
  }

  #setUser(user: User | null): boolean {
    const changed = user?.id !== this.user?.id;
    if (changed) {
      ++this.#workspaceRead;
      ++this.#unreadRead;
      const stored =
        user === null ? { ids: [], inherited: false } : loadWorkspaceSelection(user.id);
      this.workspaceIds = stored.ids;
      this.#inheritedSelection = stored.inherited;
      this.workspaceDataReady = false;
      this.workspaceScopeComplete = false;
      this.workspaceReadCursor = null;
      this.workspacesSynced = false;
      this.workspaces = [];
      this.defaultWorkspaceId = null;
      this.#folders = [];
      this.#createdFolderIds = [];
      this.allFeeds = [];
      ++this.#tagRead;
      ++this.#tagCountRead;
      this.tags = [];
      this.tagsReady = false;
      this.tagCounts = new Map();
      this.unread = emptyUnread();
      this.readToday = 0;
    }
    this.user = user;
    return changed;
  }

  selectWorkspaces(ids: readonly string[] | undefined): void {
    if (this.user === null) return;
    this.#inheritedSelection = false;
    this.#changeWorkspaces(ids === undefined ? undefined : [...new Set(ids)].sort());
    chooseWorkspaceSelection(this.user.id, this.workspaceIds);
  }

  #changeWorkspaces(ids: readonly string[] | undefined): void {
    this.workspaceReadCursor = null;
    this.#createdFolderIds = [];
    this.workspaceIds = ids;
    this.unread = emptyUnread();
    this.readToday = 0;
    // 前の範囲で数えたタグの数は出さない（範囲の外のタグの箱と名前を出さない）
    ++this.#tagCountRead;
    this.tagCounts = new Map();
    void this.#loadUnread();
  }

  /**
   * 引き継いだ選択を、差分の全ページが揃った手元のワークスペースの一覧と照らし、このタブの選択として
   * 置く。手元に 1 つもなければ All にする。一部だけあれば、ID を保ったまま、あるものだけを出す。
   * 範囲の外の詳細を外すかは、照らし終えてから決める（照らすのは、範囲が揃ったと知らせる前）
   */
  #settleInheritedSelection(user: User, workspaces: readonly Workspace[]): void {
    this.#inheritedSelection = false;
    const ids = this.workspaceIds;
    if (ids !== undefined && !ids.some((id) => workspaces.some((w) => w.id === id))) {
      this.#changeWorkspaces(undefined);
    }
    settleWorkspaceSelection(user.id, this.workspaceIds);
  }

  offerNewFolder(id: string): void {
    if (this.workspaceIds !== undefined) this.#createdFolderIds = [...this.#createdFolderIds, id];
  }

  async #loadAll(): Promise<void> {
    await Promise.all([this.#loadWorkspaceData(), this.#loadUnread(), this.#loadTags()]);
  }

  /** タグごとの数を、未読の数と同じ範囲で読む（アプリのバッジは未読の数だけを読み、これは数えない） */
  async #loadTagCounts(ids: readonly string[] | undefined): Promise<void> {
    const read = ++this.#tagCountRead;
    const counts = await this.client.countTags(ids).catch(() => null);
    if (read !== this.#tagCountRead || counts === null) return;
    this.tagCounts = counts;
  }

  async #loadTags(): Promise<void> {
    if (this.user === null) return;
    const read = ++this.#tagRead;
    const tags = await this.client.listTags().catch(() => null);
    if (read !== this.#tagRead || tags === null) return;
    this.tags = tags;
    this.tagsReady = true;
  }

  async #loadWorkspaceData(): Promise<void> {
    const user = this.user;
    if (user === null) return;
    const read = ++this.#workspaceRead;
    this.workspaceDataReady = false;
    if (this.workspaceIds !== undefined) {
      this.unread = emptyUnread();
      this.readToday = 0;
      ++this.#tagCountRead;
      this.tagCounts = new Map();
    }
    const { workspaces, synced, defaultWorkspaceId, feeds, folders, complete } =
      await this.client.workspaceData();
    if (read !== this.#workspaceRead) return;
    // 範囲が揃ったと知らせる前に照らす（照らす前の範囲で、範囲の外の詳細を外さない）
    if (this.#inheritedSelection && complete) this.#settleInheritedSelection(user, workspaces);
    this.workspaces = workspaces;
    this.defaultWorkspaceId = defaultWorkspaceId;
    this.workspacesSynced = synced;
    this.allFeeds = feeds;
    this.#folders = folders;
    this.workspaceScopeComplete = complete;
    this.workspaceDataReady = true;
    if (this.workspaceIds !== undefined) await this.#loadUnread();
  }

  async #loadUnread(): Promise<void> {
    if (this.user === null) return;
    const read = ++this.#unreadRead;
    if (this.workspaceIds !== undefined && !this.workspaceDataReady) return;
    const ids = this.visibleWorkspaceIds;
    void this.#loadTagCounts(ids);
    const since = new Date().setHours(0, 0, 0, 0);
    if (ids !== undefined) {
      const { unread, readToday, cursor } = await this.client.workspaceReadCounts(ids, since);
      if (read !== this.#unreadRead) return;
      this.unread = unread;
      this.readToday = readToday;
      this.workspaceReadCursor = cursor;
    } else {
      const [unread, readToday] = await Promise.all([
        this.client.countUnread(),
        this.client.countReadSince(since),
      ]);
      if (read !== this.#unreadRead) return;
      this.unread = unread;
      this.readToday = readToday;
    }
  }
}

/**
 * 窓口の呼び出しの失敗のうち、版の違うタブのためのもの（ProtocolMismatchError）を知らせる。sendo に版で
 * 断られたもの（docs/decisions/local-first.md の 7）は、どれが古いかを見分けて知らせる。
 * 呼び出しの結果は変えない（呼んだ側は、今までどおり失敗を受ける。呼んだ側が失敗を受けなければ、
 * 今までどおり処理されなかった失敗として報告される）
 */
function watchVersionMismatch(
  client: ReaderClient,
  onMismatch: (error: ProtocolMismatchError) => void,
): ReaderClient {
  const watched: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(client)) {
    if (typeof value !== "function") {
      watched[name] = value;
      continue;
    }
    const call = value as (...args: unknown[]) => unknown;
    watched[name] = (...args: unknown[]) => {
      const result = call(...args);
      if (!(result instanceof Promise)) return result;
      if (ONLINE_METHODS.has(name))
        void result.then(
          () => apiVersionNotice.passed(),
          () => {},
        );
      return result.catch((error: unknown) => {
        if (error instanceof ProtocolMismatchError) onMismatch(error);
        const refusal = apiVersionRefusal(error);
        if (refusal !== null) void apiVersionNotice.refused(refusal);
        throw error;
      });
    };
  }
  return watched as ReaderClient;
}
