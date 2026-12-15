/**
 * sendo に直接頼み、答えを待つもの（手元には書かず、操作キューにも積まない。同期の列には並ばない）：Manage semantic
 * tags の候補の一覧と、候補への操作、タグを作る・候補に戻す（docs/decisions/tags.md の 4・8）、Dashboard の読み出し
 * （docs/decisions/dashboard.md の 2、docs/decisions/dashboard-issues.md の 8）。ReaderCore の窓口から呼ぶ。
 *
 * どれも、画面が押した（読み始めた）ときの手元のユーザー（userId）として頼み、送る前に sendo のセッションのユーザー
 * を確かめる（docs/decisions/local-first.md の 6）。途中で手元の DB を消した（ログアウト、ユーザーの切り替え）か、
 * 手元のユーザーが替わったら、code が account_changed の失敗にする。Reading の集計は、読み終えたあとにも
 * もう一度確かめる（docs/decisions/dashboard.md の 2 の「ユーザーが替わったと分かる前に始めた読み込みの答えは
 * 使わない」）。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。
 */
import {
  type ReadingSummary,
  type ReadingSummaryQuery,
  readReadingSummary,
} from "../activity-summary";
import { ApiError } from "../api/client";
import {
  ACCOUNT_CHANGED,
  type CreatedTag,
  createTag,
  deleteTag,
  fetchTagCandidates,
  rejectTagCandidate,
  type TagCandidate,
  type TagCandidateAction,
  type TagCandidateResult,
} from "../online";
import { isTagInputProblem, parseTagInput } from "../tag-input";
import { readUserHealth, type UserHealth, type UserHealthQuery } from "../user-health";
import type { CoreContext } from "./context";

export class SendoRequests {
  readonly #ctx: CoreContext;

  constructor(ctx: CoreContext) {
    this.#ctx = ctx;
  }

  /**
   * タグの候補を、記事の数の多い順に sendo から読む（docs/decisions/tags.md の 4・8）。届かなければ
   * ApiError（network）
   */
  listTagCandidates(): Promise<TagCandidate[]> {
    this.#ctx.requireSignedIn();
    return fetchTagCandidates(this.#ctx.api, this.#ctx.session);
  }

  /**
   * Manage semantic tags で押した候補への操作を、渡された順に 1 件ずつ sendo に送り、1 件ごとの結果を
   * 返す（docs/decisions/tags.md の 4）。画面は押した分をタブのメモリーに並べ、そのとき並んでいる分を
   * まとめて渡す。
   *
   * - 1 件ごとに、送る前に sendo のセッションのユーザーを確かめる（docs/decisions/local-first.md の 6）。
   *   まとめて 1 回にすると、送る間に別のタブで別のユーザーでログインしたとき、残りがそのユーザーに
   *   書かれる
   * - userId は、画面が押したときの手元のユーザー。確かめたあとの手元のユーザーが userId でなければ
   *   （送っている途中に別のユーザーに替わった）送らない。手元を消す知らせより先に結果が届いても、
   *   前のユーザーの候補を次のユーザーに書かない
   * - 1 件の失敗（上限、届かない）では、残りを止めない。401 か 412（版が合わない断り）か、名乗ったユーザーと違う断り
   *   （user_mismatch。確かめ直して同じユーザーだった）なら、残りは送らずに同じ失敗で返す。
   *   送っている途中に手元の DB を消したら（ログアウト、ユーザーの切り替え）、残りは送らずに
   *   code が account_changed の失敗で返す（画面は一覧に戻さずに捨てる）
   * - 手元には書かず、積んである操作とも関わらないので、同期の列には並ばない（長い同期や、ほかの操作の
   *   失敗に待たされない）。作ったタグと、自動で付いた記事のタグは同期で手元に入る（Web では、タグに
   *   する操作が 1 つでも成功したら、送り終えたあとに同期を 1 回頼む）
   */
  async applyTagCandidates(
    userId: string,
    actions: readonly TagCandidateAction[],
  ): Promise<TagCandidateResult[]> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const results: TagCandidateResult[] = [];
    let stopped: TagCandidateResult | null = null;
    for (const action of actions) {
      if (stopped === null && (session.aborted || this.#ctx.user?.id !== userId)) {
        stopped = toCandidateFailure(sessionEnded());
      }
      if (stopped !== null) {
        results.push(stopped);
        continue;
      }
      try {
        await this.#ctx.confirmSameUser(session);
        if (this.#ctx.user?.id !== userId) throw sessionEnded();
        if (action.kind === "promote") {
          const { tag } = await createTag(this.#ctx.api, { name: action.label }, session);
          results.push({ ok: true, tagId: tag.id });
        } else {
          await rejectTagCandidate(this.#ctx.api, action.key, session);
          results.push({ ok: true });
        }
      } catch (error) {
        const failure = toCandidateFailure(
          session.aborted || this.#ctx.user?.id !== userId ? sessionEnded() : error,
        );
        results.push(failure);
        // 版が合わないか、名乗ったユーザーと違うと断られたら、残りも同じく断られるので送らない
        // （docs/decisions/local-first.md の 6・7）
        if (
          session.aborted ||
          failure.kind === "unauthorized" ||
          failure.kind === "api_version" ||
          failure.kind === "user_mismatch"
        ) {
          stopped = failure;
        }
      }
    }
    return results;
  }

  /**
   * Manage semantic tags の作る欄で打った名前と説明で、タグを作る（docs/decisions/tags.md の 4。POST /tags）。
   * 答えを待って 1 件ずつ送り、操作キューには積まない（オフラインで押しても、あとで勝手には作らない）。
   * 候補の並び（applyTagCandidates）とは別に送るので、並びを送っている間に呼んでも、どちらも送る。
   *
   * - 送る前に、名前と説明を手元でも確かめる（画面が確かめてから呼ぶので、念のため）。外れていれば
   *   ApiError（invalid）で投げ、送らない
   * - userId は、画面が押したときの手元のユーザー。送る前に sendo のセッションのユーザーを確かめ
   *   （docs/decisions/local-first.md の 6）、違えば送らずに手元を消してそのユーザーに替える。送る前か送って
   *   いる途中に手元の DB を消した（ログアウト、ユーザーの切り替え）か、手元のユーザーが userId でなければ、
   *   code が account_changed の ApiError（unauthorized）で投げる（画面は結果も入力も捨てる）
   * - 手元には書かない。作ったタグは同期で手元に入る（Web では、作れたら同期を 1 回頼む）
   */
  createNamedTag(userId: string, name: string, description: string): Promise<CreatedTag> {
    const input = parseTagInput(name, description);
    if (isTagInputProblem(input)) {
      return Promise.reject(
        new ApiError(
          "invalid",
          `タグの${input.field === "name" ? "名前" : "説明"}が決まりに合わない`,
        ),
      );
    }
    return this.#readForUser(userId, (session) => createTag(this.#ctx.api, input, session));
  }

  /**
   * Manage semantic tags の Tags の一覧の Return to candidates で、タグを消して候補に戻す（docs/decisions/tags.md
   * の 4。DELETE /tags/{id}）。答えを待って送り、操作キューには積まない（オフラインで押しても、あとで勝手には
   * 消さない）。
   *
   * - userId は、画面が押したときの手元のユーザー。送る前に sendo のセッションのユーザーを確かめ
   *   （docs/decisions/local-first.md の 6）、違えば送らずに手元を消してそのユーザーに替える。送る前か送って
   *   いる途中に手元の DB を消した（ログアウト、ユーザーの切り替え）か、手元のユーザーが userId でなければ、
   *   code が account_changed の ApiError（unauthorized）で投げる（画面は結果を捨てる）。送る前に消したら、
   *   送らない（次のユーザーのタグを消さない）
   * - 204 と 404（ほかの端末ですでに消した）は、戻したものとして返る
   * - 手元には書かない。タグとそのタグの記事のタグは、同期で sendo の消した印を受けて消える（Web では、戻せたら
   *   同期を 1 回頼む）
   */
  returnTagToCandidates(userId: string, tagId: string): Promise<void> {
    return this.#readForUser(userId, (session) => deleteTag(this.#ctx.api, tagId, session));
  }

  /**
   * 読書の記録の期間の集計を sendo から読む（Dashboard の画面。docs/decisions/dashboard.md の 2・5）。切り口ごと
   * の 3 回を 1 つの読み込みにし、手元には置かない。
   *
   * - userId は、画面が読み始めたときの手元のユーザー。手元のユーザーが userId でなければ読まない
   * - 読む前に、sendo のセッションのユーザーを確かめる（docs/decisions/local-first.md の 6）。違えば、手元を
   *   消してそのユーザーに替え（ユーザーの切り替えと同じ）、読まない
   * - 読んでいる途中に手元の DB を消した（ログアウト、ユーザーの切り替え）か、手元のユーザーが替わったら、
   *   答えを返さない
   * - 読み終えたら、返す前にもう一度 sendo のセッションのユーザーを確かめる。読む前の確かめから 3 回が届く
   *   までの間に、別のタブで別のユーザーにログインし直されると、クッキーはその人のものになり、別の人の集計か、
   *   2 人の答えが混ざったものが返る。違えば答えを捨て、読む前と同じく手元を消してそのユーザーに替える。
   *   確かめが届かなければ、その失敗（ApiError の network など）で投げ、答えは返さない。確かめは 2 回なので、
   *   その間に B に替わって A に戻った（3 回が B として答えられた）ときは見分けられない
   *
   * ユーザーが替わったときは、どれも code が account_changed の ApiError（unauthorized）で投げる。手元には
   * 書かず、積んである操作とも関わらないので、同期の列には並ばない
   */
  summarizeReading(userId: string, query: ReadingSummaryQuery): Promise<ReadingSummary> {
    return this.#readForUser(
      userId,
      (session) => readReadingSummary(this.#ctx.api, query, session),
      { recheck: true },
    );
  }

  /**
   * 利用者の健全性の指標の今の判定を sendo から読む（Dashboard の Issues のタブ。
   * docs/decisions/dashboard-issues.md の 8）。手元には置かない。読む前の確かめと、ユーザーが替わったときの扱いは
   * summarizeReading と同じ（どれも code が account_changed の ApiError（unauthorized）で投げる）。読み終えたあとの
   * 確かめ直しはしない（sendo-feed/sendo-reader#452 は Reading の集計だけを直した。サイドバーの印の裏の読み込み
   * （dashboard-issues.md の 7）も同じ窓口を使うので、広げるなら別に決める）
   */
  checkUserHealth(userId: string, query: UserHealthQuery): Promise<UserHealth> {
    return this.#readForUser(userId, (session) => readUserHealth(this.#ctx.api, query, session));
  }

  /**
   * sendo にしかないものを、画面が読み始めたときのユーザー（userId）として読む（Dashboard の画面。
   * docs/decisions/dashboard.md の 2）。手元のユーザーが userId でなければ読まない。読む前に sendo のセッションの
   * ユーザーを確かめ、違えば手元を消してそのユーザーに替える。読んでいる途中に手元の DB を消したか、手元のユーザーが
   * 替わったら、答えを返さない。
   *
   * recheck なら、読み終えたあとにもう一度 sendo のセッションのユーザーを確かめ、違えば答えを捨てて手元をそのユーザー
   * に替える（Reading の集計。送って書いたもの（タグを作る、候補に戻す）は、書いたあとに確かめても取り消せないので
   * 確かめ直さない）
   */
  async #readForUser<T>(
    userId: string,
    read: (session: AbortSignal) => Promise<T>,
    { recheck = false }: { recheck?: boolean } = {},
  ): Promise<T> {
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    const current = () => !session.aborted && this.#ctx.user?.id === userId;
    const confirm = async () => {
      if (!current()) throw sessionEnded();
      try {
        await this.#ctx.confirmSameUser(session);
      } catch (error) {
        if (!current()) throw sessionEnded();
        throw error;
      }
      if (!current()) throw sessionEnded();
    };
    await confirm();
    let result: T;
    try {
      result = await read(session);
    } catch (error) {
      if (!current()) throw sessionEnded();
      throw error;
    }
    if (recheck) await confirm();
    if (!current()) throw sessionEnded();
    return result;
  }
}

/**
 * 送っている途中で手元の DB を消した（ログアウト、ユーザーの切り替え）か、押したときのユーザーと
 * 違うので、送らなかった
 */
function sessionEnded(): ApiError {
  return new ApiError(
    "unauthorized",
    "ユーザーが替わったので送らなかった",
    undefined,
    ACCOUNT_CHANGED,
  );
}

/** 候補への操作の失敗を、ワーカーを越えて渡せる形にする */
function toCandidateFailure(error: unknown): Extract<TagCandidateResult, { ok: false }> {
  if (error instanceof ApiError) {
    return {
      ok: false,
      kind: error.kind,
      message: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
    };
  }
  // ApiError でない失敗（不具合など）は、届かなかったのではないので server にする
  return { ok: false, kind: "server", message: String(error) };
}
