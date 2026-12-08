/**
 * 記事の翻訳を頼む（sendo に届かないとできない。docs/decisions/translation.md の 4〜6）。ReaderCore の窓口から
 * 呼ぶ。この端末で頼んだ印と頼んだ記事（TranslationRequests）を持ち、同期の終わりと時間で外す。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。頼んだ印と時計は、
 * ログアウトとユーザーの切り替えで消す（onSessionEnd）。
 */
import { ApiError } from "../api/client";
import { getArticles } from "../db/queries";
import type { Article, Table } from "../models";
import { requestTranslation } from "../online";
import { TranslationRequests } from "../translation-requests";
import { type CoreContext, throwIfSessionEnded } from "./context";

export class ArticleTranslations {
  readonly #ctx: CoreContext;
  /** この端末で頼んだ、その場の翻訳（docs/decisions/translation.md の 6）。メモリーにだけ持つ */
  readonly #translationRequests: TranslationRequests;
  /** 頼んだ印が 1 分で外れたときに、画面に読み直してもらうための時計 */
  #translationTimer: ReturnType<typeof setTimeout> | undefined;
  /** これまでに始めた同期の数（頼んだあとに始めた同期かを見分ける） */
  #startedSyncs = 0;

  constructor(ctx: CoreContext) {
    this.#ctx = ctx;
    this.#translationRequests = new TranslationRequests(ctx.now);
    ctx.onSessionEnd(() => {
      this.#translationRequests.clear();
      clearTimeout(this.#translationTimer);
      this.#translationTimer = undefined;
    });
  }

  /** 同期を始めた。始めた同期の番号を返す（afterSync に渡す） */
  syncStarted(): number {
    return ++this.#startedSyncs;
  }

  /**
   * 同期（syncNumber 番め。signal はその同期のログインの合図）を終えた。頼んだあとに始めた同期が終わったら、
   * 頼んだ印を外し、訳せなかったかを決める
   */
  async afterSync(syncNumber: number, signal: AbortSignal): Promise<void> {
    if (
      signal === this.#ctx.session &&
      (await this.#translationRequests.afterSync(syncNumber, (ids) =>
        getArticles(this.#ctx.db, ids),
      ))
    ) {
      this.#ctx.emit(new Set<Table>(["articles"]));
    }
  }

  /** 頼んだ印と、訳せなかったことを、記事に重ねる */
  overlay(article: Article): Article {
    return this.#translationRequests.overlay(article);
  }

  /**
   * 記事をその場で訳してもらう。options.retranslation なら、品質優先の段階で訳し直してもらう
   * （docs/decisions/translation.md の 4〜6）。操作キューには積まず、sendo に届かなければ
   * ApiError（network）。受け付けられたら（その場の翻訳で、もう訳しているか、訳し終えていたときも）、
   * 頼んだ印を付けて、記事が変わったと知らせる。断られたら ApiError（code に理由）。同期は呼んだ側が
   * 頼む（Web ではワーカーが、終わったらすぐ同期する。訳し直しを断られた retranslation_not_allowed
   * のときも、手元の状態が古いので同期する）
   */
  async requestTranslation(
    articleId: string,
    options: { retranslation?: boolean } = {},
  ): Promise<void> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const retranslation = options.retranslation === true;
    try {
      await requestTranslation(this.#ctx.api, articleId, session, retranslation);
    } catch (error) {
      if (retranslation || !(error instanceof ApiError && error.code === "translation_exists")) {
        throw error;
      }
    }
    // 待っている間にログアウトした ／ 別のユーザーでログインし直した
    throwIfSessionEnded(session);
    this.#translationRequests.accept(articleId, this.#startedSyncs, retranslation);
    this.#scheduleTranslationExpiry();
    this.#ctx.emit(new Set<Table>(["articles"]));
  }

  /** 頼んだ印が 1 分で外れたら、画面に読み直してもらう */
  #scheduleTranslationExpiry(): void {
    clearTimeout(this.#translationTimer);
    this.#translationTimer = undefined;
    const at = this.#translationRequests.nextExpiry();
    if (at === null) return;
    this.#translationTimer = setTimeout(
      () => {
        this.#translationTimer = undefined;
        if (this.#translationRequests.expireMarks()) this.#ctx.emit(new Set<Table>(["articles"]));
        this.#scheduleTranslationExpiry();
      },
      Math.max(0, at - this.#ctx.now()),
    );
  }
}
