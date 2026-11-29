/**
 * 聞き直すきっかけ（つながった、画面が前に出た）を受け取る。止める関数を返す。テストで差し替える
 */
export type WakeEvents = (handlers: { online: () => void; visible: () => void }) => () => void;

/** ブラウザーの online と、画面が前に出たとき（visibilitychange で見えるようになった） */
export const browserWakeEvents: WakeEvents = ({ online, visible }) => {
  const onVisibility = () => {
    if (!document.hidden) visible();
  };
  window.addEventListener("online", online);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.removeEventListener("online", online);
    document.removeEventListener("visibilitychange", onVisibility);
  };
};

/**
 * GET /me の答えから、入口を出すかを決める。管理者で、sendo のセッションのユーザーが手元のユーザーと同じ
 * ときだけ（別のタブで別のユーザーにログインし直していたら、出さない。system.md の 1）
 */
export function showsAdminEntry(
  me: { user: { id: string }; isAdmin: boolean },
  localUserId: string | null,
): boolean {
  return me.isAdmin && localUserId !== null && me.user.id === localUserId;
}

/**
 * System の画面の入口を出すか（docs/decisions/system.md の 1）。サイドバーは常に出ているので、起動したとき、
 * 手元のユーザーが替わったとき（start を呼び直す）、画面が前に出たときに聞く。
 *
 * - ask は、管理者で、sendo のセッションのユーザーが手元のユーザーと同じときだけ true を返す
 * - 答えを待つ間は、前の答えのまま（ユーザーが替わったときは消してから聞く）。サイドバーは待たずに出す
 * - 聞けなければ（オフライン、sendo の失敗など）出さず、次につながったとき（online）に聞き直す
 * - 答えは手元に覚えない（画面のメモリーにだけ持ち、読み込み直すと聞き直す）
 */
export class AdminEntry {
  visible = $state(false);
  /** 聞いている途中（asking）か、答えを受け取ったか（answered）、聞けなかったか（failed） */
  status = $state<"asking" | "answered" | "failed">("asking");

  readonly #ask: (signal: AbortSignal) => Promise<boolean>;
  readonly #wake: WakeEvents;
  #controller: AbortController | null = null;
  /** 最後に聞いたとき、答えを受け取れなかったか（つながったら聞き直す） */
  #failed = false;

  constructor(
    ask: (signal: AbortSignal) => Promise<boolean>,
    wake: WakeEvents = browserWakeEvents,
  ) {
    this.#ask = ask;
    this.#wake = wake;
  }

  /** 聞き始める。前のユーザーの答えは捨てる。止める関数を返す（ユーザーが替わったとき、ログアウト、画面を離れるとき） */
  start(): () => void {
    this.visible = false;
    const unsubscribe = this.#wake({
      online: () => {
        if (this.#failed && this.#controller === null) void this.#check();
      },
      visible: () => {
        if (this.#controller === null) void this.#check();
      },
    });
    void this.#check();
    return () => {
      unsubscribe();
      this.#controller?.abort();
      this.#controller = null;
      this.#failed = false;
      this.visible = false;
    };
  }

  async #check(): Promise<void> {
    const controller = new AbortController();
    this.#controller = controller;
    this.#failed = false;
    this.status = "asking";
    try {
      const admin = await this.#ask(controller.signal);
      if (controller.signal.aborted) return;
      this.visible = admin;
      this.status = "answered";
    } catch {
      if (controller.signal.aborted) return;
      this.visible = false;
      this.#failed = true;
      this.status = "failed";
    } finally {
      if (this.#controller === controller) this.#controller = null;
    }
  }
}
