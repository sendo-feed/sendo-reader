// 一覧（manage-tags.svelte.ts）は $state などのルーンを使う。ルーンの型は svelte が持つ
/// <reference types="svelte" />
import { ApiError, type Tag, type TagCandidate } from "@sendo-reader/core";
import { describe, expect, test, vi } from "vitest";
import { describeError } from "../src/lib/errors";
import { ManageTagLists } from "../src/lib/manage/manage-tags.svelte";

// errors.ts が読み込むアカウントの窓口は、読み込むときに同じオリジンの API の場所を決める
vi.hoisted(() => {
  Object.assign(globalThis, { location: { href: "https://reader.test/" } });
});

/**
 * Manage semantic tags の候補と手元のタグの読み込み（lib/manage/manage-tags.svelte.ts）。画面
 * （routes/ManageTags.svelte）と同じく、開いたときに両方を読み、Reload やタグの変化で読み直す。答えの順は
 * テストから決める
 */

function candidate(key: string, count: number): TagCandidate {
  return { key, count } as TagCandidate;
}

function tag(name: string): Tag {
  return { id: `tag-${name}`, name, description: "", createdAt: 0 };
}

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function setup() {
  const candidateReads: Pending<TagCandidate[]>[] = [];
  const tagReads: Pending<Tag[]>[] = [];
  const client = {
    listTagCandidates: () =>
      new Promise<TagCandidate[]>((resolve, reject) => candidateReads.push({ resolve, reject })),
    listTags: () => new Promise<Tag[]>((resolve, reject) => tagReads.push({ resolve, reject })),
  };
  const hooks = { candidatesRead: vi.fn(), tagsRead: vi.fn() };
  const lists = new ManageTagLists({ client }, hooks);
  return { lists, hooks, candidateReads, tagReads };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ManageTagLists の候補", () => {
  test("読んでいる間は loading、読めたら一覧を出して知らせる", async () => {
    const { lists, hooks, candidateReads } = setup();
    expect(lists.candidates).toBeNull();
    const loading = lists.loadCandidates();
    expect(lists.loading).toBe(true);
    candidateReads[0]?.resolve([candidate("go", 3)]);
    await loading;
    expect(lists.loading).toBe(false);
    expect(lists.candidates).toEqual([candidate("go", 3)]);
    expect(hooks.candidatesRead).toHaveBeenCalledTimes(1);
  });

  test("読めなかったら理由を出し、前の一覧のまま。読み直したら理由を消す", async () => {
    const { lists, hooks, candidateReads } = setup();
    const first = lists.loadCandidates();
    candidateReads[0]?.resolve([candidate("go", 3)]);
    await first;
    const error = new ApiError("network", "届かない");
    const failing = lists.loadCandidates();
    candidateReads[1]?.reject(error);
    await failing;
    expect(lists.loadError).toBe(describeError(error));
    expect(lists.loading).toBe(false);
    expect(lists.candidates).toEqual([candidate("go", 3)]);
    expect(hooks.candidatesRead).toHaveBeenCalledTimes(1);

    const retry = lists.loadCandidates();
    expect(lists.loadError).toBeNull();
    candidateReads[2]?.resolve([]);
    await retry;
    expect(lists.candidates).toEqual([]);
  });

  test("重なった読み直しは、あとに頼んだ答えだけを出し、先の答え・失敗では loading も変えない", async () => {
    const { lists, hooks, candidateReads } = setup();
    const older = lists.loadCandidates();
    const newer = lists.loadCandidates();
    candidateReads[0]?.reject(new Error("古い"));
    await older;
    expect(lists.loadError).toBeNull();
    expect(lists.loading).toBe(true);
    candidateReads[1]?.resolve([candidate("rust", 1)]);
    await newer;
    expect(lists.candidates).toEqual([candidate("rust", 1)]);
    expect(lists.loading).toBe(false);
    expect(hooks.candidatesRead).toHaveBeenCalledTimes(1);
  });
});

describe("ManageTagLists の手元のタグ", () => {
  test("読めたら一覧を出し、読んだタグを知らせる。読めなければ前の一覧のまま", async () => {
    const { lists, hooks, tagReads } = setup();
    const first = lists.loadTags();
    tagReads[0]?.resolve([tag("go")]);
    await first;
    expect(lists.tags).toEqual([tag("go")]);
    expect(hooks.tagsRead).toHaveBeenCalledWith([tag("go")]);

    const failing = lists.loadTags();
    tagReads[1]?.reject(new Error("読めない"));
    await failing;
    expect(lists.tags).toEqual([tag("go")]);
    expect(hooks.tagsRead).toHaveBeenCalledTimes(1);
  });

  test("重なった読み直しは、あとに頼んだ答えだけを出す", async () => {
    const { lists, hooks, tagReads } = setup();
    void lists.loadTags();
    void lists.loadTags();
    tagReads[1]?.resolve([tag("new")]);
    await flush();
    tagReads[0]?.resolve([tag("old")]);
    await flush();
    expect(lists.tags).toEqual([tag("new")]);
    expect(hooks.tagsRead).toHaveBeenCalledTimes(1);
  });
});
