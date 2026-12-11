import type { ReaderClient } from "@sendo-reader/core/web";
import { untrack } from "svelte";
import { leaveNotificationOpen, takeNotificationOpen } from "../notifications/notification-open";
import type { View } from "../router.svelte";

/** 記事を確かめる先（reader.client）と、範囲を決める手元の状態（ReaderState） */
export interface ArticleScopeReader {
  readonly client: Pick<ReaderClient, "getArticle">;
  readonly user: { id: string } | null;
  /** 選んでいるワークスペース（All なら undefined） */
  readonly workspaceIds: readonly string[] | undefined;
  readonly workspaceDataReady: boolean;
  readonly workspaceScopeComplete: boolean;
  readonly articlesVersion: number;
  readonly feeds: readonly { id: string }[];
  readonly folders: readonly { id: string }[];
  readonly tags: readonly { id: string }[];
  readonly tagsReady: boolean;
}

/** 開いている画面と、URL を替える先（router） */
export interface ArticleScopeRouter {
  readonly articleId: string | null;
  readonly view: View;
  /** 通知から開いた回の番号（同じ記事をもう一度開いても替わる） */
  readonly notified: number;
  replace(href: string): void;
}

/**
 * 開いた記事と一覧が、選んでいるワークスペースの範囲に入っているか（Reader.svelte）。
 *
 * - 範囲を選んでいるときは、記事が範囲の内と確かめるまで、記事の画面を「確かめている」にする（detailChecking）。
 *   範囲の外の記事は、記事の URL を開いたときと同じく出さずに All に戻す。通知から開こうとした記事なら、
 *   開かなかったことを知らせる（記事の名前は出さない。docs/decisions/push-receive.md の 5）
 * - 手元にない記事（どのワークスペースにも）は、記事の画面のまま同期を待ち、範囲の外かは届いてから決める
 * - 範囲の外のフィード・フォルダの一覧と、手元の同期がそろってもないタグの一覧は、All に戻す
 *   （docs/decisions/tags.md の 6）
 * - 通知から開こうとした記事の画面を離れたら、その記事の待ちを終える
 *
 * 窓口（reader.client）は、部品が直に持たないように reader ごと受け取る（scripts/check-client-calls.mjs）
 */
export class ArticleScope {
  #lastArticleRoute = $state<string | null>(null);
  #verifiedKey = $state<string | null>(null);
  #verifiedFeed = $state<string | null>(null);
  /** 手元にない記事（どのワークスペースにも） */
  #missingKey = $state<string | null>(null);
  readonly #reader: ArticleScopeReader;
  readonly #router: ArticleScopeRouter;
  readonly #notice: (message: string) => void;
  readonly #articleRoute = $derived.by(() =>
    JSON.stringify([this.#router.articleId, this.#reader.user?.id]),
  );
  readonly #articleKey = $derived.by(() =>
    JSON.stringify([this.#articleRoute, this.#reader.workspaceIds ?? null]),
  );
  /** 記事の画面に出す記事（範囲を確かめ終えるまでは、前に出していた記事の画面のまま） */
  readonly articleId = $derived.by(() =>
    this.#reader.workspaceIds === undefined || this.#lastArticleRoute === this.#articleRoute
      ? this.#router.articleId
      : null,
  );
  /** 記事が範囲の内かを確かめている */
  readonly checking = $derived.by(() => {
    const reader = this.#reader;
    const key = this.#articleKey;
    return (
      reader.workspaceIds !== undefined &&
      (!reader.workspaceDataReady ||
        (this.#missingKey !== key &&
          (this.#verifiedKey !== key ||
            !reader.feeds.some((feed) => feed.id === this.#verifiedFeed))))
    );
  });

  /** notice：画面の下に出す知らせ（Toast の show） */
  constructor(
    reader: ArticleScopeReader,
    router: ArticleScopeRouter,
    notice: (message: string) => void,
  ) {
    this.#reader = reader;
    this.#router = router;
    this.#notice = notice;
  }

  /** 記事を確かめる effect と、記事の画面を離れたら待ちを終える effect を作る。部品の初期化の中で呼ぶ */
  connect(): void {
    $effect(() => this.#check());
    $effect(() => {
      const id = this.#router.articleId;
      return () => {
        if (id !== null) leaveNotificationOpen(id);
      };
    });
  }

  /** 範囲の外のタグの一覧を All に戻す effect を作る。部品の初期化の中で呼ぶ */
  connectTags(): void {
    $effect(() => {
      const view = this.#router.view;
      const reader = this.#reader;
      if (view.kind !== "tag" || !reader.tagsReady || !reader.workspaceScopeComplete) return;
      if (!reader.tags.some((tag) => tag.id === view.id)) untrack(() => this.#router.replace("/"));
    });
  }

  #check(): (() => void) | undefined {
    const reader = this.#reader;
    const router = this.#router;
    const id = router.articleId;
    const route = this.#articleRoute;
    const key = this.#articleKey;
    const ids = reader.workspaceIds;
    const complete = reader.workspaceScopeComplete;
    void reader.articlesVersion;
    // 通知から、いま開いている記事をもう一度開いた（URL は変わらない）ときも、確かめ直す
    void router.notified;
    if (ids === undefined) {
      this.#lastArticleRoute = route;
      if (id === null) return;
      // All では、手元にある記事は範囲の外にならず、そのまま出す。出したら、通知から開こうとした記事の
      // 覚えを終える（あとで利用者が範囲を変えて記事が外れても、通知の知らせを出さない）。まだ手元に
      // ない間は覚えを残す（待つ間に範囲を狭め、届いた記事が範囲の外なら知らせる）
      let shown = true;
      void reader.client
        .getArticle(id)
        .then((article) => {
          if (shown && article !== null) takeNotificationOpen(id);
        })
        .catch(() => {});
      return () => {
        shown = false;
      };
    }
    if (!reader.workspaceDataReady) return;
    const view = router.view;
    if (
      (view.kind === "feed" && !reader.feeds.some((feed) => feed.id === view.id)) ||
      (view.kind === "folder" && !reader.folders.some((folder) => folder.id === view.id))
    ) {
      if (complete) untrack(() => router.replace("/"));
      return;
    }
    if (id === null) return;
    let active = true;
    const current = () => active && key === this.#articleKey && reader.workspaceDataReady;
    void (async () => {
      const article = await reader.client.getArticle(id, ids);
      if (!current()) return;
      if (article !== null) {
        this.#missingKey = null;
        takeNotificationOpen(id);
        this.#lastArticleRoute = route;
        this.#verifiedFeed = article.feedId;
        this.#verifiedKey = key;
        return;
      }
      this.#verifiedKey = null;
      // どのワークスペースにもない（まだ届いていない）なら、記事の画面のまま同期を待つ
      const anywhere = await reader.client.getArticle(id);
      if (!current()) return;
      if (anywhere === null) {
        this.#missingKey = key;
        this.#lastArticleRoute = route;
        return;
      }
      this.#missingKey = null;
      if (!complete) return;
      // 範囲の外の記事は、記事の URL を開いたときと同じく出さない。通知から開こうとした記事なら、
      // 開かなかったことを知らせる（記事の名前は出さない）
      if (takeNotificationOpen(id)) {
        this.#notice(
          "通知の記事は、選んでいるワークスペースに入っていないため、開きませんでした。",
        );
      }
      router.replace("/");
    })().catch(() => {});
    return () => {
      active = false;
    };
  }
}
