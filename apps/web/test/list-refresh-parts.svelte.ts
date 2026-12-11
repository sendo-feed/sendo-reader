import { ListRefresh, type ListRefreshSource } from "../src/lib/list/list-refresh.svelte";

/** 一覧の部品と同じ形で、引いて更新（ListRefresh）をつなぐ。一覧の欄に付けた attach に指の動きを届ける */
export class ListRefreshLike {
  generation = 0;
  top = true;
  /** 手元の一覧を読み直した回数 */
  reloads = 0;
  /** 次の読み直しで投げる失敗 */
  failNext: Error | null = null;
  readonly node = new EventTarget();
  readonly refresh: ListRefresh;
  readonly destroy: () => void;

  constructor(client: ListRefreshSource) {
    this.refresh = new ListRefresh(
      { client },
      {
        reload: async () => {
          this.reloads += 1;
          const error = this.failNext;
          this.failNext = null;
          if (error !== null) throw error;
          this.generation += 1;
        },
        generation: () => this.generation,
        atTop: () => this.top,
      },
    );
    this.destroy = this.refresh.attach(this.node as HTMLElement).destroy;
  }

  /** 一覧の先頭で、指を dy だけ下に引いて離す */
  pull(dy: number): void {
    this.node.dispatchEvent(touch("touchstart", [100, 100]));
    this.node.dispatchEvent(touch("touchmove", [100, 110]));
    this.node.dispatchEvent(touch("touchmove", [100, 100 + dy]));
    this.node.dispatchEvent(touch("touchend", null));
  }
}

function touch(type: string, at: readonly [number, number] | null): Event {
  const event = new Event(type, { cancelable: true });
  const touches = at === null ? [] : [{ clientX: at[0], clientY: at[1], identifier: 0 }];
  Object.defineProperties(event, {
    touches: { value: touches },
    changedTouches: { value: touches },
  });
  return event;
}
