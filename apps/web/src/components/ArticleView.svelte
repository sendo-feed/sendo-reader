<script lang="ts">
  import { type Article, createArticlePdfApi, toSafeHttpUrl } from "@sendo-reader/core";
  import { onDestroy, untrack } from "svelte";
  import { watchedFetch } from "../lib/app/api-version-notice.svelte";
  import { isAppleHomeScreenApp } from "../lib/app/home-screen-app";
  import { sendoUser } from "../lib/app/sendo-user";
  import { ArticleContentController } from "../lib/article/article-content.svelte";
  import { ArticleExport, type ExportFormat } from "../lib/article/article-export.svelte";
  import { ArticlePdf } from "../lib/article/article-pdf.svelte";
  import { ReadingPosition } from "../lib/article/article-position.svelte";
  import { ArticleSwipeController } from "../lib/article/article-swipe.svelte";
  import { ArticleTags } from "../lib/article/article-tags.svelte";
  import { ArticleTranslation } from "../lib/article/article-translation.svelte";
  import { ArticleViewing } from "../lib/article/article-viewing.svelte";
  import { OpenArticle } from "../lib/article/open-article";
  import { useReader } from "../lib/context";
  import { ArticleEmbeds } from "../lib/embeds/article-embeds.svelte";
  import { embedOriginFromPage } from "../lib/embeds/embed-origin";
  import { EmbedPlayers, setEmbedPlayers } from "../lib/embeds/embed-players.svelte";
  import { setXPostLoader, XPostLoader } from "../lib/embeds/x-post.svelte";
  import type { XPostSize } from "../lib/embeds/x-post-size";
  import { layout, reducedMotion, scrollTopOf, scrollToTop } from "../lib/layout.svelte";
  import type { ArticleListState } from "../lib/list/list.svelte";
  import { prefs } from "../lib/prefs.svelte";
  import { router } from "../lib/router.svelte";
  import { syncNow } from "../lib/sync";
  import ArticleActions from "./article/ArticleActions.svelte";
  import ArticleContent from "./article/ArticleContent.svelte";
  import ArticleHeader from "./article/ArticleHeader.svelte";
  import ArticleSwipeHint from "./article/ArticleSwipeHint.svelte";
  import ArticleTagsDialog from "./article/ArticleTagsDialog.svelte";
  import ArticleToolbar from "./article/ArticleToolbar.svelte";
  import RetranslateDialog from "./article/RetranslateDialog.svelte";
  import Icon from "./Icon.svelte";
  import type PdfView from "./PdfView.svelte";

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
    layout.pageScroll && (reader.workspacesSynced || reader.workspaceIds !== undefined),
  );
  let article = $state<Article | null>(null);
  /** 読み直しと既読・スターの切り替え（古い読み直しの結果で、切り替えた表示を戻さない。#583） */
  const opened = new OpenArticle(reader, () => list, {
    get: () => article,
    set: (next) => (article = next),
  });
  let missing = $state(false);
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
   * 本文の中の YouTube の動画と Speaker Deck のスライドを、押してから出す（docs/decisions/embeds.md の
   * 8〜11、13〜16）。同時に出すプレイヤーは、合わせて 1 つ。隔離フレームのオリジンが未設定でも作る
   * （サムネイルや表紙と、サービスで開くリンクを出す。押すボタンは出さない）。X の投稿の読者の設定
   * （reader.xPosts）は、YouTube にも Speaker Deck にも効かない
   */
  const embeds = new EmbedPlayers(embedOrigin);
  setEmbedPlayers(embeds);
  // 表示範囲、読者の設定、読書位置を渡し、ウィジェットからフォーカスを戻す（../lib/embeds/article-embeds.svelte.ts）
  new ArticleEmbeds(xPosts, embeds, {
    pageScroll: () => layout.pageScroll,
    scroller: () => scroller,
    toolbarHeight: () => toolbarHeight,
    content: () => contentElement,
    xPostsEnabled: () => prefs.value.xPosts,
    positioned: () => position.positioned,
  }).connect();

  async function load(id: string) {
    const found = await opened.read(id, reader.workspaceIds);
    if (id !== articleId || found === undefined) return;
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
      await syncNow(reader);
    } catch {
      // 届かなくても、手元にあるかを読み直して決める
    }
    if (id !== articleId) return;
    await load(id);
    if (syncingFor === id) syncingFor = null;
  }

  /**
   * 原文の本文と全文、PDF の記事の PDF（../lib/article/article-content.svelte.ts、../lib/article/article-pdf.svelte.ts）。
   * PDF は、PDF.js と一緒に、出すときだけ読み込む（PdfView）
   */
  const pdfApi = createArticlePdfApi({ baseUrl: "/api/v1", fetch: watchedFetch, ...sendoUser });
  const original = new ArticleContentController(
    reader,
    new ArticlePdf<typeof PdfView>({
      fetch: (id, signal) => pdfApi.fetch(id, signal),
      loadView: () => import("./PdfView.svelte").then((module) => module.default),
    }),
    {
      articleId: () => articleId,
      hasLink: () => link !== null,
      translatedBody: () => translation.body,
      online: () => online,
    },
  );
  // テスト（test/article-content-effects.svelte.ts）は、この部品と同じ effect の順でつなぐ。ここの
  // effect（connect、つながったときの取り直し、記事を替える、原文の本文を取り始める）を足すか
  // 並べ替えたら、そちらも直す
  original.connect();
  onDestroy(() => original.destroy());
  let pdfView = $state<ReturnType<typeof PdfView>>();

  /** 線の y（読書位置を測る、画面の上の位置）。狭い画面はページの上、広い画面は欄の上 */
  const referenceTop = () => (layout.pageScroll ? 0 : (scroller?.getBoundingClientRect().top ?? 0));

  /** オフラインのときは翻訳を頼めない（sendo に届かないとできない操作。docs/decisions/translation.md の 6） */
  let online = $state(navigator.onLine);

  /** つながったら、取れなかった本文・自動で取れなかった全文を取り直してから、つながったことを出す */
  $effect(() => {
    const update = () => {
      online = navigator.onLine;
    };
    const reconnected = () => {
      if (articleId !== null) {
        // 原文を出している間も取り直す（訳文に戻したときに、取れなかったままにしない）
        translation.reconnected();
        original.reconnected();
      }
      update();
    };
    window.addEventListener("online", reconnected);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", reconnected);
      window.removeEventListener("offline", update);
    };
  });

  /**
   * 開いたときに一度だけ、未読なら既読にする。表示が間に合わないうちに次の記事へ移っても
   * （j を続けて押したとき）、通り過ぎた記事を既読にする。開いている間に未読に戻したら
   * （m）、そのままにする（記事が替わるまで、もう呼ばない）
   */
  async function markOnOpen(id: string) {
    const found = list.find(id) ?? (await opened.lookup(id, reader.workspaceIds));
    if (found === null) {
      if (id === articleId) unmarkedFor = id;
      return;
    }
    // 書けなかったら、開く前の表示に戻して投げる
    await opened.markOnOpen(found);
  }

  /**
   * 記事を替えたとき（次・前の記事、広い画面で一覧から選んだとき）に、中身を短く浮かび上がらせる。
   * 狭い画面で一覧から開いたときは、記事の画面ごと入れる（CSS）ので、ここでは動かさない。
   * スワイプで替えたときは、横から入れるので、これも動かさない
   */
  let fadeIn = $state(false);
  let shownId: string | null = null;

  $effect(() => {
    const id = articleId;
    untrack(() => {
      // 本文が入れ替わると、古い本文に触れた指の touchend は届かない
      if (id !== shownId) swipe.abandon();
      fadeIn = id !== null && !swipe.settling && (shownId !== null || !layout.pageScroll);
      shownId = id;
      saveError = null;
      actionsOpen = false;
      exporter.open();
      original.open(id);
      xPosts?.reset();
      translation.open();
      tags.open();
      syncingFor = null;
      syncRequestedFor = null;
      unmarkedFor = null;
      if (id === null) {
        position.open(null, null);
        article = null;
        missing = false;
      } else {
        // 一覧にある記事は、手元の DB を待たずにすぐ出す（そのあと読み直す）
        const listed = list.find(id);
        if (listed !== null) {
          article = listed;
          missing = false;
        }
        // 記事は先頭から出す。読み込み直したときや、戻る・進むで来たときは、本文が出てから、前に見ていた
        // 位置に戻す（../lib/article/article-position.svelte.ts）
        const entered = router.takeArticle(id);
        position.open(id, entered);
        // 読み込み直したときや、戻る・進むで来たときは、前に出していた方（訳文か原文）に戻す
        translation.showOriginal = entered?.original === true;
        // 前に出した X の投稿の大きさ。位置を戻す前に、その高さの枠を取る（embeds.md の 5）
        xPosts?.restore(entered?.xPosts ?? []);
        // 書けなかったら、開く前の表示に戻し、手元の DB の状態を読み直す
        markOnOpen(id).catch(() => void list.refreshAfterFailure());
        void load(id);
        // 本文は、訳文があるかが決まってから取る（訳文があれば、原文より先に訳した本文を取る）
      }
    });
  });

  /** 出す本文を確かめている間・取っている間（高さが決まらない） */
  const bodyPending = () =>
    translation.body
      ? translation.content.state === "checking" || translation.content.state === "loading"
      : original.pending;

  /**
   * 記事の閲覧（docs/decisions/activity.md。../lib/article/article-viewing.svelte.ts）。見えている記事の画面に記事を
   * 出している間を閲覧にし、どこまで読んだかと、開いたリンクを積む
   */
  const viewing = new ArticleViewing(reader, {
    articleId: () => articleId,
    shownId: () => article?.id ?? null,
    scopeChecking: () => scopeChecking,
    content: () => contentElement,
    scroller: () => scroller,
    pending: bodyPending,
    pdfShown: () => original.pdfShown,
    // 本文を出している間は、要約（記事の行から作るので、記事を読み直すたびに替わる）に頼らない。かたまりが
    // 多い本文で、既読やスターのたびに見張り直さないため
    body: () =>
      (translation.body ? translation.content.content !== null : original.content !== null)
        ? [original.content, translation.content.content]
        : [paragraphs, translatedParagraphs],
  });
  viewing.connect();

  /**
   * 翻訳（../lib/article/article-translation.svelte.ts。docs/decisions/translation.md）。開いたときの訳文と訳した
   * 本文、その場の翻訳と訳し直し、訳文と原文の切り替え
   */
  const translation = new ArticleTranslation(reader, {
    articleId: () => articleId,
    article: () => article,
    online: () => online,
    originalNeeded: (id) => void original.load(id),
    viewChanged: () => onviewchange(),
  });
  // 出す訳文を決める effect は、記事を替える effect のあと、読書位置を戻す effect の前に作る。テスト
  // （test/article-view-controllers.svelte.ts）は、この部品と同じ順でつなぐ。記事を替える effect の中の
  // translation、tags の扱いか、この connect とタグの connect の位置を変えたら、そちらも直す
  translation.connect();

  /**
   * 訳文と原文を切り替える（More actions と t）。訳文がなく Translate を出している記事では、
   * Translate と同じ（docs/decisions/translation.md の 7）
   */
  export function toggleTranslation(): void {
    if (translation.toggle()) actionsOpen = false;
  }

  /** 原文を出しているか。位置と一緒に、履歴の項目に覚える */
  export function showingOriginal(): boolean {
    return translation.showingOriginal();
  }

  /**
   * 読書位置（../lib/article/article-position.svelte.ts）。本文の高さが決まったら、前に見ていた位置に戻す。
   * 本文を確かめている間・取っている間は、高さが決まらないので待つ（取れなかったら、要約で戻す）。
   * PDF は、ページの枠ができるまで待つ（出せなければ、落とした本文で戻す）。見出しの下のタグも高さに
   * 効くので、読み終えるまで待つ
   */
  const position = new ReadingPosition({
    articleId: () => articleId,
    settled: () =>
      article !== null && translation.decided(articleId) && tags.ready(articleId) && !bodyPending(),
    pdfShown: () => original.pdfShown,
    pdfReady: () => original.pdf.ready,
    scrollTop: () => scrollTopOf(scroller),
    scrollTo: (top) => scrollToTop(scroller, top),
    pdfPosition: () => pdfView?.position(referenceTop()) ?? null,
    pdfDistance: (pdf) => pdfView?.distanceTo(pdf, referenceTop()) ?? null,
  });
  position.connect();

  /** PDF を出していれば、読書位置（何ページ目かと、その中の割合。決定の 8）。位置と一緒に履歴に覚える */
  export function pdfPosition(): { page: number; offset: number } | null {
    return position.pdfPosition();
  }

  /** いま見ている位置（px） */
  export function scrollTop(): number {
    return position.scrollTop();
  }

  /** 出した X の投稿の大きさ。位置と一緒に、履歴の項目に覚える（embeds.md の 5） */
  export function xPostSizes(): XPostSize[] {
    return xPosts?.sizes() ?? [];
  }

  $effect(() => {
    void reader.articlesVersion;
    void list.writeFailures;
    untrack(() => {
      if (articleId !== null) void load(articleId);
    });
  });

  /**
   * 記事のタグ（../lib/article/article-tags.svelte.ts。docs/decisions/tags.md の 3・5）。記事を替えたときと、
   * 手元のタグか記事のタグが変わったときに読み直す
   */
  const tags = new ArticleTags(reader, {
    articleId: () => articleId,
    shownId: () => article?.id ?? null,
    version: () => reader.tagsVersion,
  });
  tags.connect();

  /**
   * 押したらすぐ画面に出し（楽観的な更新）、手元の DB への書き込みはそのあとに待つ
   * （docs/decisions/performance.md の操作の反応 100ms。../lib/article/open-article.ts）
   */
  export async function toggle(field: "readAt" | "starredAt") {
    const id = article?.id;
    if (id === undefined) return;
    saveError = null;
    try {
      await opened.toggle(field);
    } catch {
      // 書けなかった（容量不足など）。戻した表示から読み直す（読み直しも失敗したら、戻した表示のまま）
      saveError = "保存できませんでした。";
      void list.refreshAfterFailure();
      if (articleId === id) await load(id).catch(() => {});
    }
  }

  /** 元の記事を新しいタブで開く（リンクにできる URL のときだけ） */
  export function openOriginal() {
    if (link === null) return;
    window.open(link, "_blank", "noopener,noreferrer");
    if (article !== null) viewing.originalOpened(article.id, link);
  }

  /** 外へ流す・元に戻す時間（ミリ秒）。下の CSS の transition（0.22s）と揃える */
  const SLIDE = 220;

  /**
   * 指で記事を横にスワイプする（../lib/article/article-swipe.svelte.ts。しきい値と判定は ../lib/gestures.ts）。
   * ここは、記事をずらした量と、空いたところに出す操作を出すだけ
   */
  const swipe = new ArticleSwipeController({
    articleId: () => articleId,
    article: () => article,
    link: () => link,
    standalone: () => standalone,
    swipes: () => prefs.value.swipes,
    // iPhone と iPad のホーム画面のアプリでは、左端の帯から始めた指を OS の「戻る」に任せる
    homeScreenApp: isAppleHomeScreenApp(navigator),
    canStart: (target) =>
      target instanceof Element &&
      !startsInSideScroller(target) &&
      // PDF をピンチで拡大している間は、横のスワイプで記事を移らない（docs/decisions/pdf.md の 5）
      !(original.pdfShown && (window.visualViewport?.scale ?? 1) > 1),
    selectingText: () => getSelection()?.isCollapsed === false,
    width: () => scroller?.clientWidth || window.innerWidth,
    reflow: () => void scroller?.getBoundingClientRect(),
    reducedMotion,
    slideMs: SLIDE,
    peek: (on) => onpeek(on),
    step: (delta) => onstep(delta),
    back: () => router.openArticle(null),
    openOriginal,
    star: () => {
      const on = article?.starredAt === null;
      void toggle("starredAt");
      showNotice(on ? "Saved に入れました。" : "Saved から外しました。");
    },
  });
  onDestroy(() => swipe.destroy());

  /**
   * 本文の中の、横に動かせるところ（幅の広い表、長い行のコード）から始まった動きか。そこでの
   * 横の動きは、中身を動かすためのものなので、記事のスワイプとして扱わない
   */
  function startsInSideScroller(target: Element): boolean {
    for (
      let element: Element | null = target;
      element !== null && element !== scroller;
      element = element.parentElement
    ) {
      if (element.scrollWidth <= element.clientWidth) continue;
      const overflow = getComputedStyle(element).overflowX;
      if (overflow === "auto" || overflow === "scroll") return true;
    }
    return false;
  }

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

  /** 本文が読みづらいときなどに使う補助操作（補助操作の窓は ./article/ArticleActions.svelte） */
  let actionsOpen = $state(false);

  function showContent(source: "feed" | "page") {
    actionsOpen = false;
    original.show(source);
  }

  /** PDF と抜いた文字の表示を切り替える（More actions） */
  function togglePdfText() {
    actionsOpen = false;
    original.pdf.text = !original.pdf.text;
  }

  /** 訳し直しの確かめの窓を開く（More actions の Retranslate (High quality)） */
  function confirmRetranslate() {
    actionsOpen = false;
    translation.confirmOpen = true;
  }

  function openSidebar() {
    actionsOpen = false;
    onmenu();
  }

  /** 書き出し（Download。../lib/article/article-export.svelte.ts） */
  const exporter = new ArticleExport(reader, () => articleId);

  /**
   * 書き出せるか。訳した本文を出していれば、それが手元にあるとき。原文の本文を出していれば（原文に
   * 切り替えたときと、本文を訳さなかった記事）、全文が手元にあるとき（docs/decisions/translation.md
   * の 3）
   */
  const canDownload = $derived(
    translation.body ? translation.content.content !== null : original.hasPageContent,
  );

  /** 押したときに出している方（訳文か原文）を書き出す。書き出せたら補助操作の窓を閉じる */
  async function download(format: ExportFormat) {
    const current = article;
    if (current === null) return;
    const translatedNodes = translation.body ? (translation.content.content?.nodes ?? null) : null;
    if (translation.body && translatedNodes === null) return;
    const done = await exporter.download(format, {
      article: current,
      title: translation.heading,
      feedTitle: reader.feedTitle(current.feedId),
      translatedNodes,
    });
    if (done) actionsOpen = false;
  }

  /** 書き込みに失敗したときの知らせ */
  let saveError = $state<string | null>(null);

  /** 記事の URL は、http ／ https のものだけをリンクにする（記事のデータは信頼できない） */
  const link = $derived(article === null ? null : toSafeHttpUrl(article.url));

  /** 要約は、空行で段落に分けて出す（HTML としては出さない） */
  const toParagraphs = (summary: string | null | undefined) =>
    (summary ?? "")
      .split(/\n\s*\n/)
      .map((text) => text.trim())
      .filter((text) => text !== "");
  const paragraphs = $derived(toParagraphs(article?.summary));
  /** 訳した本文を待つ間に出す、訳した要約（なければ原文の要約） */
  const translatedParagraphs = $derived(
    toParagraphs(translation.opened?.summary ?? article?.summary),
  );
</script>

<article
  class="article-view"
  class:scope-checking={scopeChecking && articleId !== null}
  inert={scopeChecking && articleId !== null}
  aria-live="polite"
  bind:this={scroller}
  ontouchstart={(event) => swipe.start(event)}
  class:moved={swipe.moved}
  class:dragging={swipe.dragging}
  class:swipe-in-place={swipe.swipeHint !== null}
  style:--drag={`${swipe.dragX}px`}
>
  {#if article !== null}
    {#if swipe.swipeHint !== null}
      <ArticleSwipeHint
        hint={swipe.swipeHint}
        dragX={swipe.dragX}
        starred={article.starredAt !== null}
      />
    {/if}
    <ArticleToolbar
      bind:height={toolbarHeight}
      starred={article.starredAt !== null}
      {standalone}
      canShare={link !== null}
      canOpenActions={link !== null ||
        original.hasPageContent ||
        translation.opened !== null ||
        workspaceMenuAvailable}
      {actionsOpen}
      {saveError}
      {notice}
      {onstep}
      ontogglestar={() => toggle("starredAt")}
      onshare={share}
      onactions={() => (actionsOpen = true)}
    />

    {#key articleId}
      <div class="content" class:fade-in={fadeIn} tabindex="-1" bind:this={contentElement}>
        <ArticleHeader {article} {link} {translation} {tags} {online} />
        <ArticleContent
          bind:pdfView
          {translation}
          {original}
          {link}
          hasContent={article.hasContent === true}
          {paragraphs}
          {translatedParagraphs}
        />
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

<ArticleActions
  bind:open={actionsOpen}
  {translation}
  {original}
  {exporter}
  {link}
  {canDownload}
  {online}
  sidebar={workspaceMenuAvailable}
  ontoggletranslation={toggleTranslation}
  onretranslate={confirmRetranslate}
  ontogglepdf={togglePdfText}
  onshowcontent={showContent}
  ondownload={download}
  onmenu={openSidebar}
/>

<ArticleTagsDialog {tags} />

<RetranslateDialog {translation} {online} />

<style>
  .scope-checking {
    visibility: hidden;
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
   * 中身を動かす（欄の外にははみ出さない）。ツールバー（./article/ArticleToolbar.svelte）も動かすので、
   * 子は :global で選ぶ
   */
  .article-view.moved > :global(:not(dialog, .swipe-hint)) {
    transform: translateX(var(--drag));
    transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  .article-view.dragging > :global(:not(dialog, .swipe-hint)) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .article-view.moved > :global(:not(dialog, .swipe-hint)) {
      transition: none;
    }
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
    .article-view.moved:not(.swipe-in-place) > :global(:not(dialog)) {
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

    .hint {
      display: none;
    }

    .content {
      padding-inline: 1.125rem;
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
