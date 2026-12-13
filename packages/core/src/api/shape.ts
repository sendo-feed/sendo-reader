/**
 * sendo の応答の形を確かめる部品と、形が違うときの失敗（ShapeError）。今使うのは admin.ts、user-health.ts、
 * activity-summary.ts、online.ts の購読する前のプレビュー、api/sync-contract.ts、api/feed-fetch-state.ts。
 * ほかの応答（online.ts の購読やタグの候補、account.ts、sync/pull.ts）は、まだ自分で ApiError を作って確かめて
 * いる。
 *
 * 決まり
 * - 確かめの関数（record、list、text など）と ShapeError は、このファイルの外で定義しない
 *   （scripts/check-shape.mjs が pnpm check で確かめる）。足りない確かめは、ここに足す
 * - 失敗は ShapeError（ApiError の server）。文は、確かめるファイルが shapeChecks に渡す関数が、確かめた
 *   項目の名前（what）から作る（画面に出る文と、失敗の種類は、ファイルごとに今のまま）
 * - 確かめる値は、型の上だけ OpenAPI の型（schema.gen.ts）を持つ Unchecked<T> にする。応答の本文を
 *   unchecked<その応答の型>(body) で包み、record で項目を、list で行を取り出すと、項目の値も
 *   Unchecked<その項目の型> になる。確かめの関数は、受ける型（text なら文字）と違う型の項目を渡すと、
 *   型の検査で落ちる。そのため、sendo の OpenAPI の項目の型が変わる（文字が数になる、など）か、項目が
 *   なくなると、確かめた結果の型と食い違い、pnpm typecheck で止まる
 * - 型で突き合わせないもの：unknown を受ける読み方（admin.ts の toHealthDescription、sync-contract.ts の翻訳と
 *   設定の値。崩れていても失敗にしない項目）に渡す項目と、unchecked に渡す応答の型そのもの（呼ぶ側が、
 *   その応答の型を書く。GetBody<パス> を使う）
 * - 崩れていても失敗にせず、null などにして読む関数（parseTranslation など）は、確かめの関数ではないので、
 *   それぞれのファイルに置いてよい。そのときも、ここの名前を使わない
 * - null と、項目がない（undefined）ことは、型では突き合わせない（reader が OpenAPI より狭く受ける
 *   ことはある。どちらを受けるかは、text と nullableText のように関数で分ける）
 * - 実行のときの値は、ただの JSON の値（unknown と同じ）。Unchecked<T> の項目を、確かめずに使わない
 */

import { ApiError } from "./errors";
import type { paths } from "./schema.gen";

/** GET path の成功（200）の JSON の本文の型 */
export type GetBody<P extends keyof paths> = paths[P] extends {
  get: { responses: { 200: { content: { "application/json": infer B } } } };
}
  ? B
  : never;

declare const schemaType: unique symbol;

/** まだ形を確かめていない値。中身は何でもありうる。型の上だけ、OpenAPI の型 T を持つ */
export type Unchecked<T> = { readonly [schemaType]: T };

/** 応答の本文などを、OpenAPI の型 T の、まだ確かめていない値として包む */
export function unchecked<T>(value: unknown): Unchecked<T> {
  return value as Unchecked<T>;
}

type KeysOf<T> = T extends unknown ? keyof T : never;
type FieldOf<T, K extends PropertyKey> = T extends unknown
  ? K extends keyof T
    ? T[K]
    : never
  : never;

/**
 * 確かめた object の項目。T がいくつかの形のどれか（消した印の行など）なら、どれかにある項目を、その型を
 * 合わせて持つ
 */
export type Fields<T> = {
  readonly [K in KeysOf<NonNullable<T>>]: Unchecked<FieldOf<NonNullable<T>, K>>;
};

/** 形の違う応答の失敗。種類は server（やり直す） */
export class ShapeError extends ApiError {
  constructor(message: string) {
    super("server", message);
  }
}

export function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** 確かめの関数。どれも、形が違えば ShapeError を投げる。what は失敗の文に出す項目の名前 */
export interface ShapeChecks {
  /** 確かめた項目の名前 what の失敗を作る（ほかの決まりで形の誤りにするとき） */
  fail(what: string): ShapeError;
  /** 配列でない object */
  record<T>(value: Unchecked<T>, what: string): Fields<T>;
  list<T>(value: Unchecked<readonly T[] | null | undefined>, what: string): Unchecked<T>[];
  /** null なら null。それ以外は list と同じ */
  nullableList<T>(
    value: Unchecked<readonly T[] | null | undefined>,
    what: string,
  ): Unchecked<T>[] | null;
  /** null か、項目がない（undefined）なら null。それ以外は list と同じ */
  nullishList<T>(
    value: Unchecked<readonly T[] | null | undefined>,
    what: string,
  ): Unchecked<T>[] | null;
  /** 文字（空の文字も受ける） */
  text(value: Unchecked<string | null | undefined>, what: string): string;
  nullableText(value: Unchecked<string | null | undefined>, what: string): string | null;
  /** 空でない文字（ID など） */
  nonEmptyText(value: Unchecked<string | null | undefined>, what: string): string;
  boolean(value: Unchecked<boolean | null | undefined>, what: string): boolean;
  nullableBoolean(value: Unchecked<boolean | null | undefined>, what: string): boolean | null;
  /** 数（整数でなくても、負でも受ける） */
  number(value: Unchecked<number | null | undefined>, what: string): number;
  /** 0 以上の安全な整数 */
  count(value: Unchecked<number | null | undefined>, what: string): number;
  nullableCount(value: Unchecked<number | null | undefined>, what: string): number | null;
  /** 読める時刻の文字を、ミリ秒の数にする */
  time(value: Unchecked<string | null | undefined>, what: string): number;
  nullableTime(value: Unchecked<string | null | undefined>, what: string): number | null;
  /** 読める時刻の文字を、文字のまま返す */
  timeText(value: Unchecked<string | null | undefined>, what: string): string;
  nullableTimeText(value: Unchecked<string | null | undefined>, what: string): string | null;
}

/**
 * message は、確かめた項目の名前から失敗の文を作る（文はファイルごとに決める）。
 *
 * 呼ぶ側はモジュールの先頭で呼ぶので、副作用がないことをバンドラーに伝える（NO_SIDE_EFFECTS）。
 * 伝えないと、確かめを使わないモジュール（画面のスレッドで import する online.ts など）でも呼び出しが残り、
 * このファイルが最初の画面の JS に入る（docs/decisions/performance.md の 1）
 */
/* @__NO_SIDE_EFFECTS__ */
export function shapeChecks(message: (what: string) => string): ShapeChecks {
  const fail = (what: string) => new ShapeError(message(what));
  const raw = (value: Unchecked<unknown>) => value as unknown;

  function record<T>(value: Unchecked<T>, what: string): Fields<T> {
    const v = raw(value);
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw fail(what);
    return v as Fields<T>;
  }
  function list<T>(
    value: Unchecked<readonly T[] | null | undefined>,
    what: string,
  ): Unchecked<T>[] {
    const v = raw(value);
    if (!Array.isArray(v)) throw fail(what);
    return v as Unchecked<T>[];
  }
  function text(value: Unchecked<string | null | undefined>, what: string): string {
    const v = raw(value);
    if (typeof v !== "string") throw fail(what);
    return v;
  }
  function boolean(value: Unchecked<boolean | null | undefined>, what: string): boolean {
    const v = raw(value);
    if (typeof v !== "boolean") throw fail(what);
    return v;
  }
  function count(value: Unchecked<number | null | undefined>, what: string): number {
    const v = raw(value);
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw fail(what);
    return v;
  }
  function time(value: Unchecked<string | null | undefined>, what: string): number {
    const v = raw(value);
    const ms = typeof v === "string" ? Date.parse(v) : Number.NaN;
    if (!Number.isFinite(ms)) throw fail(what);
    return ms;
  }
  function timeText(value: Unchecked<string | null | undefined>, what: string): string {
    const result = text(value, what);
    if (Number.isNaN(Date.parse(result))) throw fail(what);
    return result;
  }
  const isNull = (value: Unchecked<unknown>) => raw(value) === null;

  return {
    fail,
    record,
    list,
    nullableList: (value, what) => (isNull(value) ? null : list(value, what)),
    nullishList: (value, what) => (raw(value) == null ? null : list(value, what)),
    text,
    nullableText: (value, what) => (isNull(value) ? null : text(value, what)),
    nonEmptyText(value, what) {
      const result = text(value, what);
      if (result === "") throw fail(what);
      return result;
    },
    boolean,
    nullableBoolean: (value, what) => (isNull(value) ? null : boolean(value, what)),
    number(value, what) {
      const v = raw(value);
      if (typeof v !== "number") throw fail(what);
      return v;
    },
    count,
    nullableCount: (value, what) => (isNull(value) ? null : count(value, what)),
    time,
    nullableTime: (value, what) => (isNull(value) ? null : time(value, what)),
    timeText,
    nullableTimeText: (value, what) => (isNull(value) ? null : timeText(value, what)),
  };
}
