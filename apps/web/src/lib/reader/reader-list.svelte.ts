import type { ArticleQuery } from "@sendo-reader/core";
import { tick, untrack } from "svelte";
import { layout } from "../layout.svelte";
import { ArticleListState } from "../list/list.svelte";
import { openListScope } from "../list/open-list";
import { createPositionWriter } from "../list/position-writer";
import { prefs } from "../prefs.svelte";
import {
  type ArticlePosition,
  type ListAnchor,
  type Position,
  router,
  viewHref,
} from "../router.svelte";
import type { ReaderState } from "../state.svelte";
import { listProgress, readerListing } from "./reader-listing";

/** 一覧の部品（ArticleList）のうち、位置を覚えて戻すのに使うもの */
export interface ListPlace {
  anchor(): ListAnchor | null;
  restore(anchor: ListAnchor): Promise<void>;
  peekAt(top: number): void;
}

/** 記事の画面（ArticleView）のうち、位置を覚えるのに使うもの */
export interface ArticlePlace {
  scrollTop(): number;
  xPostSizes(): NonNullable<ArticlePosition["xPosts"]>;
  pdfPosition(): ArticlePosition["pdf"] | null;
  showingOriginal(): boolean;
}

/** 画面（Reader.svelte）から受け取る、一覧と記事の部品 */
export interface ReaderListView {
  listView(): ListPlace | undefined;
  articleView(): ArticlePlace | undefined;
}

/**
 * 開いている一覧の範囲と位置（Reader.svelte）。
 *
 * - 範囲：開いている画面から一覧の中身（reader-listing.ts）を決め、条件が変わったときだけ読み直す（記事を開いたり
 *   閉じたりしただけでは読み直さない）。手元の記事が変わったら、出している記事の状態を読み直す。先読みの順のために、
 *   開いている一覧を core に知らせる（docs/decisions/local-first.md の「記事の本文」）。一覧を開いた（範囲が
 *   変わった、同じ一覧を読み直した）ときと、タブ・窓が前に出たときに知らせ、裏にあるタブは知らせない。一覧を
 *   開くたびに回の番号を替え、core はタブごとに開いた時刻を覚える
 * - 位置を覚える：見ている位置を、いまの履歴の項目に書いておく（docs/decisions/ui.md の 1）。動かし終えたときと、
 *   別の項目に移る直前と、画面が裏に回ったときに書く。狭い画面で記事を開いている間は、一覧の位置は書かない。
 *   動かし終えるのを待っている間に読み込み直されたら、そのときに書く（lib/list/position-writer.ts）
 * - 位置を戻す：読み込み直したときや、戻る・進むで来たときは、読んだあとに前に見ていた一覧の位置に戻す。狭い画面
 *   では一覧も記事も同じページを動かすので（docs/decisions/ui.md の 6）、記事を開く前の一覧の位置を覚えておき、
 *   記事から戻ったらその位置に戻す（記事は先頭から出す）。別の画面に移ったら、ページの先頭から出す
 * - 狭い画面で記事を横にスワイプして戻る間は、記事の後ろに一覧を見せる（peeking）。戻るボタンや Esc で戻った
 *   ときは、一覧を左から入れる（returning）
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ReaderList {
  readonly list: ArticleListState;
  /**
   * Dashboard から開いた記事の画面の一覧（docs/decisions/dashboard.md の 6）。一覧を持たないので、何も出さない一覧に
   * しておく（前後の記事への移動はない）
   */
  readonly noList: ArticleListState;
  /** 開いている一覧の表示の設定（未読だけ）の鍵。一覧ごとに覚える。並び順は選ばせない（新しい順） */
  readonly viewKey = $derived(viewHref(router.view));
  readonly options = $derived(
    router.view.kind === "recentlyRead" ? { unreadOnly: false } : prefs.viewOptions(this.viewKey),
  );
  /** 開いている一覧（購読の管理と設定の画面では null） */
  readonly listing = $derived.by(() =>
    readerListing(router.view, router.searchQuery, this.options.unreadOnly, this.#reader),
  );
  readonly progress = $derived.by(() => listProgress(this.listing, this.list.done));
  /**
   * 一覧の条件（query は URL が変わるたびに作り直されるので、中身を文字列にして比べる）。探す言葉が空の検索では、
   * 何も読まない（"null" を鍵にして、何も出さない一覧にする）
   */
  readonly positionKey = $derived.by(() => {
    const listing = this.listing;
    if (listing === null) return null;
    const blank = listing.kind === "search" && router.searchQuery.trim() === "";
    return JSON.stringify(blank ? null : listing.query);
  });
  /** 読み直す条件（ユーザーと選んでいるワークスペースも含む） */
  readonly queryKey = $derived.by(() =>
    this.positionKey === null
      ? null
      : JSON.stringify([
          this.#reader.user?.id,
          this.#reader.workspaceIds ?? null,
          this.positionKey,
        ]),
  );
  /**
   * 狭い画面で、記事を横にスワイプして戻る間、記事の後ろに一覧を見せる。一覧は画面に固定し、
   * 記事を開く前の位置まで動かしておく（戻ったら、ページをその位置に戻すので、そのまま替わる）
   */
  peeking = $state(false);
  /** 記事から一覧に戻ったところ（狭い画面で、一覧を左から入れる） */
  returning = $state(false);

  readonly #reader: ReaderState;
  readonly #view: ReaderListView;
  /** 記事を開く前の一覧の位置（狭い画面） */
  #listScrollY: number | null = null;
  #wasReading = router.articleId !== null;
  #previousListUser: string | undefined;
  #seenVersion: number;
  readonly #tab = crypto.randomUUID();
  #openSeq = 0;
  readonly #openListKey = $derived.by(() => {
    const scope = openListScope(router.view, router.searchQuery);
    return JSON.stringify(
      scope === null ? null : { ...scope, workspaceIds: this.#reader.visibleWorkspaceIds },
    );
  });
  readonly #writer = createPositionWriter(() => this.remember());

  constructor(reader: ReaderState, view: ReaderListView) {
    this.#reader = reader;
    this.#view = view;
    this.list = new ArticleListState(reader.client);
    this.noList = new ArticleListState(reader.client);
    void this.noList.show(null);
    this.#seenVersion = reader.articlesVersion;
  }

  /** 位置を覚えて戻す effect と、一覧を読む effect を作る。部品の初期化の中で呼ぶ */
  connect(): void {
    // 画面が替わる前（一覧がまだ出ている間）に、一覧の位置を覚える
    $effect.pre(() => {
      const reading = router.articleId !== null;
      untrack(() => {
        if (reading && !this.#wasReading && layout.pageScroll) this.#listScrollY = window.scrollY;
      });
    });

    // 別の画面（一覧の種類、購読の管理、設定）に移ったら、ページの先頭から出す。前の画面の位置を
    // 引き継がない（記事を開く・閉じるは、同じ画面のうちなので、ここでは扱わない）
    $effect(() => {
      void viewHref(router.view);
      untrack(() => {
        if (layout.pageScroll) window.scrollTo({ top: 0 });
      });
    });

    // 記事から一覧に戻ったら、覚えていた位置に戻す。記事を開いたまま読み込み直したなど、覚えて
    // いなければ、戻った先の履歴の項目に残っていた位置に戻す
    $effect(() => {
      const reading = router.articleId !== null;
      untrack(() => this.#returned(reading));
    });

    $effect(() => {
      const key = this.#openListKey;
      void this.list.reloaded;
      this.#openSeq += 1;
      const opened = { tab: this.#tab, seq: this.#openSeq };
      const report = () => {
        if (document.visibilityState !== "visible") return;
        void this.#reader.client.setOpenList(JSON.parse(key), opened).catch(() => undefined);
      };
      report();
      document.addEventListener("visibilitychange", report);
      window.addEventListener("focus", report);
      return () => {
        document.removeEventListener("visibilitychange", report);
        window.removeEventListener("focus", report);
      };
    });

    // 別の一覧に替えたら、前の一覧の位置は使わない
    $effect.pre(() => {
      void this.queryKey;
      this.#listScrollY = null;
    });

    // 読み込み直したときや、戻る・進むで来たときは、読んだあとに、前に見ていた一覧の位置に戻す。
    // 狭い画面で記事を開いているときは、一覧が出ていないので、記事から戻るときに戻す
    $effect.pre(() => {
      const key = this.queryKey;
      untrack(() => this.#show(key));
    });

    $effect(() => {
      router.beforeLeave = () => this.#current();
      const remember = () => this.remember();
      const onScroll = () => this.#writer.moved();
      const onHidden = () => {
        if (document.visibilityState === "hidden") remember();
      };
      // 一覧と記事の欄（広い画面）の動きも拾う（scroll は親に伝わらないので、捕まえる側で聞く）
      document.addEventListener("scroll", onScroll, { capture: true, passive: true });
      document.addEventListener("visibilitychange", onHidden);
      window.addEventListener("pagehide", remember);
      return () => {
        router.beforeLeave = null;
        this.#writer.cancel();
        document.removeEventListener("scroll", onScroll, { capture: true });
        document.removeEventListener("visibilitychange", onHidden);
        window.removeEventListener("pagehide", remember);
      };
    });

    // 手元の記事が変わったら、出している記事の状態を読み直す
    $effect(() => {
      const version = this.#reader.articlesVersion;
      untrack(() => {
        if (version === this.#seenVersion) return;
        this.#seenVersion = version;
        if (this.listing !== null) void this.list.refresh();
      });
    });

    // 開いた記事を、キーボードで選んでいる記事にもする（閉じたあと、その続きから移れる）
    $effect(() => {
      const id = router.articleId;
      if (id !== null) this.list.cursorId = id;
    });
  }

  /** 見ている位置を、いまの履歴の項目に書く */
  remember(): void {
    const position = this.#current();
    if (position !== null) router.remember(position);
  }

  /** 狭い画面で、記事を横にスワイプして戻る間、記事の後ろに一覧を見せる（on）・やめる */
  async peek(on: boolean): Promise<void> {
    if (!layout.pageScroll || router.articleId === null) return;
    this.peeking = on;
    if (!on) return;
    await tick();
    this.#view.listView()?.peekAt(this.#listScrollY ?? 0);
  }

  #returned(reading: boolean): void {
    if (!reading && this.#wasReading && layout.pageScroll) {
      const key = this.positionKey;
      const anchor = key === null ? null : router.takeList(key);
      window.scrollTo({ top: this.#listScrollY ?? 0 });
      if (this.#listScrollY === null && anchor !== null)
        void this.#view.listView()?.restore(anchor);
    }
    // 戻るボタンや Esc で戻ったときは、一覧を左から入れる。スワイプで戻ったときは、後ろに
    // 見せていた一覧と同じ位置で、そのまま一覧に替わる（入れ直さない）
    this.returning = !reading && this.#wasReading && !this.peeking;
    this.#wasReading = reading;
    if (!reading) this.peeking = false;
  }

  #show(key: string | null): void {
    const position = this.positionKey;
    if (key === null || position === null) return;
    const userId = this.#reader.user?.id;
    const query = JSON.parse(position) as ArticleQuery | null;
    const ids = this.#reader.workspaceIds;
    void this.list
      .show(
        query === null ? null : { ...query, workspaceIds: ids },
        this.#previousListUser !== userId,
      )
      .then(() => {
        if (key !== this.queryKey || (layout.pageScroll && router.articleId !== null)) return;
        const anchor = router.takeList(position);
        if (anchor !== null) void this.#view.listView()?.restore(anchor);
      });
    this.#previousListUser = userId;
  }

  /** いま見ている位置（書くものがなければ null） */
  #current(): Position | null {
    this.#writer.cancel();
    const articleId = router.articleId;
    const positionKey = this.positionKey;
    const listView = this.#view.listView();
    const articleView = this.#view.articleView();
    const position: Position = {};
    if (
      positionKey !== null &&
      listView !== undefined &&
      !(layout.pageScroll && articleId !== null)
    ) {
      const anchor = listView.anchor();
      position.list = anchor === null ? undefined : { key: positionKey, anchor };
    }
    if (articleId !== null && articleView !== undefined) {
      const xPosts = articleView.xPostSizes();
      const pdf = articleView.pdfPosition();
      position.article = {
        id: articleId,
        top: articleView.scrollTop(),
        // X の投稿を出していない記事では、今までと同じ形で書く
        ...(xPosts.length > 0 ? { xPosts } : {}),
        ...(articleView.showingOriginal() ? { original: true as const } : {}),
        // PDF は、何ページ目かとその中の割合で戻す（docs/decisions/pdf.md の 8）
        ...(pdf != null ? { pdf } : {}),
      };
    }
    return Object.keys(position).length > 0 ? position : null;
  }
}
