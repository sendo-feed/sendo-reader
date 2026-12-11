import { ACCOUNT_CHANGED, ApiError, type CreatedTag, type Tag } from "@sendo-reader/core";
import type { ReaderClient } from "@sendo-reader/core/web";
import { describe, expect, test, vi } from "vitest";
import { reloadGuard } from "../src/lib/app/reload-guard.svelte";
import { TagCreateForm } from "../src/lib/manage/tag-create-form.svelte";

// errors.ts が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/** 返すのを止めておける Promise */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const ME = "user-1";

interface Call {
  userId: string;
  name: string;
  description: string;
  reply: ReturnType<typeof deferred<CreatedTag>>;
}

/**
 * 代表のワーカーの窓口のにせもの。createNamedTag は、テストが答えるまで返さない。clear() は
 * ログアウトとユーザーの切り替え（onCleared の知らせ）
 */
function client() {
  const calls: Call[] = [];
  const cleared = new Set<() => void>();
  const fake = {
    createNamedTag: (userId: string, name: string, description: string) => {
      const reply = deferred<CreatedTag>();
      calls.push({ userId, name, description, reply });
      return reply.promise;
    },
    onCleared: (listener: () => void) => {
      cleared.add(listener);
      return () => cleared.delete(listener);
    },
  } as unknown as ReaderClient;
  return {
    fake,
    calls,
    listeners: cleared,
    clear() {
      for (const listener of cleared) listener();
    },
  };
}

function tag(name: string, description = ""): Tag {
  return { id: `tag-${name}`, name, description, createdAt: 0 };
}

/** 待っている Promise の続きを流す */
async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function setup() {
  const c = client();
  const created = vi.fn();
  const form = new TagCreateForm({ client: c.fake }, created);
  return { ...c, form, created };
}

describe("名前と説明を打ってタグを作る欄", () => {
  test("作っている間は押せず、作れたら入力を消して onCreated を呼び、読み込み直しの印を外す", async () => {
    const { form, calls, created } = setup();
    expect(form.canSubmit).toBe(false);
    expect(reloadGuard.held).toBe(false);
    form.name = " Go ";
    form.description = "プログラミング言語の Go";
    expect(form.canSubmit).toBe(true);
    expect(reloadGuard.held).toBe(true);

    const submitting = form.submit(ME);
    expect(form.creating).toBe(true);
    expect(form.canSubmit).toBe(false);
    // 前後の空白を除いた値を、押したときのユーザーで送る
    expect(calls.map((c) => [c.userId, c.name, c.description])).toEqual([
      [ME, "Go", "プログラミング言語の Go"],
    ]);
    // 作っている間にもう一度押しても、送らない
    await form.submit(ME);
    expect(calls).toHaveLength(1);

    calls[0]?.reply.resolve({ created: true, tag: tag("Go", "プログラミング言語の Go") });
    await submitting;
    expect(form.creating).toBe(false);
    expect(form.name).toBe("");
    expect(form.description).toBe("");
    expect(form.message).toBeNull();
    expect(created).toHaveBeenCalledTimes(1);
    expect(reloadGuard.held).toBe(false);
    form.dispose();
  });

  test("名前が空か前後の空白だけの間は押せない", () => {
    const { form } = setup();
    form.name = " 　 ";
    form.description = "説明";
    expect(form.canSubmit).toBe(false);
    form.dispose();
  });

  test("境界のちょうど：64 と 140 コードポイントは送り、65、141、制御文字は送らずに理由を出す", async () => {
    const { form, calls } = setup();
    form.name = "a".repeat(64);
    form.description = "説".repeat(140);
    void form.submit(ME);
    expect(calls).toHaveLength(1);
    calls[0]?.reply.resolve({ created: true, tag: tag("a".repeat(64)) });
    await flush();

    for (const [name, description, text] of [
      ["a".repeat(65), "", "名前は 64 文字までです。"],
      ["Go", "説".repeat(141), "説明は 140 文字までです。"],
      ["G\u0007o", "", "名前に使えない文字（改行や制御文字など）が入っています。"],
      ["Go", "a\u0000", "説明に使えない文字（改行や制御文字など）が入っています。"],
    ] as const) {
      form.name = name;
      form.description = description;
      await form.submit(ME);
      expect(form.message).toEqual({ kind: "error", text });
      // 入力は残す
      expect(form.name).toBe(name);
    }
    expect(calls).toHaveLength(1);
    // 打ち直したら、理由は消える
    form.name = "Go";
    expect(form.message).toBeNull();
    form.dispose();
  });

  test("同じ名前の既存のタグが返ったら、入力を消して、そのまま使うことを出す", async () => {
    const { form, calls, created } = setup();
    form.name = "GO";
    form.description = "プログラミング言語の Go";
    const submitting = form.submit(ME);
    calls[0]?.reply.resolve({ created: false, tag: tag("go") });
    await submitting;
    expect(form.name).toBe("");
    expect(form.description).toBe("");
    expect(form.message).toEqual({
      kind: "info",
      text: "既存のタグ「go」をそのまま使います。説明は変えていません。",
    });
    expect(created).toHaveBeenCalledTimes(1);

    // 説明を打っていなければ、説明のことは添えない
    form.name = "GO";
    const again = form.submit(ME);
    calls[1]?.reply.resolve({ created: false, tag: tag("go") });
    await again;
    expect(form.message).toEqual({ kind: "info", text: "既存のタグ「go」をそのまま使います。" });
    // 次に押したら消える
    form.name = "Rust";
    void form.submit(ME);
    expect(form.message).toBeNull();
    form.dispose();
  });

  test("失敗したら入力を残して理由を出す（上限、届かない、401、400）", async () => {
    const { form, calls, created } = setup();
    const failures = [
      [
        new ApiError("conflict", "too many", 409, "tag_limit_reached"),
        "作れませんでした。タグは 100 個まで作れます。",
      ],
      [
        new ApiError("network", "fetch failed"),
        "作れませんでした。sendo に届きません。通信を確かめてください。",
      ],
      [
        new ApiError("unauthorized", "401", 401),
        "作れませんでした。ログインが切れました。ログインし直してください。",
      ],
      [
        new ApiError("invalid", "bad name", 400, "invalid_request"),
        "名前か説明が決まりに合わないため、作れませんでした。",
      ],
    ] as const;
    for (const [i, [error, text]] of failures.entries()) {
      form.name = "Go";
      form.description = "プログラミング言語の Go";
      const submitting = form.submit(ME);
      calls[i]?.reply.reject(error);
      await submitting;
      expect(form.message).toEqual({ kind: "error", text });
      expect(form.name).toBe("Go");
      expect(form.description).toBe("プログラミング言語の Go");
      expect(form.creating).toBe(false);
      // 入力が残っている間は、読み込み直さない
      expect(reloadGuard.held).toBe(true);
    }
    expect(created).not.toHaveBeenCalled();
    form.dispose();
    expect(reloadGuard.held).toBe(false);
  });

  test("送っている間にログアウトかユーザーの切り替えを知ったら、入力も結果も捨てる", async () => {
    const { form, calls, created, clear } = setup();
    form.name = "Go";
    form.description = "前のユーザーの説明";
    const submitting = form.submit(ME);
    clear();
    expect(form.name).toBe("");
    expect(form.description).toBe("");
    expect(form.creating).toBe(false);
    expect(reloadGuard.held).toBe(false);
    // あとから届いた結果は使わない
    calls[0]?.reply.resolve({ created: false, tag: tag("Go") });
    await submitting;
    expect(form.message).toBeNull();
    expect(created).not.toHaveBeenCalled();
    form.dispose();
  });

  test("core が account_changed で断ったら（知らせより先に届いた）、入力も結果も捨てる", async () => {
    const { form, calls, created } = setup();
    form.name = "Go";
    form.description = "前のユーザーの説明";
    const submitting = form.submit(ME);
    calls[0]?.reply.reject(
      new ApiError(
        "unauthorized",
        "ユーザーが替わったので送らなかった",
        undefined,
        ACCOUNT_CHANGED,
      ),
    );
    await submitting;
    expect(form.name).toBe("");
    expect(form.description).toBe("");
    expect(form.message).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(reloadGuard.held).toBe(false);
    form.dispose();
  });

  test("送っている間に外し、そのあと失敗しても、読み込み直しの印を付け直さない", async () => {
    const { form, calls } = setup();
    form.name = "Go";
    const submitting = form.submit(ME);
    form.dispose();
    expect(reloadGuard.held).toBe(false);
    calls[0]?.reply.reject(new ApiError("network", "fetch failed"));
    await submitting;
    expect(reloadGuard.held).toBe(false);
  });

  test("外したら、知らせの受け取りと読み込み直しの印を外す", () => {
    const { form, listeners } = setup();
    form.name = "Go";
    expect(reloadGuard.held).toBe(true);
    form.dispose();
    expect(listeners.size).toBe(0);
    expect(reloadGuard.held).toBe(false);
  });
});
