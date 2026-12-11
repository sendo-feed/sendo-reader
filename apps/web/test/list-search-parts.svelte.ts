import { flushSync } from "svelte";
import { ListSearch, type ListSearchSource } from "../src/lib/list/list-search.svelte";

/**
 * 一覧の部品（components/ArticleList.svelte）と同じ形で、検索と言葉のベル（ListSearch）をつなぐ。部品と
 * 同じく、初期化の中でコントローラーを作って connect で effect を作る。探す（onsearch）と URL の言葉が替わり、
 * 部品の search もそれにそろう（Reader が router.searchQuery を渡す）。ArticleList.svelte の検索の effect を
 * 足すか並べ替えたら、ここも直す
 */
export class ListSearchLike {
  /** 検索の画面で探している言葉（検索でなければ null） */
  search = $state<string | null>("");
  userId = $state<string | undefined>("u1");
  /** 探した言葉（順に） */
  readonly searches: string[] = [];
  readonly controller: ListSearch;
  readonly destroy: () => void;

  constructor(client: ListSearchSource) {
    let controller: ListSearch | undefined;
    this.destroy = $effect.root(() => {
      controller = new ListSearch(
        { client },
        {
          search: () => this.search,
          onsearch: (query) => {
            this.searches.push(query);
            this.search = query;
          },
          userId: () => this.userId,
        },
      );
      controller.connect();
    });
    if (controller === undefined) throw new Error("ListSearch を作れなかった");
    this.controller = controller;
    flushSync();
  }

  /** 入力に打つ（部品の oninput と同じ） */
  type(value: string): void {
    this.controller.input(value);
    flushSync();
  }

  /** 別の画面から、探す言葉か画面が替わった（戻る・進む、別の一覧に移った） */
  navigate(search: string | null): void {
    this.search = search;
    flushSync();
  }
}
