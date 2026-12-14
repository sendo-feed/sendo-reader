/**
 * 指の動き（スワイプ、引いて更新、一覧の端、記事のスワイプ）のしきい値と判定。
 *
 * 決まり：
 * - しきい値（px、速さ、時間）と、動きの判定（縦か横か、動き始めたか、操作するところまで動かしたか、
 *   端の帯から始めたか）は、このファイルにだけ書く。部品（`components/`、`routes/`）は、タッチの
 *   出来事をここの追う役（`RowSwipe` など）に渡し、返った結果に合わせて動きを付けて出すだけにする
 * - このファイルのほか（部品も `lib/` のコントローラーも）で、タッチの出来事の指の位置（`touches`、
 *   `changedTouches`）を読むか、しきい値らしい名前（SWIPE、pull、flick など。大文字と小文字は問わない）に
 *   0 でない数を入れると、`apps/web/test/gestures.test.ts` の検査で落ちる
 * - 追う役は DOM に触れない。スクロールの位置や文字の選択など、部品にしか分からないことは、
 *   引数（値か、要るときだけ呼ぶ関数）で受け取る。テストは、タッチの出来事の形をしたただの
 *   オブジェクトで、本番と同じ順（触れる → 動かす → 離す）に呼ぶ
 * - 動きの時間（行や記事が元の位置へ戻るまで）は、CSS の transition と揃えるものなので、部品に置く
 */

/** 指の位置。タッチの出来事の `Touch` と同じ名前にして、そのまま受け取れるようにする */
export interface TouchPoint {
  readonly clientX: number;
  readonly clientY: number;
  readonly identifier: number;
}

/** タッチの出来事のうち、判定に使うところ（`TouchEvent` はこの形を満たす） */
export interface TouchInput {
  readonly touches: ArrayLike<TouchPoint>;
  readonly changedTouches: ArrayLike<TouchPoint>;
  readonly timeStamp: number;
}

/** 触れている指が 1 本なら、その指。2 本以上（拡大など）か、ないときは null */
export function singleTouch(event: TouchInput): TouchPoint | null {
  return event.touches.length === 1 ? (event.touches[0] ?? null) : null;
}

/** 動き始めたか。どちらの向きにも slop より短いうちは、まだ動いていないとみなす */
function stillWithin(x: number, y: number, slop: number): boolean {
  return Math.abs(x) < slop && Math.abs(y) < slop;
}

// ---- 一覧の行のスワイプ ----

/** 一覧の行：これだけ横に動かして離したら、操作する（px） */
export const ROW_SWIPE = 72;
/** 一覧の行：これより先へは動かさない（px） */
const ROW_SWIPE_REACH = ROW_SWIPE * 1.6;
/** 一覧の行：どちらの向きにもこれより短いうちは、まだ向きを決めない（px） */
const ROW_SWIPE_SLOP = 10;

export type RowSwipeMove =
  /** まだ動き始めていない */
  | { readonly kind: "wait" }
  /** 縦に動かし始めた。一覧を動かすだけにする */
  | { readonly kind: "vertical" }
  /** 横に動かしている。began はこの動きで横と決まったとき、armed は離せば操作するところまで動かしたとき */
  | {
      readonly kind: "drag";
      readonly dx: number;
      readonly began: boolean;
      readonly armed: boolean;
    };

/**
 * 一覧の行を横にスワイプする指を追う。縦に動かし始めたら、行は動かさない（行は touch-action: pan-y）
 */
export class RowSwipe {
  #startX = 0;
  #startY = 0;
  #dx = 0;
  #tracking = false;
  #sideways = false;

  /** 触れた。指が 1 本でなければ追わずに false を返す（部品は行を元に戻す） */
  start(event: TouchInput): boolean {
    const touch = singleTouch(event);
    if (touch === null) return false;
    this.#startX = touch.clientX;
    this.#startY = touch.clientY;
    this.#dx = 0;
    this.#tracking = true;
    this.#sideways = false;
    return true;
  }

  /** 動かした。追っていないときは null */
  move(event: TouchInput): RowSwipeMove | null {
    const touch = event.touches[0];
    if (!this.#tracking || touch === undefined) return null;
    const x = touch.clientX - this.#startX;
    const y = touch.clientY - this.#startY;
    let began = false;
    if (!this.#sideways) {
      if (stillWithin(x, y, ROW_SWIPE_SLOP)) return { kind: "wait" };
      if (Math.abs(y) >= Math.abs(x)) return { kind: "vertical" };
      this.#sideways = true;
      began = true;
    }
    this.#dx = Math.max(-ROW_SWIPE_REACH, Math.min(ROW_SWIPE_REACH, x));
    return { kind: "drag", dx: this.#dx, began, armed: rowSwipeArmed(this.#dx) };
  }

  /** 離した。操作するところまで横に動かしていたら、その dx（右が正）。足りなければ null */
  end(): number | null {
    return this.#sideways && rowSwipeArmed(this.#dx) ? this.#dx : null;
  }

  /** 追うのをやめる（縦に動かした、割り当てのない向き、離したあとに戻すとき） */
  reset(): void {
    this.#tracking = false;
    this.#sideways = false;
  }
}

function rowSwipeArmed(dx: number): boolean {
  return Math.abs(dx) >= ROW_SWIPE;
}

// ---- 一覧の先頭で引いて更新 ----

/** 引いて更新：引いた長さ（px）がこれ以上で指を離したら、更新する */
export const PULL_REFRESH = 72;
/** 引いて更新：これより先へは引けない（px） */
const PULL_MAX = 260;
/** 引いて更新：指より少し遅れて付いてくる（引いている手ごたえ） */
const PULL_RESISTANCE = 0.6;
/** 引いて更新：どちらの向きにもこれより短いうちは、まだ向きを決めない（px） */
const PULL_SLOP = 8;

/** 引いた長さが、離せば更新するところまで来たか */
export function pullReady(pull: number): boolean {
  return pull >= PULL_REFRESH;
}

/** 引いた長さを、更新するところまでの割合（0〜1）にする */
export function pullProgress(pull: number): number {
  return Math.min(1, pull / PULL_REFRESH);
}

/** 一覧の先頭で、指で下に引く動きを追う */
export class PullToRefresh {
  #startX = 0;
  #startY = 0;
  /** null はまだ向きが分からない。false は、引く動きではない（横のスワイプ、上への動き） */
  #pulling: boolean | null = false;
  #pull = 0;

  /** 触れた。canStart は、指が 1 本のときにだけ呼ぶ（一覧が先頭にあって、更新の最中でないか） */
  start(event: TouchInput, canStart: () => boolean): void {
    this.#pulling = false;
    const touch = singleTouch(event);
    if (touch === null || !canStart()) return;
    this.#startX = touch.clientX;
    this.#startY = touch.clientY;
    this.#pulling = null;
  }

  /**
   * 動かした。引いているなら、引いた長さ（px）。引く動きでなければ null。
   * atTop は、向きを決めるときにだけ呼ぶ（途中で一覧が動いていたら、引く動きではない）
   */
  move(event: TouchInput, atTop: () => boolean): number | null {
    const touch = event.touches[0];
    if (this.#pulling === false || touch === undefined) return null;
    const dx = touch.clientX - this.#startX;
    const dy = touch.clientY - this.#startY;
    if (this.#pulling === null) {
      if (stillWithin(dx, dy, PULL_SLOP)) return null;
      // 横に動かした（行のスワイプ）、上に動かした、途中で一覧が動いた、なら引く動きではない
      this.#pulling = dy > 0 && Math.abs(dy) > Math.abs(dx) && atTop();
      if (!this.#pulling) return null;
    }
    this.#pull = Math.max(0, Math.min(PULL_MAX, dy * PULL_RESISTANCE));
    return this.#pull;
  }

  /** 離した。更新するところまで引いていたら true。引いた分は戻す */
  end(): boolean {
    const reached = this.#pulling === true && pullReady(this.#pull);
    this.cancel();
    return reached;
  }

  /** 取り消した。引いた分を戻すだけで、更新はしない */
  cancel(): void {
    this.#pulling = false;
    this.#pull = 0;
  }
}

// ---- 一覧の末尾で、読み切ったあとに上へ引く ----

/** 一覧の末尾：読み切ったあと、これだけ上に引いて離したら、新しい記事を出す（px） */
export const END_SWIPE = 64;
/** 一覧の末尾：どちらの向きにもこれより短いうちは、まだ向きを決めない（px） */
const END_SWIPE_SLOP = 10;
/** 一覧の末尾：末尾とみなす、残りのスクロールの量のぶれ（px） */
const END_TOLERANCE = 1;
/** 一覧の末尾：読み切ったとみなす、通り過ぎるための空き（endScrollSpace）からのぶれ（px） */
const END_SPACE_TOLERANCE = 2;
/** 一覧の末尾：完了欄を、見出しに隠れないようにこれより上へは引かない（px） */
const END_PULL_REACH = 24;
/** 一覧の末尾：引くほど抵抗を強くする。引いた長さがこれのとき、上限の半分まで動く（px） */
const END_PULL_HALF = 64;

/**
 * 触れ始めたときに、末尾の空き（endScrollSpace。行が見出しを通り過ぎるための空き）まで読み進めて
 * いたか。読み切った指の動きがそのまま続いても開かず、末尾で始めた次のスワイプを待つため
 */
export function reachedEndSpace(remaining: number, endScrollSpace: number): boolean {
  return remaining <= endScrollSpace + END_SPACE_TOLERANCE;
}

/** 引いた長さ（px）を、完了欄をずらす量（px。上が負）にする。最初は指に付いていき、だんだん重くする */
export function endPullOffset(distance: number): number {
  return (-END_PULL_REACH * distance) / (END_PULL_HALF + distance);
}

/** スクロールの位置。limit は動かせる量（scrollHeight - clientHeight）、remaining は末尾までの残り */
export interface EndScroll {
  readonly limit: number;
  readonly remaining: number;
}

export type EndPullMove =
  /** まだ動き始めていないか、末尾に着いておらず引いていない */
  | { readonly kind: "wait" }
  /** 引く動きをやめた（指が替わった、上へ動かす動きでない、末尾から離れた）。完了欄を戻す */
  | { readonly kind: "release" }
  /** 末尾を越えて引いている長さ（px） */
  | { readonly kind: "pull"; readonly distance: number };

/** 一覧の末尾で、指を上に動かして完了欄を引く動きを追う */
export class EndPull {
  #start: TouchPoint | null = null;
  #lastY = 0;
  #remaining = 0;
  #upward = false;
  #distance = 0;
  #canContinue = false;

  get active(): boolean {
    return this.#start !== null;
  }

  /** 追い始める。remaining は触れたときの末尾までの残り、canContinue は離したら新しい記事を出せるか */
  start(touch: TouchPoint, remaining: number, canContinue: boolean): void {
    this.#start = touch;
    this.#lastY = touch.clientY;
    this.#remaining = remaining;
    this.#upward = false;
    this.#distance = 0;
    this.#canContinue = canContinue;
  }

  /** 動かした。measure は、上へ動かす動きと決まったあとにだけ呼ぶ */
  move(event: TouchInput, measure: () => EndScroll): EndPullMove {
    const start = this.#start;
    if (start === null) return { kind: "wait" };
    const touch = singleTouch(event);
    if (touch === null || touch.identifier !== start.identifier) return { kind: "release" };
    const dy = this.#lastY - touch.clientY;
    this.#lastY = touch.clientY;
    if (!this.#upward) {
      const x = Math.abs(touch.clientX - start.clientX);
      const y = start.clientY - touch.clientY;
      if (x < END_SWIPE_SLOP && Math.abs(y) < END_SWIPE_SLOP) return { kind: "wait" };
      if (y <= x) return { kind: "release" };
      this.#upward = true;
    }

    const before = this.#remaining;
    const { limit, remaining } = measure();
    this.#remaining = remaining;
    if (limit <= 0 || remaining > END_TOLERANCE) {
      return this.#distance > 0 ? { kind: "release" } : { kind: "wait" };
    }

    // 末尾へ着いたタッチイベントは、通常のスクロールで使った分を引く
    const pastEnd = dy > 0 && before > END_TOLERANCE ? Math.max(0, dy - before) : dy;
    this.#distance = Math.max(0, this.#distance + pastEnd);
    return { kind: "pull", distance: this.#distance };
  }

  /** 離した。新しい記事を出すところまで引いていたら true */
  end(): boolean {
    return this.#canContinue && this.#distance >= END_SWIPE;
  }

  reset(): void {
    this.#start = null;
    this.#distance = 0;
    this.#canContinue = false;
  }
}

// ---- 記事のスワイプ ----

/** 記事：これだけ横に動かして離したら、操作する（px） */
export const ARTICLE_SWIPE = 80;
/** 記事：これより短くても、FLICK_SPEED より速く（px/ミリ秒）はじいたら、操作する（px） */
const FLICK_DISTANCE = 30;
const FLICK_SPEED = 0.5;
/** 記事：指を止めてからこれより長く（ミリ秒）たって離したら、はじいたことにはしない */
const FLICK_STALE_MS = 100;
/** 記事：どちらの向きにもこれより短いうちは、まだ向きを決めない（px） */
const ARTICLE_SWIPE_SLOP = 10;
/** 記事：縦の動きのこの倍より長く横に動かしたときだけ、横のスワイプとみなす */
const ARTICLE_SIDEWAYS_RATIO = 2;
/** 記事を開いたまま行う操作（保存、元のサイト）では、これより先へは動かさない（px） */
const ARTICLE_HINT_REACH = 112;
/** 何も割り当てていない向きには、指の動きのこの割合だけ動かす（手ごたえだけ） */
const ARTICLE_UNASSIGNED_RATIO = 0.1;

/**
 * ホーム画面のアプリで、OS の「戻る」に任せる左端の帯の幅（CSS の px）。
 * iOS の左端からの「戻る」は、画面の端から 20pt ほどの中で始めた指で動く。ホーム画面のアプリは
 * 拡大しないので 1pt ＝ 1px で、指の当たる位置のぶれを見込んで少し広く取る
 */
export const SYSTEM_BACK_EDGE = 24;

/**
 * x（画面の左からの位置）で触れ始めた指を、OS の「戻る」に任せるか。帯は幅より小さい x だけ。
 * OS の「戻る」と記事のスワイプの両方が動くと、2 回戻ろうとする
 */
export function leavesToSystemBack(x: number, homeScreenApp: boolean): boolean {
  return homeScreenApp && x < SYSTEM_BACK_EDGE;
}

/** 記事をずらした量（px）が、離せば操作するところまで来たか */
export function articleSwipeArmed(dragX: number): boolean {
  return Math.abs(dragX) >= ARTICLE_SWIPE;
}

/** 記事をずらした量を、操作するところまでの割合（0〜1）にする */
export function articleSwipeProgress(dragX: number): number {
  return Math.min(1, Math.abs(dragX) / ARTICLE_SWIPE);
}

/**
 * 指を dx 動かしたときに、記事をずらす量（px）。assigned はその向きに操作を割り当てているか、
 * inPlace は記事を開いたまま行う操作（保存、元のサイト）か
 */
export function articleDragX(dx: number, assigned: boolean, inPlace: boolean): number {
  if (!assigned) return dx * ARTICLE_UNASSIGNED_RATIO;
  if (inPlace) return Math.max(-ARTICLE_HINT_REACH, Math.min(ARTICLE_HINT_REACH, dx));
  return dx;
}

/** 横にはっきり動かしたか（縦に読み進める動きと取り違えない） */
function sideways(dx: number, dy: number): boolean {
  return Math.abs(dx) > Math.abs(dy) * ARTICLE_SIDEWAYS_RATIO;
}

/**
 * 記事を横にスワイプする 1 本の指を追う（触れるたびに作る）。縦に読み進める動きや、文字を選ぶ
 * 動きと取り違えないように、はっきり横に動かし始めたときだけ横のスワイプにする
 */
export class ArticleSwipeMotion {
  readonly #startX: number;
  readonly #startY: number;
  /** 横に動かしている（true）、縦に動かしている（false）、まだ分からない（null） */
  #sideways: boolean | null = null;
  #lastX: number;
  #lastTime: number;
  /** 横に動かしている速さ（px/ミリ秒。右が正） */
  #speed = 0;

  constructor(touch: TouchPoint, timeStamp: number) {
    this.#startX = touch.clientX;
    this.#startY = touch.clientY;
    this.#lastX = touch.clientX;
    this.#lastTime = timeStamp;
  }

  /** 横のスワイプと決まった */
  get dragging(): boolean {
    return this.#sideways === true;
  }

  /**
   * 動かした。横のスワイプなら、指を動かした量 dx（右が正）と、この動きで横と決まったか（began）。
   * 横のスワイプでなければ null。canSwipe(dx) は、向きを決めるときに、横に動かしていればだけ呼ぶ
   * （文字を選んでいない、その向きに操作を割り当てている）
   */
  move(
    event: TouchInput,
    canSwipe: (dx: number) => boolean,
  ): { dx: number; began: boolean } | null {
    const touch = event.touches[0];
    if (touch === undefined || this.#sideways === false) return null;
    const dx = touch.clientX - this.#startX;
    const dy = touch.clientY - this.#startY;
    let began = false;
    if (this.#sideways === null) {
      if (stillWithin(dx, dy, ARTICLE_SWIPE_SLOP)) return null;
      this.#sideways = sideways(dx, dy) && canSwipe(dx);
      if (!this.#sideways) return null;
      began = true;
    }
    if (event.timeStamp > this.#lastTime) {
      this.#speed = (touch.clientX - this.#lastX) / (event.timeStamp - this.#lastTime);
      this.#lastX = touch.clientX;
      this.#lastTime = event.timeStamp;
    }
    return { dx, began };
  }

  /**
   * 離した。横のスワイプなら、指を動かした量 dx と、操作するところまで動かしたかはじいたか（reached）。
   * 横のスワイプでなければ null。selecting は、動かす途中を受け取らないまま離した（すばやくはじいた）
   * ときに、向きと一緒に確かめる（文字を選んでいるか）
   */
  end(event: TouchInput, selecting: () => boolean): { dx: number; reached: boolean } | null {
    const touch = event.changedTouches[0];
    if (touch === undefined || this.#sideways === false) return null;
    const dx = touch.clientX - this.#startX;
    const dy = touch.clientY - this.#startY;
    if (this.#sideways === null && (!sideways(dx, dy) || selecting())) return null;
    // 指を止めてから離したなら、はじいたことにはしない
    const speed = event.timeStamp - this.#lastTime > FLICK_STALE_MS ? 0 : this.#speed;
    const flick = Math.abs(dx) >= FLICK_DISTANCE && speed * Math.sign(dx) >= FLICK_SPEED;
    return { dx, reached: Math.abs(dx) >= ARTICLE_SWIPE || flick };
  }
}
