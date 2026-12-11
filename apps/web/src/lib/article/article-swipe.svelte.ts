import { tick } from "svelte";
import {
  ArticleSwipeMotion,
  articleDragX,
  leavesToSystemBack,
  singleTouch,
  type TouchInput,
} from "../gestures";
import type { ArticleSwipe } from "../prefs.svelte";

/** タッチの出来事のうち、ここで使うところ（`TouchEvent` はこの形を満たす） */
export interface ArticleTouchEvent extends TouchInput {
  readonly target: EventTarget | null;
  preventDefault(): void;
}

/** スワイプに割り当てた操作（設定。左と右） */
export interface ArticleSwipes {
  articleLeft: ArticleSwipe;
  articleRight: ArticleSwipe;
}

/** 記事の画面（ArticleView.svelte）から受け取る、いまの状態、DOM で決めること、操作の先 */
export interface ArticleSwipeView {
  /** 開いている記事 */
  articleId(): string | null;
  /** 出している記事（開いている記事と違うこともある。読み直しを待っている間など） */
  article(): { readonly id: string; readonly starredAt: number | null } | null;
  /** 元の記事の URL（リンクにできるときだけ） */
  link(): string | null;
  /** 一覧を持たない記事の画面（前後の記事がない） */
  standalone(): boolean;
  /** スワイプに割り当てた操作（触れたときに読み、その指の間は替えない） */
  swipes(): ArticleSwipes;
  /** OS の「戻る」に任せる左端の帯があるか（iPhone と iPad のホーム画面のアプリ） */
  readonly homeScreenApp: boolean;
  /**
   * target から始まった指で、記事をスワイプしてよいか。本文の中の横に動かせるところ（幅の広い表、長い行の
   * コード）と、PDF をピンチで拡大している間は、スワイプしない
   */
  canStart(target: EventTarget | null): boolean;
  /** 本文の文字を選んでいる（選ぶ動きを、スワイプと取り違えない） */
  selectingText(): boolean;
  /** 記事を外へ流す幅（px） */
  width(): number;
  /** 置いた位置を、いったん描画の計算に乗せる（でないと、次の動きがそこから始まらない） */
  reflow(): void;
  /** 動きを減らす設定（外へ流す・元に戻す動きを待たない） */
  reducedMotion(): boolean;
  /** 外へ流す・元に戻す時間（ミリ秒）。CSS の transition と揃える */
  readonly slideMs: number;
  /** スワイプで戻る間、記事の後ろに一覧を見せる（true）・見せるのをやめる（false） */
  peek(on: boolean): void;
  /** 一覧の前（-1）・次（1）の記事に移る */
  step(delta: 1 | -1): Promise<void> | void;
  /** 一覧に戻る */
  back(): void;
  /** 元の記事を新しいタブで開く（指を離したイベントの中で呼ぶ） */
  openOriginal(): void;
  /** 保存を切り替えて、知らせを出す */
  star(): void;
}

interface Gesture {
  target: EventTarget;
  articleId: string;
  /** 途中で設定が同期されても、出したヒントと実行する操作をそろえる */
  swipes: ArticleSwipes;
  /** 指の動き（横か縦か、動かした量、速さ） */
  motion: ArticleSwipeMotion;
  /** 記事の後ろに一覧を見せている */
  peeking: boolean;
}

/**
 * 記事の画面（ArticleView.svelte）で、指で記事を横にスワイプする。しきい値と動きの判定は lib/gestures.ts
 * （ArticleSwipeMotion）で、ここは判定を受けて記事をずらし、離したら操作する。部品は、ずらした量と状態
 * （dragX、dragging、settling、swipeHint）を出すだけにする。
 *
 * - 割り当ては設定で変えられる（既定は、右へスワイプすると一覧に戻る。左は何もしない）。縦に読み進める動きや、
 *   文字を選ぶ動きと取り違えないように、はっきり横に動かし始めたときだけにする
 * - 記事は指に付いて横に動き、離したら、外へ流して操作するか、元の位置へ戻す。戻る動きでは、狭い画面なら記事の
 *   後ろに一覧を見せる（peek）。次・前の記事へは、外へ流したあと、次の記事を反対の側から入れる。保存の切り替えと
 *   元のサイトを開く操作では、記事を少しだけ動かして、空いたところに何をするかを出す（swipeHint）。離したら、
 *   操作して元の位置へ戻す
 * - 外へ流している間に記事が替わったら（ブラウザーの戻る、キーボード）、スワイプの操作はやめる
 * - 記事を替えたら、呼ぶ側が abandon を呼ぶ（本文が入れ替わると、古い本文に触れた指の touchend は届かない）。
 *   部品を外すときは destroy を呼ぶ
 */
export class ArticleSwipeController {
  /** 記事を、指で横に動かしている分（px） */
  dragX = $state(0);
  /** 指で動かしている最中（動きを付けず、指にそのまま付いていく） */
  dragging = $state(false);
  /** 指を離したあとの動きの最中（その間は、次のスワイプを受けない） */
  settling = $state(false);
  /** 記事を開いたまま行う操作を、スワイプで空いたところに出す */
  swipeHint = $state<"star" | "open" | null>(null);
  /** 記事を、元の位置からずらしている */
  readonly moved = $derived.by(() => this.dragX !== 0 || this.settling);

  readonly #view: ArticleSwipeView;
  #gesture: Gesture | null = null;

  constructor(view: ArticleSwipeView) {
    this.#view = view;
  }

  /** 指が触れた（記事の画面の touchstart） */
  start(event: ArticleTouchEvent): void {
    // 2 本目の指が触れた（拡大など）ときは、動かしていた記事を元に戻す
    this.abandon();
    const touch = singleTouch(event);
    const target = event.target;
    const article = this.#view.article();
    if (
      touch === null ||
      target === null ||
      this.settling ||
      article === null ||
      leavesToSystemBack(touch.clientX, this.#view.homeScreenApp) ||
      !this.#view.canStart(target)
    )
      return;
    this.#gesture = {
      target,
      articleId: article.id,
      swipes: { ...this.#view.swipes() },
      motion: new ArticleSwipeMotion(touch, event.timeStamp),
      peeking: false,
    };
    // 全文が届いて要約が外れても、その指のイベントは触れ始めた要素に届く
    target.addEventListener("touchmove", this.#onMove, { passive: false });
    target.addEventListener("touchend", this.#onEnd);
    target.addEventListener("touchcancel", this.abandon);
  }

  /** 指の動きをやめる。動かしていたら、記事を元の位置に戻す */
  readonly abandon = (): void => {
    const current = this.#take();
    if (current?.motion.dragging === true) void this.#settleBack(current.peeking);
  };

  /** 部品を外す。指の出来事を聞くのをやめる */
  destroy(): void {
    this.#take();
  }

  /** その向き（dx が正なら右へ）のスワイプに割り当てた操作 */
  #actionFor(dx: number, current: Gesture): ArticleSwipe {
    const action = dx < 0 ? current.swipes.articleLeft : current.swipes.articleRight;
    // 一覧を持たない記事の画面には、前後の記事がない
    if (this.#view.standalone() && (action === "next" || action === "previous")) return "none";
    // 途中で記事が替わった場合も、スワイプを始めた記事以外のリンクを開かない
    if (
      action === "open" &&
      (this.#view.link() === null ||
        this.#view.articleId() !== current.articleId ||
        this.#view.article()?.id !== current.articleId)
    ) {
      return "none";
    }
    return action;
  }

  #startPeek(current: Gesture): void {
    if (current.peeking) return;
    current.peeking = true;
    this.#view.peek(true);
  }

  /** 横に動かしている間は、ページを縦に動かさない（そのため、受け身でない listener で受ける） */
  readonly #onMove = (event: Event): void => {
    const touch = event as unknown as ArticleTouchEvent;
    const current = this.#gesture;
    if (current === null) return;
    const move = current.motion.move(
      touch,
      (dx) => !this.#view.selectingText() && this.#actionFor(dx, current) !== "none",
    );
    if (move === null) return;
    if (move.began) this.dragging = true;
    touch.preventDefault();
    const action = this.#actionFor(move.dx, current);
    if (action === "back") this.#startPeek(current);
    this.swipeHint = action === "star" || action === "open" ? action : null;
    // 何も割り当てていない向きには、ほとんど動かさない（手ごたえだけ）
    this.dragX = articleDragX(move.dx, action !== "none", this.swipeHint !== null);
  };

  readonly #onEnd = (event: Event): void => {
    const current = this.#take();
    if (current === null) return;
    // 動かす途中を受け取らないまま離した（すばやくはじいた）なら、ここで向きを確かめる
    const release = current.motion.end(event as unknown as ArticleTouchEvent, () =>
      this.#view.selectingText(),
    );
    if (release === null) return;
    const { dx } = release;
    const action = this.#actionFor(dx, current);
    if (action === "none" || !release.reached) {
      void this.#settleBack(current.peeking);
      return;
    }
    if (action === "star") {
      void this.#star(current.peeking);
      return;
    }
    if (action === "open") {
      // 新しいタブは、指を離したイベントの中で開く
      this.#view.openOriginal();
      if (current.peeking) this.#view.peek(false);
      void this.#settleBack(false);
      return;
    }
    if (action === "back") this.#startPeek(current);
    void this.#complete(action, dx < 0 ? -1 : 1, current.peeking);
  };

  #take(): Gesture | null {
    const current = this.#gesture;
    this.#gesture = null;
    current?.target.removeEventListener("touchmove", this.#onMove);
    current?.target.removeEventListener("touchend", this.#onEnd);
    current?.target.removeEventListener("touchcancel", this.abandon);
    return current;
  }

  /** 記事を x まで、動きを付けて動かす。動き終わったら返る */
  #slide(x: number): Promise<void> {
    this.dragging = false;
    this.dragX = x;
    const ms = this.#view.reducedMotion() ? 0 : this.#view.slideMs;
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 記事を x に、動きを付けずに置く（次に slide したときに、そこから動くように） */
  async #place(x: number): Promise<void> {
    this.dragging = true;
    this.dragX = x;
    await tick();
    this.#view.reflow();
  }

  /** 足りないところで離した。元の位置に戻す */
  async #settleBack(peeking: boolean): Promise<void> {
    if (this.dragX === 0 && !peeking) {
      this.dragging = false;
      this.swipeHint = null;
      return;
    }
    this.settling = true;
    await this.#slide(0);
    if (peeking) this.#view.peek(false);
    this.settling = false;
    this.swipeHint = null;
  }

  /** 保存を切り替えるところまで動かして離した。切り替えてから、元の位置に戻す */
  async #star(peeking: boolean): Promise<void> {
    this.settling = true;
    if (peeking) this.#view.peek(false);
    this.#view.star();
    await this.#slide(0);
    this.settling = false;
    this.swipeHint = null;
  }

  /** 操作するところまで動かして離した。記事を外へ流してから、操作する */
  async #complete(
    action: "back" | "next" | "previous",
    direction: 1 | -1,
    peeking: boolean,
  ): Promise<void> {
    this.settling = true;
    this.swipeHint = null;
    const from = this.#view.articleId();
    const width = this.#view.width();
    await this.#slide(direction * width);
    if (this.#view.articleId() !== from) {
      // 動いている間に、ほかの操作（ブラウザーの戻る、キーボード）で記事が替わった。
      // スワイプの操作はやめ、記事を元の位置に置く
      if (peeking) this.#view.peek(false);
      await this.#place(0);
    } else if (action === "back") {
      // 後ろに見せていた一覧は、Reader が、一覧に戻ったところで元に戻す
      this.#view.back();
      await this.#place(0);
    } else {
      if (peeking) this.#view.peek(false);
      await this.#view.step(action === "next" ? 1 : -1);
      if (this.#view.articleId() !== from) {
        // 次の記事は、反対の側から入れる
        await this.#place(-direction * width);
      }
      await this.#slide(0);
    }
    this.settling = false;
  }
}
