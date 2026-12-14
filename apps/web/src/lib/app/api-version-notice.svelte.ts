/**
 * sendo に版が合わないと断られて送れないことの知らせ（docs/decisions/local-first.md の 7、ui.md の 5）。
 *
 * 断りの向き（core の ApiVersionRefusal）から、どれが古いかを見分ける。
 * - server_outdated：sendo が古い
 * - client_outdated、invalid_api_version：/version.json を取り、画面の版と比べる。違えば画面が古いので、
 *   新しい版を確かめる時と同じ確かめに任せ（lib/app/app-update.ts）、この知らせは出さない。同じなら、
 *   代表のタブが送ったものなら、ほかのタブに古い版かを聞き（下）、古いタブがあれば「ほかのタブを読み込み直すか閉じる」、なければ
 *   reader のコンテナが古い（invalid_api_version なら不具合）とする。/version.json を取れなければ見分けず、
 *   知らせも出さない（次に断られたときに取り直す）。画面のスレッドの窓口（watchedFetch）で断られたものは、
 *   このタブが自分の版で送ったので、ほかのタブには聞かない
 *
 * 代表のタブだけが古い場合に気づけるよう、タブどうしで BroadcastChannel を使う。聞かれたタブは、代表の
 * タブ（sendo に送っているタブ）のときだけ、自分も /version.json を取り、自分の版と違えば（自分が古ければ）
 * 答える。代表でないタブが古くても、同期は止まらないので答えない。どのタブが代表かは core が知らせる
 * （ReaderClient の leader）。少し待っても答えがなければ、古いタブはないとする。このタブが代表なら、
 * 断られたのは自分の版なので聞かない。聞いている間に代表が替わったら（代表のタブを閉じた）、答えたのが
 * 前の代表かもしれず、答えがないのも閉じたためかもしれないので、見分けず、知らせも出さない（新しい代表が
 * すぐ同期し、次に断られたときに見分け直す）。代表が分からない間（ロックを取って DB を開いている）も同じ。
 * ワーカーを止めたタブ（ページを移る前や bfcache に入るとき。移れずにページが残っても）は、代表が分からない
 * 扱いになり、答えない。
 * 古い版の画面は、代表でなくても答えるので、それが開いている間は、代表でない古いタブにも答えられうる
 *
 * 知らせは、同期か、このタブの sendo に届かないとできない操作が通ったら消す（passed）。ログアウトと
 * ユーザーの切り替えでも消す。閉じた印（Dismiss）は画面のメモリーにだけ持ち、種類が替わったらまた出す。
 * 見分けている途中で通ったか、次の断りが来たら、前の見分けの結果は使わない
 */
import type { ApiVersionRefusal } from "@sendo-reader/core";
import type { ReaderLeader } from "@sendo-reader/core/web";
import { type AppVersion, sameVersion, serverVersion } from "./app-update";

/** どれが古いか。sendo、reader のコンテナ、reader のコンテナの不具合、代表のタブ（ほかのタブ） */
export type ApiVersionKind = "sendo" | "reader" | "bug" | "tab";

const REMAINS = "この端末の操作は残り、新しくすると送られます。";

/** 知らせの文。手元にユーザーがないとき（ログインの前）は、残す操作がないので最後の文を除く */
export function apiVersionMessage(kind: ApiVersionKind, signedIn: boolean): string {
  const [text, rest] = (
    {
      sendo: ["sendo の版が古いため、同期できません。sendo を新しくしてください。", REMAINS],
      reader: [
        "sendo-reader の版が古いため、同期できません。sendo-reader を新しくしてください。",
        REMAINS,
      ],
      bug: [
        "sendo-reader の不具合のため、同期できません。sendo-reader を新しくしてください。",
        "この端末の操作は残ります。",
      ],
      tab: [
        "古い版の sendo-reader のタブが開いているため、同期できません。ほかのタブを読み込み直すか閉じてください。",
        "",
      ],
    } satisfies Record<ApiVersionKind, readonly [string, string]>
  )[kind];
  return signedIn ? text + rest : text;
}

/** 使うものだけを、形で受ける（テストでは、にせものを渡す） */
export interface ApiVersionEnvironment {
  version: AppVersion;
  fetch: (path: string, init: RequestInit) => Promise<Response>;
  /** ほかのタブと話す口（使えないブラウザーでは null） */
  channel: Pick<
    BroadcastChannel,
    "postMessage" | "addEventListener" | "removeEventListener"
  > | null;
  /** 画面が古いと分かった。新しい版を確かめる時と同じ確かめをすぐ行う */
  outdated: () => void;
  /** ほかのタブの答えを待つ時間（ミリ秒） */
  waitMs: number;
  /** 今の代表（core の ReaderClient の leader。ワーカーのない画面と、分からない間は null） */
  leader: () => ReaderLeader | null;
}

const ASK = "old?";
const OLD = "old";

export class ApiVersionNotice {
  kind = $state<ApiVersionKind | null>(null);
  dismissed = $state(false);
  #env: ApiVersionEnvironment | null = null;
  /** 断りと通ったことを数える。見分けている途中で増えたら、その見分けの結果は使わない */
  #round = 0;

  connect(env: ApiVersionEnvironment): void {
    this.#env = env;
    env.channel?.addEventListener("message", (event) => {
      // 答えるのは代表のタブだけ。/version.json を取っている間に代表でなくなったら答えない
      if ((event as MessageEvent).data !== ASK || env.leader()?.self !== true) return;
      void this.#isOld(env).then((old) => {
        if (old && env.leader()?.self === true) env.channel?.postMessage(OLD);
      });
    });
  }

  /** 出している知らせ（閉じていれば null） */
  get visible(): ApiVersionKind | null {
    return this.dismissed ? null : this.kind;
  }

  /**
   * 断られた。どれが古いかを見分けて知らせる。/version.json を取れずに見分けられなかったら false を返す。
   * askTabs が false なら（このタブが自分の版で送ったもの）、ほかのタブには聞かない
   */
  async refused(refusal: ApiVersionRefusal, askTabs = true): Promise<boolean> {
    const round = ++this.#round;
    const env = this.#env;
    if (refusal === "server_outdated") {
      this.#set("sendo");
      return true;
    }
    if (env === null) return false;
    const server = await serverVersion(env);
    if (round !== this.#round) return true;
    if (server === null) {
      // 見分けられないので、前に見分けた知らせも出さない（今の断りに当たるかが分からない）
      this.#set(null);
      return false;
    }
    if (!sameVersion(server, env.version)) {
      // 画面が古い。新しい版の知らせと読み込み直しに任せる
      this.#set(null);
      env.outdated();
      return true;
    }
    const tab = askTabs ? await this.#askOld(env) : false;
    if (round !== this.#round) return true;
    // 聞いている間に代表が替わった（か、代表が分からない）。前に見分けた知らせも出さない
    if (tab === null) this.#set(null);
    else this.#set(tab ? "tab" : refusal === "client_outdated" ? "reader" : "bug");
    return true;
  }

  /** 同期か、sendo に届かないとできない操作が通った。ログアウトとユーザーの切り替えでも呼ぶ */
  passed(): void {
    this.#round += 1;
    this.#set(null);
  }

  dismiss(): void {
    this.dismissed = true;
  }

  #set(kind: ApiVersionKind | null): void {
    if (kind === this.kind) return;
    this.kind = kind;
    this.dismissed = false;
  }

  async #isOld(env: ApiVersionEnvironment): Promise<boolean> {
    const server = await serverVersion(env);
    return server !== null && !sameVersion(server, env.version);
  }

  /**
   * 代表のタブに、古い版かを聞く。少し待っても答えがなければ false。このタブが代表なら聞かずに false。
   * 代表が分からないか、聞いている間に替わったら null（見分けない）
   */
  #askOld({ channel, waitMs, leader }: ApiVersionEnvironment): Promise<boolean | null> {
    if (channel === null) return Promise.resolve(false);
    const asked = leader();
    if (asked === null) return Promise.resolve(null);
    if (asked.self) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (old: boolean) => {
        channel.removeEventListener("message", onMessage);
        clearTimeout(timer);
        resolve(leader()?.id === asked.id ? old : null);
      };
      const onMessage = (event: Event) => {
        if ((event as MessageEvent).data === OLD) done(true);
      };
      const timer = setTimeout(() => done(false), waitMs);
      channel.addEventListener("message", onMessage);
      channel.postMessage(ASK);
    });
  }
}

export const apiVersionNotice = new ApiVersionNotice();

/** 412 の誤りのコードから、断りの向き（知らないコードは invalid_api_version。core の apiVersionRefusal と同じ） */
export function refusalOf(code: unknown): ApiVersionRefusal {
  return code === "server_outdated" || code === "client_outdated" ? code : "invalid_api_version";
}

/**
 * 画面のスレッドから sendo に送る fetch（アカウント、System、記事の PDF の窓口に渡す）。版で断られたら
 * 見分けて知らせ、版の確かめを通ったら（412 でも 5xx でもない応答）知らせを消す。応答はそのまま返す
 */
export async function watchedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status === 412) {
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    void apiVersionNotice.refused(
      refusalOf((body as { error?: { code?: unknown } })?.error?.code),
      false,
    );
  } else if (response.status < 500) apiVersionNotice.passed();
  return response;
}
