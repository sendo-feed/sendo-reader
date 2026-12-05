<script lang="ts">
  import {
    ApiError,
    type Article,
    type ArticleContent,
    type ArticleTagState,
    type ArticleTagView,
    createArticlePdfApi,
    type TranslatedContent,
    toSafeHttpUrl,
  } from "@sendo-reader/core";
  import { onDestroy, tick, untrack } from "svelte";
  import {
    ArticleViewTracker,
    depthBlocks,
    depthLength,
    depthOf,
  } from "../lib/article-view-tracker";
  import { useReader } from "../lib/context";
  import { embedOriginFromPage } from "../lib/embed-origin";
  import { EmbedPlayers, setEmbedPlayers } from "../lib/embed-players.svelte";
  import {
    describeTranslationError,
    RETRANSLATION_FAILED,
    TRANSLATION_FAILED,
  } from "../lib/errors";
  import { formatDateTime } from "../lib/format";
  import { isAppleHomeScreenApp, leavesToSystemBack } from "../lib/home-screen-app";
  import { layout, reducedMotion, scrollTopOf, scrollToTop } from "../lib/layout.svelte";
  import type { ArticleListState } from "../lib/list.svelte";
  import { type ArticleSwipe, prefs } from "../lib/prefs.svelte";
  import { reloadGuard } from "../lib/reload-guard.svelte";
  import { handleLink, router, viewHref } from "../lib/router.svelte";
  import { articleTranslationLabel, translationFailureText } from "../lib/translation";
  import { setXPostLoader, XPostLoader } from "../lib/x-post.svelte";
  import type { XPostSize } from "../lib/x-post-size";
  import ArticleBody from "./ArticleBody.svelte";
  import Dialog from "./Dialog.svelte";
  import Icon from "./Icon.svelte";
  import type PdfView from "./PdfView.svelte";
  import TranslationLabel from "./TranslationLabel.svelte";

  let {
    articleId,
    scopeChecking = false,
    list,
    onstep,
    standalone = false,
    onmenu,
    onpeek = () => {},
    onviewchange = () => {},
  }: {
    articleId: string | null;
    scopeChecking?: boolean;
    list: ArticleListState;
    /** 一覧の前（-1）・次（1）の記事に移る */
    onstep: (delta: 1 | -1) => Promise<void> | void;
    /**
     * 一覧を持たない記事の画面（Dashboard から開いた記事。docs/decisions/dashboard.md の 6）。前後の記事への移動
     * （ボタンとスワイプ）を出さない
     */
    standalone?: boolean;
    onmenu: () => void;
    /** スワイプで戻る間、記事の後ろに一覧を見せる（true）・見せるのをやめる（false） */
    onpeek?: (on: boolean) => void;
    /** 訳文と原文を切り替えた（履歴の項目に書いてもらう） */
    onviewchange?: () => void;
  } = $props();

  const reader = useReader();
  const workspaceMenuAvailable = $derived(
    layout.pageScroll && (reader.workspacesAvailable || reader.workspaceIds !== undefined),
  );
  let article = $state<Article | null>(null);
  let missing = $state(false);
  /** 記事に付いているタグ（docs/decisions/tags.md の 5）と、それを読んだ記事 */
  let tags = $state<{ articleId: string; items: ArticleTagView[] } | null>(null);
  /**
   * 手元にない記事を開いたときに、同期を頼んで待っている記事（docs/decisions/push-receive.md の 5）。
   * 頼んだあとに始まった同期が終わるまで「記事を同期しています…」と出す。頼むのは記事ごとに 1 度
   */
  let syncingFor = $state<string | null>(null);
  let syncRequestedFor: string | null = null;
  /** 開いたときに手元になく、まだ既読にしていない記事（届いたら、開いたときと同じく既読にする） */
  let unmarkedFor: string | null = null;
  let scroller = $state<HTMLElement>();
  let toolbarHeight = $state(0);
  /** 本文（見出しと本文）。X のウィジェットの中を押したあと、フォーカスをここに戻す */
  let contentElement = $state<HTMLElement>();

  /**
   * 本文の中の X の投稿を読み込む順番と時間（docs/decisions/embeds.md の 4）。隔離フレームの
   * オリジンが未設定なら、作らない（投稿は、元の引用と X で開くリンクだけ）
   */
  const embedOrigin = embedOriginFromPage();
  const xPosts = embedOrigin === null ? null : new XPostLoader(embedOrigin);
  setXPostLoader(xPosts);
  /**
   * 読書位置が決まった（下の、本文が出たら位置を戻す effect が済んだ）。決まるまでは、X の投稿を
   * 読み込まない。その effect は、開いたときの全文の自動の取得も待つので、全文を取りにいく記事では、
   * 全文に替わってから（取れなければ、取れないと決まってから）読み込む（替わる前の本文で読み込んだ
   * 枠は、作り直しになるため）
   */
  let positioned = $state(false);

  $effect(() => xPosts?.connect());

  /**
   * 本文の中の YouTube の動画と Speaker Deck のスライドを、押してから出す（docs/decisions/embeds.md の
   * 8〜11、13〜16）。同時に出すプレイヤーは、合わせて 1 つ。隔離フレームのオリジンが未設定でも作る
   * （サムネイルや表紙と、サービスで開くリンクを出す。押すボタンは出さない）。X の投稿の読者の設定
   * （reader.xPosts）は、YouTube にも Speaker Deck にも効かない
   */
  const embeds = new EmbedPlayers(embedOrigin);
  setEmbedPlayers(embeds);

  $effect(() => embeds.connect());

  /**
   * X のウィジェットの中を押すと、フォーカスが iframe に移り、キーボードの操作（j ／ k ／ Esc など）が
   * reader に届かなくなる。reader の窓からフォーカスが外れたとき、移った先がウィジェットの iframe なら、
   * 本文にフォーカスを戻す（embeds.md の 6）。押した操作そのものは、取り消さない。ほかの窓やタブへ
   * 移ったときは、何もしない。
   *
   * 戻すのは、blur を受けた処理が終わってから（ブラウザーが iframe にフォーカスを移し終える前に戻すと、
   * 文書の上では本文にフォーカスがあるのに、キーの入力は iframe に届いたままになる）
   */
  $effect(() => {
    const loader = xPosts;
    const onBlur = () => {
      const active = document.activeElement;
      if (!(active instanceof HTMLIFrameElement)) return;
      // YouTube と Speaker Deck のプレイヤーも同じ（embeds.md の 11、16）
      if (!(loader?.contains(active) ?? false) && !embeds.contains(active)) return;
      setTimeout(() => contentElement?.focus({ preventScroll: true }), 0);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  });

  /** 表示範囲は、スクロールする欄（狭い画面ではページ全体）から、ツールバーに隠れる分を除いたところ */
  $effect(() => {
    if (xPosts === null) return;
    const height = Math.ceil(toolbarHeight);
    // 狭い画面では、ツールバーは下にある
    if (layout.pageScroll) xPosts.setArea(null, `0px 0px -${height}px 0px`);
    else if (scroller !== undefined) xPosts.setArea(scroller, `-${height}px 0px 0px 0px`);
  });

  $effect(() => {
    xPosts?.setEnabled(prefs.value.xPosts);
  });

  $effect(() => {
    xPosts?.setReady(positioned);
  });

  async function load(id: string) {
    const found = await reader.client.getArticle(id, reader.workspaceIds);
    if (id !== articleId) return;
    article = found;
    missing = found === null;
    if (found !== null && unmarkedFor === id) {
      unmarkedFor = null;
      markOnOpen(id).catch(() => void list.refreshAfterFailure());
    }
    if (found === null && syncRequestedFor !== id) void waitForSync(id);
  }

  /**
   * 記事の画面のまま、同期で届くのを待つ（一覧には戻さない）。起動したときや前に出たときの同期と
   * 重なっても、頼んだあとに始まった同期が終わるまで待つ。終わっても届かなければ「この記事は手元に
   * ありません。」と出し、あとの同期で届いたら記事を出す（articlesVersion で読み直す）
   */
  async function waitForSync(id: string) {
    syncRequestedFor = id;
    syncingFor = id;
    try {
      await reader.client.syncNow();
    } catch {
      // 届かなくても、手元にあるかを読み直して決める
    }
    if (id !== articleId) return;
    await load(id);
    if (syncingFor === id) syncingFor = null;
  }

  /**
   * 本文（sendo の docs/decisions/content.md）。
   * - checking：手元を確かめている（すぐ終わる。本文のある記事では、要約を一瞬出さないよう待つ）
   * - ready：本文を出す
   * - loading：手元になく、sendo から取っている（取れるまで、要約を出しておく）
   * - unavailable：取れなかった（オフラインなど）。要約を出し、つながったら読めると伝える
   * - none：本文のない記事。要約を出す
   */
  let content = $state<ArticleContent | null>(null);
  let contentState = $state<"checking" | "ready" | "loading" | "unavailable" | "none">("none");
  let hasPageContent = $state(false);
  let pageLoading = $state(false);
  let pageNote = $state<string | null>(null);
  let preferFullText = $state(true);
  let pageAttempted = $state(false);
  let contentRequest = 0;

  async function loadContent(id: string, feedOnly = false) {
    if (feedOnly) preferFullText = false;
    const request = ++contentRequest;
    pageLoading = false;
    pageNote = null;
    try {
      // 一度取得した全文は、hasContent によらず、オフラインでも出す
      if (!feedOnly) {
        const page = await reader.client.getArticleContent(id, "page");
        if (id !== articleId || request !== contentRequest) return;
        if (page.status === "ready") {
          hasPageContent = true;
          content = page.content;
          contentState = "ready";
          return;
        }
      }
      // まず手元だけを読む（ネットワークを待たない）
      const local = await reader.client.getArticleContent(id);
      if (id !== articleId || request !== contentRequest) return;
      if (local.status === "ready") {
        content = local.content;
        contentState = "ready";
        return;
      }
      if (local.status === "none") {
        content = null;
        contentState = "none";
        return;
      }
      content = null;
      contentState = "loading";
      const fetched = await reader.client.fetchArticleContent(id);
      if (id !== articleId || request !== contentRequest) return;
      content = fetched;
      contentState = fetched === null ? "none" : "ready";
    } catch {
      if (id === articleId && request === contentRequest) {
        content = null;
        contentState = "unavailable";
      }
    }
  }

  /**
   * 自動で取りにいった全文が届かなかった（オフラインなど）。知らせは出さず、つながったら取り直す
   * （記事を開くたびに、取れなかったと出さないため）
   */
  let autoPageFailed = false;

  /**
   * 元ページの全文を取る。取っている間や失敗したときも、今読んでいる本文・要約を残す。
   * automatic は、開いたときの自動の取得（届かなくても知らせない）
   */
  async function loadFullText(id: string, automatic = false) {
    autoPageFailed = false;
    preferFullText = true;
    pageAttempted = true;
    const request = ++contentRequest;
    pageLoading = true;
    pageNote = null;
    try {
      const fetched = await reader.client.fetchArticleContent(id, "page");
      if (id !== articleId || request !== contentRequest) return;
      if (fetched === null) {
        pageNote = "全文を取得できませんでした。元の記事で続きを読めます。";
      } else {
        hasPageContent = true;
        content = fetched;
        contentState = "ready";
      }
    } catch {
      if (id !== articleId || request !== contentRequest) return;
      if (automatic) autoPageFailed = true;
      else pageNote = "全文を取得できませんでした。接続を確かめて、もう一度お試しください。";
    } finally {
      if (id === articleId && request === contentRequest) pageLoading = false;
    }
  }

  /**
   * PDF の記事（docs/decisions/pdf.md）。全文が PDF の記事の印を持ち、原文の側を出している（訳文を出して
   * いない）間は、PDF を sendo から取り、PDF.js で描く（PdfView。PDF.js と一緒に、出すときだけ読み込む）。
   * 取った PDF は、記事を出している間だけメモリーに持ち、記事を替えたとき、ログアウトなどで手元を
   * 消したとき（onCleared）に捨てる。取っている途中の PDF も、届いても使わない（決定の 3）。
   * 出せないとき（オフライン、取れない、PDF.js を読み込めない、描けない）は、抜いた文字の全文に落とす。
   * 抜いた文字も空なら、フィード本文か要約を出し、元の記事へのリンクを足す（決定の 1）
   */
  const pdfApi = createArticlePdfApi({ baseUrl: "/api/v1" });
  /** 抜いた文字の表示に切り替えた（More actions） */
  let pdfText = $state(false);
  /** PDF を出せなかった。network は、つながったら取り直す */
  let pdfFailed = $state<"network" | "other" | null>(null);
  let pdfBytes = $state.raw<Uint8Array | null>(null);
  let PdfComponent = $state.raw<typeof PdfView | null>(null);
  /** ページの枠ができた（読書位置を戻せる、どこまで読んだかを測れる） */
  let pdfReady = $state(false);
  let pdfView = $state<ReturnType<typeof PdfView>>();
  /** 抜いた文字が空の PDF の記事で PDF を出せず、フィード本文か要約に落とした */
  let pdfLinkNote = $state(false);
  let pdfRequest = 0;
  let pdfAbort: AbortController | null = null;

  /** PDF を出す（取っている間と、描く準備をしている間も含む） */
  const pdfShown = $derived.by(
    () =>
      !translatedBody &&
      contentState === "ready" &&
      content?.pdf === true &&
      !pdfText &&
      pdfFailed === null,
  );

  $effect(() => {
    const id = articleId;
    if (!pdfShown || id === null || pdfBytes !== null) return;
    untrack(() => {
      if (pdfAbort === null) void loadPdf(id);
    });
  });

  async function loadPdf(id: string) {
    const request = ++pdfRequest;
    const controller = new AbortController();
    pdfAbort = controller;
    try {
      const [view, bytes] = await Promise.all([
        import("./PdfView.svelte").then((module) => module.default),
        pdfApi.fetch(id, controller.signal),
      ]);
      if (request !== pdfRequest) return;
      if (bytes === null) {
        pdfFailed = "other";
        return;
      }
      PdfComponent = view;
      pdfBytes = bytes;
    } catch (error) {
      if (request !== pdfRequest) return;
      // オフラインでは、PdfView を読み込めなかったときも、つながったら取り直す
      const network = (error instanceof ApiError && error.kind === "network") || !navigator.onLine;
      pdfFailed = network ? "network" : "other";
    } finally {
      if (pdfAbort === controller) pdfAbort = null;
    }
  }

  /** 持っている PDF と描いたページを捨てる。取っている途中の PDF は、届いても使わない */
  function discardPdf() {
    pdfRequest += 1;
    pdfAbort?.abort();
    pdfAbort = null;
    pdfBytes = null;
    pdfReady = false;
    pdfFailed = null;
    pdfText = false;
    pdfLinkNote = false;
  }

  $effect(() =>
    reader.client.onCleared(() => {
      discardPdf();
      // 手元を消したあとは、出している記事の PDF を取り直さない
      pdfFailed = "other";
    }),
  );
  onDestroy(discardPdf);

  // PDF を外したら（抜いた文字や訳文に切り替えた）、出し直すときはページの枠ができるのを待ち直す
  $effect(() => {
    if (!pdfShown) pdfReady = false;
  });

  // 抜いた文字が空の PDF の記事で PDF を出せないときは、全文のない記事と同じに出す（決定の 1）
  $effect(() => {
    const id = articleId;
    if (
      id === null ||
      translatedBody ||
      pdfShown ||
      content?.pdf !== true ||
      content.nodes.length > 0
    )
      return;
    untrack(() => {
      pdfLinkNote = true;
      void loadContent(id, true);
    });
  });

  /** PDF と抜いた文字の表示を切り替える（More actions） */
  function togglePdfText() {
    actionsOpen = false;
    pdfText = !pdfText;
  }

  /** 線の y（読書位置を測る、画面の上の位置）。狭い画面はページの上、広い画面は欄の上 */
  const referenceTop = () => (layout.pageScroll ? 0 : (scroller?.getBoundingClientRect().top ?? 0));

  /** PDF を出していれば、読書位置（何ページ目かと、その中の割合。決定の 8）。位置と一緒に履歴に覚える */
  export function pdfPosition(): { page: number; offset: number } | null {
    return pdfShown && pdfReady ? (pdfView?.position(referenceTop()) ?? null) : null;
  }

  /** 手元の本文・要約を先に出し、そのあと開いた記事の全文を一度だけ自動取得する */
  $effect(() => {
    if (
      articleId === null ||
      link === null ||
      // 訳した本文を出している間は、全文を取らない（原文に切り替えたら取る。決定の 9）
      translatedBody ||
      !preferFullText ||
      hasPageContent ||
      pageAttempted ||
      contentState === "checking" ||
      contentState === "loading" ||
      // フィード本文が届かなくても、オンラインなら別の取得先から全文を取れることがある
      (contentState === "unavailable" && !online)
    )
      return;
    const id = articleId;
    untrack(() => void loadFullText(id, true));
  });

  /** つながったら、取れなかった本文・自動で取れなかった全文を取り直す */
  $effect(() => {
    const retry = () => {
      if (articleId === null) return;
      // 原文を出している間も取り直す（訳文に戻したときに、取れなかったままにしない）
      if (translatedState === "unavailable" && openedTranslation !== null) {
        void loadTranslatedContent(articleId, openedTranslation.translatedAt);
      }
      // 届かなくて出せなかった PDF を取り直す（フィード本文か要約に落としていたら、全文から出し直す）
      if (pdfFailed === "network") {
        pdfFailed = null;
        if (pdfLinkNote && !pageLoading) {
          pdfLinkNote = false;
          void loadFullText(articleId);
        }
      }
      if (pageLoading) return;
      if (contentState === "unavailable") {
        // 要約を残してフィード本文を取り直し、そのあとで全文の自動取得を再開する
        contentState = "loading";
        void loadContent(articleId);
      }
      if (autoPageFailed) {
        // もう一度、自動で取らせる
        autoPageFailed = false;
        pageAttempted = false;
      }
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  });

  /**
   * 開いたときに一度だけ、未読なら既読にする。表示が間に合わないうちに次の記事へ移っても
   * （j を続けて押したとき）、通り過ぎた記事を既読にする。開いている間に未読に戻したら
   * （m）、そのままにする（記事が替わるまで、もう呼ばない）
   */
  async function markOnOpen(id: string) {
    const found = list.find(id) ?? (await reader.client.getArticle(id, reader.workspaceIds));
    if (found === null) {
      if (id === articleId) unmarkedFor = id;
      return;
    }
    if (found.readAt !== null) return;
    const readAt = Date.now();
    list.patch(id, { readAt });
    if (article?.id === id) article = { ...article, readAt };
    try {
      await reader.client.setRead(id, true);
    } catch (error) {
      // 開く前の表示に戻す（そのあとに別の操作で替わっていたら、そちらを残す）
      list.revert(id, "readAt", readAt, null);
      if (article?.id === id && article.readAt === readAt) article = { ...article, readAt: null };
      throw error;
    }
  }

  /**
   * 記事を替えたとき（次・前の記事、広い画面で一覧から選んだとき）に、中身を短く浮かび上がらせる。
   * 狭い画面で一覧から開いたときは、記事の画面ごと入れる（CSS）ので、ここでは動かさない。
   * スワイプで替えたときは、横から入れるので、これも動かさない
   */
  let fadeIn = $state(false);
  let shownId: string | null = null;
  let visible = $state(document.visibilityState === "visible");

  $effect(() => {
    const id = articleId;
    untrack(() => {
      // 本文が入れ替わると、古い本文に触れた指の touchend は届かない
      if (id !== shownId) abandon();
      fadeIn = id !== null && !settling && (shownId !== null || !layout.pageScroll);
      shownId = id;
      saveError = null;
      actionsOpen = false;
      choosingFormat = false;
      exportError = null;
      contentRequest += 1;
      content = null;
      contentState = id === null ? "none" : "checking";
      pageLoading = false;
      pageNote = null;
      hasPageContent = false;
      preferFullText = true;
      pageAttempted = false;
      autoPageFailed = false;
      positioned = false;
      discardPdf();
      xPosts?.reset();
      openedTranslation = null;
      translationFor = null;
      translatedRequest += 1;
      translatedContent = null;
      translatedState = "none";
      originalStarted = false;
      showOriginal = false;
      requested = null;
      retranslateConfirmOpen = false;
      tagsOpen = false;
      translateError = null;
      syncingFor = null;
      syncRequestedFor = null;
      unmarkedFor = null;
      if (id === null) {
        article = null;
        missing = false;
        content = null;
        contentState = "none";
      } else {
        // 一覧にある記事は、手元の DB を待たずにすぐ出す（そのあと読み直す）
        const listed = list.find(id);
        if (listed !== null) {
          article = listed;
          missing = false;
        }
        // 記事は先頭から出す（狭い画面では、ページ全体を動かしている）。読み込み直したときや、
        // 戻る・進むで来たときは、本文が出てから、前に見ていた位置に戻す
        scrollToTop(scroller);
        const entered = router.takeArticle(id);
        restoreTop = entered?.top ?? null;
        restorePdf = entered?.pdf ?? null;
        // 読み込み直したときや、戻る・進むで来たときは、前に出していた方（訳文か原文）に戻す
        showOriginal = entered?.original === true;
        // 前に出した X の投稿の大きさ。位置を戻す前に、その高さの枠を取る（embeds.md の 5）
        xPosts?.restore(entered?.xPosts ?? []);
        // 書けなかったら、開く前の表示に戻し、手元の DB の状態を読み直す
        markOnOpen(id).catch(() => void list.refreshAfterFailure());
        void load(id);
        // 本文は、訳文があるかが決まってから取る（訳文があれば、原文より先に訳した本文を取る）
      }
    });
  });

  /**
   * 記事の閲覧を測る（docs/decisions/activity.md）。見えている記事の画面に記事を出している間を
   * 閲覧にする。先読み、一覧の既読操作、本文の取り直しでは始めない
   */
  /** 記事があるか（記事の読み直しのたびに、どこまで読んだかの見張りを作り直さないため） */
  const hasArticle = $derived(article !== null);
  /** いま画面に入っているかたまりで、その記事を測る（閲覧を始めるときに読む）。見張りがなければ 0 */
  let currentDepth = (_articleId: string) => 0;
  const viewTracker = new ArticleViewTracker(reader.client, {
    monotonic: () => performance.now(),
    wall: () => Date.now(),
    attentive: () => document.visibilityState === "visible" && document.hasFocus(),
    currentDepth: (id) => currentDepth(id),
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (handle) => window.clearInterval(handle as number),
  });
  $effect(() => {
    const id = articleId;
    const shown = visible && !scopeChecking && id !== null && article?.id === id ? id : null;
    untrack(() => viewTracker.show(shown));
  });
  $effect(() => {
    // 操作のたびには時刻を覚えるだけ（DB には書かない。docs/decisions/activity.md の 2）
    const operation = () => viewTracker.operation();
    const attention = () => viewTracker.attentionChanged();
    const leave = () => viewTracker.hide();
    const options = { capture: true, passive: true } as const;
    const operations = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"] as const;
    for (const type of operations) window.addEventListener(type, operation, options);
    window.addEventListener("focus", attention);
    window.addEventListener("blur", attention);
    document.addEventListener("visibilitychange", attention);
    window.addEventListener("pagehide", leave);
    const offCleared = reader.client.onCleared(() => viewTracker.discard());
    return () => {
      for (const type of operations) window.removeEventListener(type, operation, options);
      window.removeEventListener("focus", attention);
      window.removeEventListener("blur", attention);
      document.removeEventListener("visibilitychange", attention);
      window.removeEventListener("pagehide", leave);
      offCleared();
      viewTracker.destroy();
    };
  });

  /**
   * どこまで読んだか（docs/decisions/activity.md の 3）。本文の取得が済んでから、本文のかたまり（根と
   * 入れ物の div の子）が画面に入ったかを IntersectionObserver で知り、入ったかたまりまでの文字数の割合にする。
   * 出す本文が替わったら測り直す（大きいほうは tracker が残す）
   */
  $effect(() => {
    const element = contentElement;
    const pending = translatedBody
      ? translatedState === "checking" || translatedState === "loading"
      : contentState === "checking" ||
        contentState === "loading" ||
        pageLoading ||
        (pdfShown && !pdfReady);
    // 出す本文が替わったら、かたまりを選び直す。本文を出している間は、要約（記事の行から作るので、記事を
    // 読み直すたびに替わる）に頼らない。かたまりが多い本文で、既読やスターのたびに見張り直さないため
    const showingBody = translatedBody ? translatedContent !== null : content !== null;
    void (showingBody ? [content, translatedContent] : [paragraphs, translatedParagraphs]);
    // 見張るかたまりの記事。記事を替えた直後は、前の記事の見張りが残っていても、その値を新しい記事に使わない
    const measured = articleId;
    if (element === undefined || element === null || pending || !hasArticle || measured === null)
      return;
    const body = element.querySelector(":scope > .body");
    // PDF は、1 ページを 1 つのかたまりとして、同じ重みで数える（docs/decisions/pdf.md の 9）
    const pdfPages = pdfShown ? element.querySelector(":scope > .pdf-pages") : null;
    // 本文は、根と入れ物の div の中のかたまり（決定の 3）。要約は段落ごと
    const blocks = pdfPages
      ? [...pdfPages.children]
      : body
        ? depthBlocks(body)
        : [...element.querySelectorAll(":scope > p.summary")];
    const lengths = pdfPages ? blocks.map(() => 1) : blocks.map(depthLength);
    if (blocks.length === 0) return;
    // いま画面に入っているかたまり。閲覧を始めたときは、ここから測り直す（照合のあと、前に戻ったとき、
    // 操作のない 10 分のあと。始める前に入ったかたまりは、新しい知らせを出さないため）
    const intersecting = new Set<number>();
    const deepestNow = () => Math.max(-1, ...intersecting);
    currentDepth = (id) => (id === measured ? depthOf(lengths, deepestNow()) : 0);
    // 最初の知らせは、見張るかたまりすべてについて一度に届くので、番号は表で引く
    const indexes = new Map<Element, number>(blocks.map((block, index) => [block, index]));
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const index = indexes.get(entry.target);
        if (index === undefined) continue;
        if (entry.isIntersecting) intersecting.add(index);
        else intersecting.delete(index);
      }
      // 大きいほうは tracker が閲覧ごとに残す
      viewTracker.depth(measured, depthOf(lengths, deepestNow()));
    });
    for (const block of blocks) observer.observe(block);
    return () => {
      observer.disconnect();
      currentDepth = () => 0;
    };
  });

  /** 本文が出たら戻す、前に見ていた位置（px） */
  let restoreTop: number | null = null;
  /** PDF を出したら戻す、前に見ていた位置（docs/decisions/pdf.md の 8） */
  let restorePdf: { page: number; offset: number } | null = null;

  /**
   * 開いたときの訳文（docs/decisions/translation.md の 3）。訳した時刻が届いている記事だけ。開いて
   * いる間に訳文が届いたり替わったりしても、出している見出しを替えないよう、開いたときに決める
   */
  let openedTranslation = $state<OpenedTranslation | null>(null);
  interface OpenedTranslation {
    title: string | null;
    summary: string | null;
    translatedAt: number;
  }
  /** openedTranslation を決めた記事 */
  let translationFor = $state<string | null>(null);
  /** 訳文ではなく原文を出している */
  let showOriginal = $state(false);

  $effect(() => {
    const current = article;
    const id = articleId;
    if (current === null || current.id !== id || translationFor === id) return;
    untrack(() => {
      translationFor = id;
      openTranslation(id, current.translation);
    });
  });

  /**
   * 出す訳文を決め、その訳した本文を読む。訳した時刻のない記事は、訳文なし（原文の本文を出す）
   */
  function openTranslation(id: string, translation: Article["translation"]) {
    if (translation == null || translation.translatedAt === null) {
      openedTranslation = null;
      return;
    }
    openedTranslation = {
      title: translation.title,
      summary: translation.summary,
      translatedAt: translation.translatedAt,
    };
    void loadTranslatedContent(id, translation.translatedAt);
  }

  /**
   * 訳した本文（docs/decisions/translation.md の 3、8、9）。openedTranslation の訳した時刻のもの。
   * - checking：手元を確かめている（すぐ終わる）
   * - loading：手元になく、sendo から取っている（訳した要約を出す）
   * - ready：訳した本文を出す
   * - none：sendo が本文を訳さなかった（原文の本文を出す）
   * - waiting：sendo の訳文が替わっていた（同期で新しい訳した時刻が届くまで、訳した要約を出す）
   * - unavailable：取れなかった（オフラインなど。訳した要約を出し、つながったら取り直す）
   */
  let translatedContent = $state<ArticleContent | null>(null);
  let translatedState = $state<
    "checking" | "loading" | "ready" | "none" | "waiting" | "unavailable"
  >("none");
  let translatedRequest = 0;

  async function loadTranslatedContent(id: string, translatedAt: number) {
    const request = ++translatedRequest;
    const current = () => id === articleId && request === translatedRequest;
    translatedContent = null;
    translatedState = "checking";
    try {
      // まず手元だけを読む（ネットワークを待たない）
      const local = await reader.client.getTranslatedContent(id, translatedAt);
      if (!current()) return;
      if (local.status === "missing") {
        translatedState = "loading";
        const fetched = await reader.client.fetchTranslatedContent(id, translatedAt);
        if (!current()) return;
        showTranslatedContent(fetched);
      } else {
        showTranslatedContent(local);
      }
    } catch {
      if (current()) translatedState = "unavailable";
    }
  }

  function showTranslatedContent(result: TranslatedContent) {
    translatedContent = result.status === "ready" ? result.content : null;
    translatedState =
      result.status === "ready" ? "ready" : result.status === "none" ? "none" : "waiting";
  }

  /** 訳文を出していて、訳した本文の側で本文を出す（本文を訳さなかった記事では、原文の本文を出す） */
  const translatedBody = $derived(
    openedTranslation !== null && !showOriginal && translatedState !== "none",
  );

  /** この記事で、原文の本文を取り始めた */
  let originalStarted = false;

  /**
   * 原文の本文が要るようになったら（訳文のない記事、原文に切り替えた、本文を訳さなかった）、
   * 取り始める。訳文のある記事を開いただけでは、原文の本文を取らない（決定の 9）
   */
  $effect(() => {
    const id = articleId;
    if (id === null || translationFor !== id || translatedBody) return;
    untrack(() => {
      if (originalStarted) return;
      originalStarted = true;
      void loadContent(id);
    });
  });

  /**
   * 訳した要約を出して訳した本文を待っている間に、訳文が届いたり替わったりしたら、その訳文に
   * 替える（決定の 3。本文を出している間は替えない）
   */
  $effect(() => {
    const current = article;
    const opened = openedTranslation;
    if (current === null || current.id !== articleId || opened === null || !translatedBody) return;
    if (translatedState === "ready") return;
    const translatedAt = current.translation?.translatedAt ?? null;
    if (translatedAt === null || translatedAt === opened.translatedAt) return;
    untrack(() => openTranslation(current.id, current.translation));
  });

  /**
   * この記事をこの端末で訳してもらうよう頼んだ（頼んだ記事として core が覚えている）のを見た。何を
   * 頼んだか（その場の翻訳か訳し直しか）。頼んだものが届いたら、開いていても訳文に替える
   * （docs/decisions/translation.md の 3）。替えたら、訳せなかったら、core が忘れたら下ろし、あとで
   * 届くほかの人の訳文では替えない
   */
  let requested = $state<"translate" | "retranslate" | null>(null);

  $effect(() => {
    const current = article;
    if (current === null || current.id !== articleId) return;
    untrack(() => {
      const translation = current.translation;
      if (current.translationRequest === "requested") {
        // ほかのタブで頼んだときも、この端末で頼んだものとして扱う。訳文の時刻があるのは訳し直し
        requested ??= translation?.translatedAt == null ? "translate" : "retranslate";
      } else if (current.translationRequest === "failed" || translation == null) {
        requested = null;
      } else if (requested === "translate" && translation.translatedAt === null) {
        // core が忘れた（1 時間）
        requested = null;
      } else if (requested === "retranslate" && !translation.retranslated) {
        // core が忘れた（訳せなかった、1 時間、代表のタブが替わった）。そこからは届いた状態で出す
        requested = null;
      }
      if (requested === null || translation == null || translation.translatedAt === null) return;
      if (requested === "retranslate" && !translation.retranslated) return;
      // 頼んだものが届いた。まだ出していなければ替える
      requested = null;
      if (openedTranslation?.translatedAt === translation.translatedAt) return;
      showOriginal = false;
      openTranslation(current.id, translation);
      onviewchange();
    });
  });

  /**
   * その場の翻訳を頼める（訳文がない。docs/decisions/translation.md の 4）。頼んだ印のある間は、
   * core が状態を translating にして返すので出ない。印が外れたら（1 分）、届いた状態でまた出す
   */
  const canTranslate = $derived(
    article !== null &&
      article.translation != null &&
      (article.translation.status === "queued" || article.translation.status === "untranslated"),
  );
  /**
   * 品質優先の段階で訳し直してもらえる（訳文があり、まだ訳し直していない。docs/decisions/translation.md
   * の 5）。
   * 頼んだ印のある間は、core が状態を translating にして返すので出ない
   */
  const canRetranslate = $derived(
    article !== null &&
      article.translation != null &&
      article.translation.status === "translated" &&
      !article.translation.retranslated,
  );
  /** 訳し直しの確かめの窓（記事を替えたら閉じる。確かめたのと別の記事を訳し直さない） */
  let retranslateConfirmOpen = $state(false);
  /** 頼んで、sendo の返事を待っている記事（記事ごと。ほかの記事の Translate は止めない） */
  let translatingIds = $state<string[]>([]);
  const translating = $derived(articleId !== null && translatingIds.includes(articleId));
  /** 頼めなかった理由（日本語の文） */
  let translateError = $state<string | null>(null);
  /** オフラインのときは頼めない（sendo に届かないとできない操作。決定の 6） */
  let online = $state(navigator.onLine);

  $effect(() => {
    const update = () => {
      online = navigator.onLine;
    };
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  });

  /** その場で訳してもらう（Translate と t） */
  async function translate(): Promise<void> {
    const id = articleId;
    if (id === null || !canTranslate || translating || !online) return;
    translatingIds = [...translatingIds, id];
    translateError = null;
    try {
      await reader.client.requestTranslation(id);
      // 受け付けられた。訳文がすぐ届いて、core が頼んだ記事を忘れたあとに読み直しても、このタブで
      // 頼んだ記事として訳文に替える（頼んだ印を読めるかどうかに頼らない）
      if (articleId === id) requested = "translate";
    } catch (error) {
      if (articleId === id) translateError = describeTranslationError(error);
    } finally {
      translatingIds = translatingIds.filter((other) => other !== id);
    }
  }

  /**
   * 品質優先の段階で訳し直してもらう（More actions の Retranslate (High quality) を押し、確かめの窓で
   * 選んだとき）。
   * 訳し直した訳文は、同じ元記事のほかの記事も含めて全員分を置き換える（docs/decisions/translation.md の 5、6）
   */
  async function retranslate(): Promise<void> {
    retranslateConfirmOpen = false;
    const id = articleId;
    if (id === null || !canRetranslate || translating || !online) return;
    translatingIds = [...translatingIds, id];
    translateError = null;
    try {
      await reader.client.requestTranslation(id, { retranslation: true });
      // 受け付けられた。訳し直した訳文が届いたら、開いていても替える（決定の 3）
      if (articleId === id) requested = "retranslate";
    } catch (error) {
      if (articleId === id) translateError = describeTranslationError(error);
    } finally {
      translatingIds = translatingIds.filter((other) => other !== id);
    }
  }

  /** 見出しに出すタイトル。訳文を出していて訳したタイトルがあれば、それ */
  const heading = $derived(
    article === null
      ? null
      : !showOriginal && openedTranslation?.title
        ? openedTranslation.title
        : article.title,
  );

  /**
   * 訳文と原文を切り替える（More actions と t）。訳文がなく Translate を出している記事では、
   * Translate と同じ（docs/decisions/translation.md の 7）
   */
  export function toggleTranslation(): void {
    if (openedTranslation === null) {
      void translate();
      return;
    }
    showOriginal = !showOriginal;
    actionsOpen = false;
    // 訳文に戻したとき、訳した本文が取れていなければ取り直す（オフラインのときは、つながったら
    // 取り直すので、ここでは取らない）
    if (!showOriginal && translatedState === "unavailable" && online && articleId !== null) {
      void loadTranslatedContent(articleId, openedTranslation.translatedAt);
    }
    onviewchange();
  }

  /** 原文を出しているか。位置と一緒に、履歴の項目に覚える */
  export function showingOriginal(): boolean {
    return openedTranslation !== null && showOriginal;
  }

  $effect(() => {
    // 本文を確かめている間・取っている間は、高さが決まらないので待つ（取れなかったら、要約で戻す）。
    // PDF は、ページの枠ができるまで待つ（出せなければ、落とした本文で戻す）
    const pending = translatedBody
      ? translatedState === "checking" || translatedState === "loading"
      : contentState === "checking" ||
        contentState === "loading" ||
        pageLoading ||
        (pdfShown && !pdfReady);
    // 見出しの下のタグも高さに効くので、読み終えるまで待つ
    if (article === null || translationFor !== articleId || tags?.articleId !== articleId) return;
    if (pending) return;
    untrack(() => {
      const top = restoreTop;
      const pdf = pdfShown ? restorePdf : null;
      restoreTop = null;
      restorePdf = null;
      if (top === null) {
        positioned = true;
        return;
      }
      const id = articleId;
      void tick().then(() => {
        // 待っている間に別の記事に替えた
        if (articleId !== id) return;
        // 読み始めていたら、戻さない
        if (scrollTopOf(scroller) === 0) {
          const distance = pdf === null ? null : (pdfView?.distanceTo(pdf, referenceTop()) ?? null);
          scrollToTop(scroller, distance === null ? top : distance);
        }
        positioned = true;
      });
    });
  });

  /** いま見ている位置（px） */
  export function scrollTop(): number {
    return scrollTopOf(scroller);
  }

  /** 出した X の投稿の大きさ。位置と一緒に、履歴の項目に覚える（embeds.md の 5） */
  export function xPostSizes(): XPostSize[] {
    return xPosts?.sizes() ?? [];
  }

  $effect(() => {
    void reader.articlesVersion;
    untrack(() => {
      if (articleId !== null) void load(articleId);
    });
  });

  // タグは、記事を替えたときと、手元のタグか記事のタグが変わったときに読み直す
  $effect(() => {
    void reader.tagsVersion;
    const id = articleId;
    untrack(() => {
      if (id !== null) void loadTags(id);
    });
  });

  /** 読み直しの番号（古い答えを捨てる）と、記事ごとの、書き込んでいる最中の手の操作の数 */
  let tagRead = 0;
  const tagWrites = new Map<string, number>();

  async function loadTags(id: string) {
    // 今の記事でなければ読まない（今の記事の読み直しを、古い番号にしない）
    if (id !== articleId) return;
    const read = ++tagRead;
    // 読めなくても、読み終えたことにする（位置を戻すのは、タグを読み終えるのを待つ）
    const items = await reader.client.listArticleTags(id).catch(() => []);
    if (id !== articleId || read !== tagRead) return;
    // その記事に書き込んでいる間は、押した見込みを、押す前の答えで上書きしない（書き終えたら
    // 読み直す）
    if ((tagWrites.get(id) ?? 0) > 0 && tags?.articleId === id) return;
    tags = { articleId: id, items };
  }

  /** 今あるタグ（付いていないものも）。記事の画面には、付いているものだけを並べる */
  const allTags = $derived(article !== null && tags?.articleId === article.id ? tags.items : []);
  const articleTags = $derived(allTags.filter((tag) => tag.attached));
  let tagsOpen = $state(false);
  // 窓を開いている間は、新しい版への切り替えや通知で読み込み直さない（docs/decisions/ui.md の 5）
  $effect(() => (tagsOpen ? reloadGuard.hold() : undefined));

  /**
   * 記事のタグを手で付ける・外す・自動に戻す（docs/decisions/tags.md の 3・5）。押したらすぐ画面に
   * 出し、手元の DB への書き込みはそのあとに待つ。書けなかったら、手元から読み直す
   */
  async function changeTag(tagId: string, state: ArticleTagState) {
    const current = tags;
    if (current === null) return;
    const id = current.articleId;
    tags = {
      articleId: id,
      items: current.items.map((tag) =>
        tag.tagId === tagId ? { ...tag, attached: state === "on", manual: state !== "auto" } : tag,
      ),
    };
    tagWrites.set(id, (tagWrites.get(id) ?? 0) + 1);
    try {
      await reader.client.setArticleTag(id, tagId, state);
    } catch {
      // 書けなかった。手元の見え方に戻す（下で読み直す）
    } finally {
      const left = (tagWrites.get(id) ?? 1) - 1;
      if (left > 0) tagWrites.set(id, left);
      else {
        tagWrites.delete(id);
        void loadTags(id);
      }
    }
  }

  /**
   * 押したらすぐ画面に出し（楽観的な更新）、手元の DB への書き込みはそのあとに待つ
   * （docs/decisions/performance.md の操作の反応 100ms）
   */
  export async function toggle(field: "readAt" | "starredAt") {
    const current = article;
    if (current === null) return;
    const on = current[field] === null;
    const value = on ? Date.now() : null;
    const change = { [field]: value };
    article = { ...current, ...change };
    list.patch(current.id, change);
    saveError = null;
    try {
      if (field === "readAt") await reader.client.setRead(current.id, on);
      else await reader.client.setStarred(current.id, on);
    } catch {
      // 手元に書けなかった（容量不足など）。押す前の表示に戻してから、手元の DB の状態を読み直す
      // （版の違うタブのために代表とやり取りできないときは、読み直しも失敗するので、戻した表示の
      // ままにする）
      saveError = "保存できませんでした。";
      // 押したあとに別の操作（続けて押した、読み直した）で替わっていたら、そちらを残す
      list.revert(current.id, field, value, current[field]);
      if (article?.id === current.id && article[field] === value) {
        article = { ...article, [field]: current[field] };
      }
      void list.refreshAfterFailure();
      if (articleId === current.id) await load(current.id).catch(() => {});
    }
  }

  /** 元の記事を新しいタブで開く（リンクにできる URL のときだけ） */
  export function openOriginal() {
    if (link === null) return;
    window.open(link, "_blank", "noopener,noreferrer");
    if (article !== null) viewTracker.linkOpened(article.id, "original", link);
  }

  /**
   * 見出しのリンク（元の記事）と本文の中のリンク（X の投稿、YouTube の動画、Speaker Deck のスライドを開くリンクを含む）を開いたことを
   * 積む（docs/decisions/activity.md の 6）。主ボタンと修飾キー付きのクリック、キーボードで開く操作は
   * click、中ボタンは auxclick で拾う。右クリックのメニューから開いたときは分からないので積まない
   */
  function linkActivity(event: MouseEvent) {
    if (event.type === "auxclick" && event.button !== 1) return;
    if (event.type === "click" && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const anchor = target?.closest("a[href]");
    if (!(anchor instanceof HTMLAnchorElement) || article === null) return;
    const kind =
      anchor.classList.contains("original-title") || anchor.classList.contains("original-link")
        ? "original"
        : // PDF の中のリンクも、本文のリンクとして記録する（docs/decisions/pdf.md の 5）
          anchor.closest(".body, .pdf-pages") !== null
          ? "body"
          : null;
    if (kind !== null) viewTracker.linkOpened(article.id, kind, anchor.href);
  }
  $effect(() => {
    const element = scroller;
    if (element === undefined || element === null) return;
    // 本文の部品が伝わりを止めても拾えるように、捕まえる段で聞く
    const options = { capture: true, passive: true } as const;
    element.addEventListener("click", linkActivity, options);
    element.addEventListener("auxclick", linkActivity, options);
    return () => {
      element.removeEventListener("click", linkActivity, options);
      element.removeEventListener("auxclick", linkActivity, options);
    };
  });

  /**
   * 指で記事を横にスワイプする。割り当ては設定で変えられる（既定は、右へスワイプすると一覧に
   * 戻る。左は何もしない）。縦に読み進める動きや、文字を選ぶ動きと取り違えないように、
   * はっきり横に動かし始めたときだけにする。
   *
   * 記事は指に付いて横に動き、離したら、外へ流して操作するか、元の位置へ戻す。戻る動きでは、
   * 狭い画面なら記事の後ろに一覧を見せる（onpeek）。次・前の記事へは、外へ流したあと、
   * 次の記事を反対の側から入れる。保存の切り替えと元のサイトを開く操作では、記事を少しだけ
   * 動かして、空いたところに何をするかを出す。離したら、操作して元の位置へ戻す
   */

  /** 記事を、指で横に動かしている分（px） */
  let dragX = $state(0);
  /** 指で動かしている最中（動きを付けず、指にそのまま付いていく） */
  let dragging = $state(false);
  /** 指を離したあとの動きの最中（その間は、次のスワイプを受けない） */
  let settling = $state(false);
  /** 記事を、元の位置からずらしている */
  const moved = $derived(dragX !== 0 || settling);
  /** 記事を開いたまま行う操作を、スワイプで空いたところに出す */
  let swipeHint = $state<"star" | "open" | null>(null);

  /** 外へ流す・元に戻す時間（ミリ秒）。CSS の transition と揃える */
  const SLIDE = 220;
  /** これだけ横に動かして離したら、操作する（px） */
  const SWIPE_DISTANCE = 80;
  /** これより短くても、これより速く（px/ミリ秒）はじいたら、操作する */
  const FLICK_DISTANCE = 30;
  const FLICK_SPEED = 0.5;
  /** 記事を開いたまま行う操作では、これより先へは動かさない（px） */
  const SWIPE_HINT_REACH = 112;
  /** iPhone と iPad のホーム画面のアプリでは、左端の帯から始めた指を OS の「戻る」に任せる */
  const homeScreenApp = isAppleHomeScreenApp(navigator);

  interface Gesture {
    target: Element;
    articleId: string;
    /** 途中で設定が同期されても、出したヒントと実行する操作をそろえる */
    articleLeft: ArticleSwipe;
    articleRight: ArticleSwipe;
    startX: number;
    startY: number;
    /** 横に動かしている（true）、縦に動かしている（false）、まだ分からない（null） */
    sideways: boolean | null;
    lastX: number;
    lastTime: number;
    /** 横に動かしている速さ（px/ミリ秒。右が正） */
    speed: number;
    /** 記事の後ろに一覧を見せている */
    peeking: boolean;
  }
  let gesture: Gesture | null = null;

  /** その向き（dx が正なら右へ）のスワイプに割り当てた操作 */
  function actionFor(dx: number, current: Gesture): ArticleSwipe {
    const action = dx < 0 ? current.articleLeft : current.articleRight;
    // 一覧を持たない記事の画面には、前後の記事がない
    if (standalone && (action === "next" || action === "previous")) return "none";
    // 途中で記事が替わった場合も、スワイプを始めた記事以外のリンクを開かない
    if (
      action === "open" &&
      (link === null || articleId !== current.articleId || article?.id !== current.articleId)
    ) {
      return "none";
    }
    return action;
  }

  function startPeek(current: Gesture) {
    if (current.peeking) return;
    current.peeking = true;
    onpeek(true);
  }

  function onTouchStart(event: TouchEvent) {
    // 2 本目の指が触れた（拡大など）ときは、動かしていた記事を元に戻す
    abandon();
    const touch = event.touches[0];
    const target = event.target;
    if (
      event.touches.length !== 1 ||
      touch === undefined ||
      settling ||
      article === null ||
      !(target instanceof Element) ||
      leavesToSystemBack(touch.clientX, homeScreenApp) ||
      startsInSideScroller(target) ||
      // PDF をピンチで拡大している間は、横のスワイプで記事を移らない（docs/decisions/pdf.md の 5）
      (pdfShown && (window.visualViewport?.scale ?? 1) > 1)
    )
      return;

    const { articleLeft, articleRight } = prefs.value.swipes;
    gesture = {
      target,
      articleId: article.id,
      articleLeft,
      articleRight,
      startX: touch.clientX,
      startY: touch.clientY,
      sideways: null,
      lastX: touch.clientX,
      lastTime: event.timeStamp,
      speed: 0,
      peeking: false,
    };
    // 全文が届いて要約が外れても、その指のイベントは触れ始めた要素に届く
    target.addEventListener("touchmove", onTouchMove, { passive: false });
    target.addEventListener("touchend", onTouchEnd);
    target.addEventListener("touchcancel", abandon);
  }

  /** 横に動かしている間は、ページを縦に動かさない（そのため、受け身でない listener で受ける） */
  function onTouchMove(event: Event) {
    if (!(event instanceof TouchEvent)) return;
    const touch = event.touches[0];
    const current = gesture;
    if (current === null || touch === undefined || current.sideways === false) return;
    const dx = touch.clientX - current.startX;
    const dy = touch.clientY - current.startY;
    const action = actionFor(dx, current);
    if (current.sideways === null) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      current.sideways =
        Math.abs(dx) > Math.abs(dy) * 2 &&
        getSelection()?.isCollapsed !== false &&
        action !== "none";
      if (!current.sideways) return;
      dragging = true;
    }
    event.preventDefault();
    if (event.timeStamp > current.lastTime) {
      current.speed = (touch.clientX - current.lastX) / (event.timeStamp - current.lastTime);
      current.lastX = touch.clientX;
      current.lastTime = event.timeStamp;
    }
    if (action === "back") startPeek(current);
    swipeHint = action === "star" || action === "open" ? action : null;
    // 何も割り当てていない向きには、ほとんど動かさない（手ごたえだけ）
    dragX =
      action === "none"
        ? dx * 0.1
        : swipeHint !== null
          ? Math.max(-SWIPE_HINT_REACH, Math.min(SWIPE_HINT_REACH, dx))
          : dx;
  }

  /**
   * 本文の中の、横に動かせるところ（幅の広い表、長い行のコード）から始まった動きか。そこでの
   * 横の動きは、中身を動かすためのものなので、記事のスワイプとして扱わない
   */
  function startsInSideScroller(target: EventTarget | null): boolean {
    for (
      let element = target instanceof Element ? target : null;
      element !== null && element !== scroller;
      element = element.parentElement
    ) {
      if (element.scrollWidth <= element.clientWidth) continue;
      const overflow = getComputedStyle(element).overflowX;
      if (overflow === "auto" || overflow === "scroll") return true;
    }
    return false;
  }

  function onTouchEnd(event: Event) {
    if (!(event instanceof TouchEvent)) return;
    const touch = event.changedTouches[0];
    const current = takeGesture();
    if (current === null || touch === undefined || current.sideways === false) return;
    const dx = touch.clientX - current.startX;
    const dy = touch.clientY - current.startY;
    // 動かす途中を受け取らないまま離した（すばやくはじいた）なら、ここで向きを確かめる
    if (
      current.sideways === null &&
      (Math.abs(dx) <= Math.abs(dy) * 2 || getSelection()?.isCollapsed === false)
    ) {
      return;
    }
    const action = actionFor(dx, current);
    // 指を止めてから離したなら、はじいたことにはしない
    const speed = event.timeStamp - current.lastTime > 100 ? 0 : current.speed;
    const flick = Math.abs(dx) >= FLICK_DISTANCE && speed * Math.sign(dx) >= FLICK_SPEED;
    if (action === "none" || (Math.abs(dx) < SWIPE_DISTANCE && !flick)) {
      void settleBack(current.peeking);
      return;
    }
    if (action === "star") {
      void star(current.peeking);
      return;
    }
    if (action === "open") {
      // 新しいタブは、指を離したイベントの中で開く
      openOriginal();
      if (current.peeking) onpeek(false);
      void settleBack(false);
      return;
    }
    if (action === "back") startPeek(current);
    void complete(action, dx < 0 ? -1 : 1, current.peeking);
  }

  function takeGesture() {
    const current = gesture;
    gesture = null;
    current?.target.removeEventListener("touchmove", onTouchMove);
    current?.target.removeEventListener("touchend", onTouchEnd);
    current?.target.removeEventListener("touchcancel", abandon);
    return current;
  }

  function abandon() {
    const current = takeGesture();
    if (current?.sideways === true) void settleBack(current.peeking);
  }

  /** 記事を x まで、動きを付けて動かす。動き終わったら返る */
  function slide(x: number): Promise<void> {
    dragging = false;
    dragX = x;
    return new Promise((resolve) => setTimeout(resolve, reducedMotion() ? 0 : SLIDE));
  }

  /** 記事を x に、動きを付けずに置く（次に slide したときに、そこから動くように） */
  async function place(x: number) {
    dragging = true;
    dragX = x;
    await tick();
    // 置いた位置を、いったん描画の計算に乗せる（でないと、次の動きがここから始まらない）
    scroller?.getBoundingClientRect();
  }

  /** 足りないところで離した。元の位置に戻す */
  async function settleBack(peeking: boolean) {
    if (dragX === 0 && !peeking) {
      dragging = false;
      swipeHint = null;
      return;
    }
    settling = true;
    await slide(0);
    if (peeking) onpeek(false);
    settling = false;
    swipeHint = null;
  }

  /** 保存を切り替えるところまで動かして離した。切り替えてから、元の位置に戻す */
  async function star(peeking: boolean) {
    settling = true;
    if (peeking) onpeek(false);
    const on = article?.starredAt === null;
    void toggle("starredAt");
    showNotice(on ? "Saved に入れました。" : "Saved から外しました。");
    await slide(0);
    settling = false;
    swipeHint = null;
  }

  /** 操作するところまで動かして離した。記事を外へ流してから、操作する */
  async function complete(
    action: "back" | "next" | "previous",
    direction: 1 | -1,
    peeking: boolean,
  ) {
    settling = true;
    swipeHint = null;
    const from = articleId;
    const width = scroller?.clientWidth || window.innerWidth;
    await slide(direction * width);
    if (articleId !== from) {
      // 動いている間に、ほかの操作（ブラウザーの戻る、キーボード）で記事が替わった。
      // スワイプの操作はやめ、記事を元の位置に置く
      if (peeking) onpeek(false);
      await place(0);
    } else if (action === "back") {
      // 後ろに見せていた一覧は、Reader が、一覧に戻ったところで元に戻す
      router.openArticle(null);
      await place(0);
    } else {
      if (peeking) onpeek(false);
      await onstep(action === "next" ? 1 : -1);
      if (articleId !== from) {
        // 次の記事は、反対の側から入れる
        await place(-direction * width);
      }
      await slide(0);
    }
    settling = false;
  }

  onDestroy(takeGesture);

  /** 共有したときなどの、少しの間出す知らせ */
  let notice = $state<string | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  function showNotice(text: string) {
    clearTimeout(noticeTimer);
    notice = text;
    noticeTimer = setTimeout(() => (notice = null), 3000);
  }

  /**
   * 記事のリンクを共有する。端末の共有の窓（Web Share API）を開き、なければリンクをコピーする。
   * 渡すのは、記事のタイトルと、http ／ https だと確かめた URL だけ
   */
  export async function share() {
    if (article === null || link === null) return;
    try {
      if (typeof navigator.share === "function") {
        await navigator.share({ title: article.title ?? "", url: link });
      } else {
        await navigator.clipboard.writeText(link);
        showNotice("リンクをコピーしました。");
      }
    } catch (error) {
      // 共有の窓を閉じただけなら、何も出さない
      if (error instanceof DOMException && error.name === "AbortError") return;
      showNotice("共有できませんでした。");
    }
  }

  /** 本文が読みづらいときなどに使う補助操作 */
  let actionsOpen = $state(false);
  /** 補助操作の窓で、Download を押して、書き出す形式を選んでいる */
  let choosingFormat = $state(false);

  // 窓を閉じたら、次に開いたときは最初の操作から出す
  $effect(() => {
    if (!actionsOpen) choosingFormat = false;
  });

  /** 形式を選ぶ段に替わったら、最初の形式にフォーカスを移す（押したボタンは消える） */
  function focusFirst(node: HTMLElement) {
    node.focus();
  }

  function showContent(source: "feed" | "page") {
    actionsOpen = false;
    if (articleId === null) return;
    if (source === "feed") void loadContent(articleId, true);
    else {
      // 全文に戻したら、PDF をもう一度出してみる
      pdfFailed = null;
      pdfText = false;
      pdfLinkNote = false;
      void loadFullText(articleId);
    }
  }

  /** 全文をファイルに書き出している（画像を取っている間、ボタンを押せなくする） */
  let exporting = $state<"html" | "markdown" | null>(null);
  let exportError = $state<string | null>(null);

  /**
   * 書き出せるか。訳した本文を出していれば、それが手元にあるとき。原文の本文を出していれば（原文に
   * 切り替えたときと、本文を訳さなかった記事）、全文が手元にあるとき（docs/decisions/translation.md
   * の 3）
   */
  const canDownload = $derived(translatedBody ? translatedContent !== null : hasPageContent);

  // 形式を選んでいる途中で書き出せなくなったら（頼んだ訳文が届いて、訳した本文を待っている、など）、
  // 最初の操作に戻す。書き出している最中は、押したときの本文で書き出し終えるまで待つ
  $effect(() => {
    if (!canDownload && exporting === null) untrack(() => (choosingFormat = false));
  });

  /**
   * 手元の本文を、HTML か Markdown の 1 つのファイルにしてダウンロードさせる。出している方を書き
   * 出す：タイトルは見出しと同じ（訳文を出していれば訳したタイトル）、本文は、訳した本文を出して
   * いればそれ、そうでなければ（原文、本文を訳さなかった記事）全文。フィードの本文を出しているとき
   * も、書き出すのは全文。書き出しの部品は、使うときだけ読む（最初の JS に入れない）
   */
  async function download(format: "html" | "markdown") {
    const current = article;
    if (current === null || exporting !== null) return;
    // 押したときに出している方（訳文か原文）を書き出す
    const title = heading;
    const translatedNodes = translatedBody ? (translatedContent?.nodes ?? null) : null;
    if (translatedBody && translatedNodes === null) return;
    exporting = format;
    exportError = null;
    try {
      let nodes: ArticleContent["nodes"];
      if (translatedNodes !== null) {
        nodes = translatedNodes;
      } else {
        const page = await reader.client.getArticleContent(current.id, "page");
        if (page.status !== "ready") {
          exportError = "全文が手元にないため、書き出せませんでした。";
          return;
        }
        nodes = page.content.nodes;
      }
      const [{ exportArticle, fetchImageAsDataUrl }, { downloadText }] = await Promise.all([
        import("@sendo-reader/core/export"),
        import("../lib/download"),
      ]);
      const file = await exportArticle(
        {
          title,
          url: current.url,
          feedTitle: reader.feedTitle(current.feedId),
          author: current.author,
          publishedAt: current.publishedAt,
        },
        nodes,
        format,
        (src) => fetchImageAsDataUrl(src),
      );
      if (articleId !== current.id) return;
      downloadText(file.name, file.type, file.text);
      actionsOpen = false;
    } catch {
      exportError = "書き出せませんでした。";
    } finally {
      exporting = null;
    }
  }

  /** 書き込みに失敗したときの知らせ */
  let saveError = $state<string | null>(null);

  /** 記事の URL は、http ／ https のものだけをリンクにする（記事のデータは信頼できない） */
  const link = $derived(article === null ? null : toSafeHttpUrl(article.url));
  // 元の言語と翻訳の状態の枠。Translated なら、訳したモデルと思考量の枠を足す（docs/decisions/translation.md
  // の 1）。出している本文ではなく、届いた翻訳（手元の DB）から出す
  const translation = $derived(
    article === null ? null : articleTranslationLabel(article.translation),
  );
  // 訳せなかった理由の文（決定の 1）。頼んだ印のある間は、状態が translating なので出さない
  const failureText = $derived(
    article === null ? null : translationFailureText(article.translation),
  );

  const feedHref = $derived(
    article === null ? "/" : viewHref({ kind: "feed", id: article.feedId }),
  );

  /**
   * 要約を出すか。本文が出せる間は出さない。本文のある記事で、手元を確かめている間（すぐ終わる）も
   * 出さない（要約が一瞬出て、本文に替わらないように）
   */
  const showSummary = $derived(
    contentState !== "ready" && !(contentState === "checking" && article?.hasContent === true),
  );

  /** 要約は、空行で段落に分けて出す（HTML としては出さない） */
  const toParagraphs = (summary: string | null | undefined) =>
    (summary ?? "")
      .split(/\n\s*\n/)
      .map((text) => text.trim())
      .filter((text) => text !== "");
  const paragraphs = $derived(toParagraphs(article?.summary));
  /** 訳した本文を待つ間に出す、訳した要約（なければ原文の要約） */
  const translatedParagraphs = $derived(
    toParagraphs(openedTranslation?.summary ?? article?.summary),
  );
</script>

<svelte:document onvisibilitychange={() => (visible = document.visibilityState === "visible")} />

<article
  class="article-view"
  class:scope-checking={scopeChecking && articleId !== null}
  inert={scopeChecking && articleId !== null}
  aria-live="polite"
  bind:this={scroller}
  ontouchstart={onTouchStart}
  class:moved
  class:dragging
  class:swipe-in-place={swipeHint !== null}
  style:--drag={`${dragX}px`}
>
  {#if article !== null}
    {#if swipeHint !== null}
      <div
        class="swipe-hint"
        class:armed={Math.abs(dragX) >= SWIPE_DISTANCE}
        class:end={dragX < 0}
        style:opacity={Math.min(1, Math.abs(dragX) / SWIPE_DISTANCE)}
        aria-hidden="true"
      >
        <span>
          {#if swipeHint === "open"}
            <Icon name="external" />
            Open original
          {:else}
            <Icon name="bookmark" filled={article.starredAt === null} />
            {article.starredAt === null ? "Save" : "Unsave"}
          {/if}
        </span>
      </div>
    {/if}
    <div class="toolbar" bind:offsetHeight={toolbarHeight}>
      <button
        type="button"
        class="icon-button back"
        aria-label="Back"
        title="Back (Esc)"
        onclick={() => router.openArticle(null)}
      >
        <Icon name="arrowLeft" />
      </button>
      <button
        type="button"
        class="icon-button close"
        aria-label="Close"
        title="Close (Esc)"
        onclick={() => router.openArticle(null)}
      >
        <Icon name="close" />
      </button>
      {#if !standalone}
        <button
          type="button"
          class="icon-button"
          aria-label="Previous"
          title="Previous (k)"
          onclick={() => onstep(-1)}
        >
          <Icon name="arrowUp" />
        </button>
        <button
          type="button"
          class="icon-button"
          aria-label="Next"
          title="Next (j)"
          onclick={() => onstep(1)}
        >
          <Icon name="arrowDown" />
        </button>
      {/if}
      <span class="spacer"
        >{#if saveError !== null}
          <span class="error" role="alert">{saveError}</span>
        {:else if notice !== null}
          <span class="notice" role="status">{notice}</span>
        {/if}</span
      >
      <button
        type="button"
        class="icon-button save"
        aria-pressed={article.starredAt !== null}
        aria-label={article.starredAt === null ? "Save" : "Unsave"}
        title={article.starredAt === null ? "Save (s)" : "Unsave (s)"}
        onclick={() => toggle("starredAt")}
      >
        <Icon name="bookmark" filled={article.starredAt !== null} />
      </button>
      {#if link !== null}
        <button type="button" class="icon-button" aria-label="Share" title="Share" onclick={share}>
          <Icon name="share" />
        </button>
      {/if}
      <!-- リンクや全文がなくても、翻訳の切り替えやサイドバーを開く操作があれば出す -->
      {#if link !== null || hasPageContent || openedTranslation !== null || workspaceMenuAvailable}
        <button
          type="button"
          class="icon-button"
          aria-label="More actions"
          title="More actions"
          aria-haspopup="dialog"
          aria-expanded={actionsOpen}
          onclick={() => (actionsOpen = true)}
        >
          <Icon name="more" />
        </button>
      {/if}
    </div>

    {#key articleId}
      <div class="content" class:fade-in={fadeIn} tabindex="-1" bind:this={contentElement}>
        <header>
          <p class="meta">
            <a class="feed" href={feedHref} onclick={(e) => handleLink(e, feedHref)}>
              {reader.feedTitle(article.feedId)}
            </a>
          </p>
          <h1>
            {#if link !== null}
              <a
                class="original-title"
                href={link}
                target="_blank"
                rel="noopener noreferrer"
                title="Open original (v)"
              >
                {heading ?? "(Untitled)"}
                <Icon name="external" />
              </a>
            {:else}
              {heading ?? "(Untitled)"}
            {/if}
          </h1>
          <p class="meta">
            <time datetime={new Date(article.publishedAt).toISOString()}>
              {formatDateTime(article.publishedAt)}
            </time>
            {#if article.author !== null}
              <span>・ {article.author}</span>
            {/if}
            {#if translation !== null}
              <!-- 枠で分かれるので、区切りの「・」は付けない。入りきらなければ、ラベルごと次の行に送る -->
              <TranslationLabel chips={translation} />
            {/if}
            {#if canTranslate}
              <!-- 訳文のない記事を、押したときだけ訳してもらう（ラベルのすぐ横。決定の 4） -->
              <button
                type="button"
                class="translate"
                disabled={translating || !online}
                title={online ? "Translate (t)" : "オフラインのときは訳してもらえません"}
                onclick={translate}
              >
                Translate
              </button>
            {/if}
          </p>
          {#if allTags.length > 0}
            <!-- 付いているタグと、タグの窓を開くボタン。タグがなければ何も出さない（決定の 5） -->
            <div class="tags-row">
              {#if articleTags.length > 0}
                <ul class="tags" aria-label="Tags">
                  {#each articleTags as tag (tag.tagId)}
                    <li>
                      <span>{tag.name}</span>
                      <button
                        type="button"
                        class="remove-tag"
                        aria-label={`Remove ${tag.name}`}
                        title="Remove tag"
                        onclick={() => changeTag(tag.tagId, "off")}
                      >
                        <Icon name="close" />
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
              <button
                type="button"
                class="icon-button edit-tags"
                aria-label="Edit tags"
                title="Edit tags"
                aria-haspopup="dialog"
                aria-expanded={tagsOpen}
                onclick={() => (tagsOpen = true)}
              >
                <Icon name="tag" />
              </button>
            </div>
          {/if}
          {#if translateError !== null}
            <p class="content-note" role="alert">{translateError}</p>
          {:else if article.translationRequest === "failed" && !translating && failureText === null}
            <!-- 訳し直しの失敗では、もとの訳文（translated）に戻っている。その場の翻訳で理由が
              届いていれば、下の理由の文だけを出す（決定の 6。同じことを 2 つ出さない） -->
            <p class="content-note" role="alert">
              {article.translation?.status === "translated"
                ? RETRANSLATION_FAILED
                : TRANSLATION_FAILED}
            </p>
          {/if}
          {#if failureText !== null}
            <!-- 訳せなかった理由（決定の 1）。この端末で頼んで訳せなかったときは、知らせる -->
            <p
              class="content-note translation-failure"
              role={article.translationRequest === "failed" ? "alert" : null}
            >
              {failureText}
            </p>
          {/if}
        </header>
        {#if translatedBody}
          <!-- 訳した本文。取っている間と手元にないときは、訳した要約を出す（決定の 3） -->
          {#if translatedContent !== null}
            <ArticleBody nodes={translatedContent.nodes} />
          {:else if translatedState !== "checking"}
            {#each translatedParagraphs as text, index (index)}
              <p class="summary">{text}</p>
            {/each}
            {#if translatedState === "unavailable"}
              <p class="content-note" role="status">訳した本文は、sendo につながったら読めます。</p>
            {/if}
          {/if}
        {:else}
          {#if pageLoading}
            <p class="content-note" role="status">全文を取得しています…</p>
          {:else if pageNote !== null}
            <p class="content-note" role="status">{pageNote}</p>
          {:else if pdfShown && !pdfReady}
            <p class="content-note" role="status">PDF を読み込んでいます…</p>
          {/if}
          {#if pdfLinkNote && link !== null}
            <p class="content-note" role="status">
              PDF を表示できませんでした。<a
                class="original-link"
                href={link}
                target="_blank"
                rel="noopener noreferrer"
                >元の記事</a
              >で読めます。
            </p>
          {/if}
          {#if pdfShown}
            {#if PdfComponent !== null && pdfBytes !== null}
              <PdfComponent
                bind:this={pdfView}
                data={pdfBytes}
                onready={() => (pdfReady = true)}
                onfail={() => {
                  pdfReady = false;
                  pdfFailed = "other";
                }}
              />
            {/if}
          {:else if content !== null}
            <ArticleBody nodes={content.nodes} />
          {:else if showSummary}
            {#each paragraphs as text, index (index)}
              <p class="summary">{text}</p>
            {/each}
            {#if contentState === "unavailable" && !pageLoading && pageNote === null}
              <p class="content-note" role="status">
                この記事には本文があります。sendo につながったら読めます。
              </p>
            {/if}
          {/if}
        {/if}
      </div>
    {/key}
  {:else if missing}
    <div class="placeholder">
      <p role="status">
        {syncingFor === articleId ? "記事を同期しています…" : "この記事は手元にありません。"}
      </p>
    </div>
  {:else}
    <div class="placeholder">
      <Icon name="inbox" />
      <p>記事を選んでください。</p>
      <p class="hint"><kbd>j</kbd> <kbd>k</kbd> で次・前の記事、<kbd>?</kbd> で操作の一覧</p>
    </div>
  {/if}
</article>

<Dialog bind:open={actionsOpen} title="Article actions">
  <div class="content-actions">
    {#if openedTranslation !== null && !choosingFormat}
      <!-- 何語で読むかの切り替え。原文の中のどの本文を出すか（全文、フィード本文）とは別 -->
      <button type="button" onclick={toggleTranslation}>
        {showOriginal ? "Show translation" : "Show original text"}
      </button>
    {/if}
    {#if canRetranslate && !choosingFormat}
      <!-- まれで費用のかかる操作なので、More actions に置き、確かめてから頼む（決定の 5） -->
      <button
        type="button"
        disabled={translating || !online}
        title={online ? undefined : "オフラインのときは訳し直してもらえません"}
        onclick={() => {
          actionsOpen = false;
          retranslateConfirmOpen = true;
        }}
      >
        Retranslate (High quality)
      </button>
    {/if}
    {#if !translatedBody &&
      !choosingFormat &&
      content?.pdf === true &&
      content.nodes.length > 0 &&
      pdfFailed === null}
      <!-- PDF と、sendo が PDF から抜いた文字の切り替え（文字を選んでコピーするとき。docs/decisions/pdf.md の 1） -->
      <button type="button" onclick={togglePdfText}>{pdfText ? "Show PDF" : "Show text"}</button>
    {/if}
    {#if choosingFormat}
      <!-- Download を押したあと、書き出す形式を選ぶ（やり方の違いは、押したあとに選ぶ。ui.md の 8） -->
      <button
        type="button"
        disabled={exporting !== null}
        onclick={() => download("html")}
        use:focusFirst
      >
        {exporting === "html" ? "Downloading…" : "HTML"}
      </button>
      <button type="button" disabled={exporting !== null} onclick={() => download("markdown")}>
        {exporting === "markdown" ? "Downloading…" : "Markdown"}
      </button>
      <button
        type="button"
        class="link"
        disabled={exporting !== null}
        onclick={() => {
          choosingFormat = false;
          exportError = null;
        }}
      >
        Back
      </button>
    {:else if translatedBody}
      <!-- 訳文を出している間は、原文の中のどの本文を出すかを選ばせない（決定の 3） -->
    {:else if content?.source === "page" || pageLoading}
      <button type="button" onclick={() => showContent("feed")}>Show feed content</button>
    {:else if link !== null}
      <!-- 全文は元のページから抜くので、リンクにできる URL のない記事では出さない -->
      <button
        type="button"
        disabled={contentState === "checking" || contentState === "loading"}
        onclick={() => showContent("page")}
      >
        {pageNote === null ? "Show full text" : "Retry full text"}
      </button>
    {/if}
    {#if canDownload && !choosingFormat}
      <button type="button" onclick={() => (choosingFormat = true)}>Download</button>
    {/if}
    {#if workspaceMenuAvailable && !choosingFormat}
      <button
        type="button"
        onclick={() => {
          actionsOpen = false;
          onmenu();
        }}
      >
        Open sidebar
      </button>
    {/if}
    {#if exportError !== null}
      <p class="error" role="alert">{exportError}</p>
    {/if}
  </div>
</Dialog>

<Dialog bind:open={tagsOpen} title="Tags">
  <!-- 付いていないタグを付ける、手直しを取り消して自動に戻す。外すのは見出しの下のタグでする
    （同じ操作を 2 か所に出さない。決定の 5） -->
  <ul class="tag-choices">
    {#each allTags as tag (tag.tagId)}
      <li>
        <span class="tag-name">{tag.name}</span>
        {#if !tag.attached}
          <button
            type="button"
            aria-label={`Add ${tag.name}`}
            onclick={() => changeTag(tag.tagId, "on")}
          >
            Add
          </button>
        {/if}
        {#if tag.manual}
          <button
            type="button"
            class="link"
            aria-label={`Reset ${tag.name} to auto`}
            onclick={() => changeTag(tag.tagId, "auto")}
          >
            Reset to auto
          </button>
        {/if}
      </li>
    {/each}
  </ul>
</Dialog>

<Dialog bind:open={retranslateConfirmOpen} title="Retranslate (High quality)">
  <p class="confirm">
    品質を優先するモデルで訳し直します。訳し直した訳文は、この記事と、同じ元記事のほかの記事を読むすべての人の訳文を置き換えます。訳し直せるのは
    1 回だけです。
  </p>
  <div class="choices">
    <button
      type="button"
      class="primary"
      disabled={!canRetranslate || translating || !online}
      onclick={retranslate}
    >
      Retranslate
    </button>
    <button type="button" class="link" onclick={() => (retranslateConfirmOpen = false)}>
      Cancel
    </button>
  </div>
</Dialog>

<style>
  .scope-checking {
    visibility: hidden;
  }

  .confirm {
    margin: 0 0 1.25rem;
  }

  .choices {
    display: grid;
    gap: 0.5rem;
  }

  .choices button {
    padding-block: 0.6rem;
  }

  .choices .link {
    justify-self: center;
    padding-block: 0.25rem;
  }

  .content-actions {
    display: grid;
  }

  .content-actions button {
    padding-block: 0.6rem;
  }

  .content-actions .link {
    justify-self: center;
    padding-block: 0.25rem;
  }

  .article-view {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-x: hidden;
    overflow-y: auto;
    background: var(--background);
  }

  /*
   * 指で横にスワイプしている間と、離したあとに外へ流す・元に戻す間。広い画面では、欄の中で
   * 中身を動かす（欄の外にははみ出さない）
   */
  .article-view.moved > :not(dialog, .swipe-hint) {
    transform: translateX(var(--drag));
    transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  .article-view.dragging > :not(dialog, .swipe-hint) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .article-view.moved > :not(dialog, .swipe-hint) {
      transition: none;
    }
  }

  /*
   * 記事を開いたまま行う操作の印。動かない場所（欄の縦の真ん中あたり）に置き、
   * 記事が動いて空いたところの真ん中に出す
   */
  .swipe-hint {
    position: sticky;
    top: 0;
    flex: none;
    height: 0;
  }

  .swipe-hint > span {
    position: absolute;
    top: 35vh;
    left: calc(var(--drag) / 2);
    display: grid;
    justify-items: center;
    gap: 0.25rem;
    color: var(--muted);
    font-size: 0.8125rem;
    font-weight: 600;
    white-space: nowrap;
    transform: translateX(-50%);
  }

  .swipe-hint.end > span {
    left: auto;
    right: calc(var(--drag) / -2);
    transform: translateX(50%);
  }

  .swipe-hint.armed > span {
    color: var(--accent);
  }

  .toolbar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 0.125rem;
    min-height: 3.25rem;
    padding: 0.5rem;
    border-bottom: 1px solid var(--border);
    background: var(--background);
  }

  /* 記事の欄が狭いとき（3 カラムで文字を大きくした、など）は、ボタンが縮んで収まる */
  .toolbar > :global(.icon-button) {
    flex: 0 1 auto;
    min-width: 0;
  }

  .spacer {
    flex: 1;
    min-width: 0;
    padding: 0 0.5rem;
    text-align: end;
  }

  .save[aria-pressed="true"] {
    color: var(--accent);
  }

  .notice {
    color: var(--muted);
    font-size: 0.875rem;
  }

  .content.fade-in {
    animation: content-in 0.16s ease-out;
  }

  @keyframes content-in {
    from {
      opacity: 0;
      transform: translateY(0.375rem);
    }
  }

  /* フォーカスを戻すための受け皿（tabindex="-1"。Tab では止まらない）。枠は出さない */
  .content:focus {
    outline: none;
  }

  .content {
    width: 100%;
    max-width: 44rem;
    margin: 0 auto;
    padding: 1.75rem 1.5rem calc(4rem + env(safe-area-inset-bottom, 0px));
  }

  h1 {
    margin: 0.375rem 0 0.5rem;
    font-size: 1.625rem;
    line-height: 1.4;
    letter-spacing: 0.01em;
    overflow-wrap: anywhere;
  }

  .meta {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }

  /* 記事に付いているタグ。名前は文字のまま出す（利用者が付けた名前でも、HTML として扱わない） */
  .tags-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.375rem;
    margin-top: 0.5rem;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .tags li {
    display: inline-flex;
    align-items: center;
    gap: 0.125rem;
    min-width: 0;
    padding: 0.0625rem 0.125rem 0.0625rem 0.5rem;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    color: var(--muted);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }

  /* 押せる大きさは 24px 以上にする */
  .remove-tag {
    display: inline-grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: none;
    color: var(--faint);
    cursor: pointer;
  }

  .remove-tag:hover {
    background: var(--hover);
    color: var(--text);
  }

  .remove-tag :global(svg) {
    width: 0.75rem;
    height: 0.75rem;
  }

  .edit-tags :global(svg) {
    width: 1rem;
    height: 1rem;
  }

  .tag-choices {
    display: grid;
    gap: 0.25rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .tag-choices li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.25rem;
  }

  .tag-name {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .feed {
    color: var(--accent);
    font-weight: 600;
    text-decoration: none;
  }

  .feed:hover {
    text-decoration: underline;
  }

  header {
    margin-bottom: 1.5rem;
    padding-bottom: 1.25rem;
    border-bottom: 1px solid var(--border);
  }

  .summary {
    margin: 0 0 1.25em;
    font-size: 1.0625rem;
    line-height: 1.9;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .content-note {
    margin: 0 0 1.25em;
    color: var(--muted);
    font-size: 0.875rem;
  }

  /* Translate はラベルの横に、メタと同じ大きさの文字で出す（決定の 4） */
  .translate {
    margin-left: 0.375rem;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    cursor: pointer;
  }

  .translate:disabled {
    color: var(--faint);
    cursor: default;
  }

  .original-title {
    color: inherit;
    text-decoration: none;
  }

  .original-title:hover {
    text-decoration: underline;
  }

  .original-title :global(.icon) {
    display: inline;
    width: 0.65em;
    height: 0.65em;
    color: var(--muted);
  }

  .placeholder {
    display: grid;
    justify-items: center;
    gap: 0.5rem;
    margin: auto;
    padding: 2rem;
    color: var(--muted);
    text-align: center;
  }

  .placeholder :global(.icon) {
    width: 3rem;
    height: 3rem;
    color: var(--border-strong);
  }

  .placeholder p {
    margin: 0;
  }

  .hint {
    font-size: 0.8125rem;
    color: var(--faint);
  }

  .error {
    color: var(--danger);
    font-size: 0.875rem;
  }

  .back {
    display: none;
  }

  @media (max-width: 56rem) {
    /*
     * ページ全体を動かす（docs/decisions/ui.md の 6）。中身が短くても、記事の操作が画面の下に
     * 来るように、画面の高さまでは伸ばす
     */
    .article-view {
      min-height: 100dvh;
      overflow: visible;
      /* 一覧から開いたとき（出ていなかった記事の画面が出たとき）に、右から入れる */
      animation: article-in 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
    }

    @keyframes article-in {
      from {
        opacity: 0;
        transform: translateX(12%);
      }
    }

    /*
     * 狭い画面では、記事をまるごと動かす（戻る動きでは、後ろに一覧が見える）。
     * 横にはみ出した分は、Reader が切り取る。記事を開いたまま行う操作では、広い画面と同じく中身を動かす
     * （記事の画面は動かさず、空いたところに印を出す）
     */
    .article-view.moved:not(.swipe-in-place) > :not(dialog) {
      transform: none;
      transition: none;
    }

    .article-view.moved:not(.swipe-in-place) {
      box-shadow: var(--shadow);
      transform: translateX(var(--drag));
      transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
    }

    .article-view.dragging {
      transition: none;
    }

    .back {
      display: inline-grid;
    }

    /* 狭い画面では、操作を親指の届く下に置く */
    .toolbar {
      order: 2;
      top: auto;
      bottom: 0;
      justify-content: space-between;
      margin-top: auto;
      padding: 0.375rem 0.75rem calc(0.375rem + env(safe-area-inset-bottom, 0px));
      border-top: 1px solid var(--border);
      border-bottom: 0;
    }

    .spacer:empty {
      display: none;
    }

    /* ボタンは幅を分け合う。文字を大きくしても、狭い画面からはみ出さない */
    .toolbar {
      gap: 0;
    }

    .toolbar > :global(.icon-button) {
      flex: 1 1 0;
      width: auto;
      min-width: 0;
      max-width: 3.5rem;
    }

    .close,
    .hint {
      display: none;
    }

    /* 知らせは、下のバーの上に浮かせる */
    .spacer {
      position: absolute;
      right: 0;
      bottom: 100%;
      left: 0;
      padding: 0.375rem 1rem;
      background: var(--background);
      text-align: center;
    }

    .content {
      padding-inline: 1.125rem;
    }

    h1 {
      font-size: 1.375rem;
    }
  }

  @media (max-width: 56rem) and (prefers-reduced-motion: reduce) {
    .article-view,
    .article-view.moved {
      transition: none;
      animation: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .content.fade-in {
      animation: none;
    }
  }
</style>
