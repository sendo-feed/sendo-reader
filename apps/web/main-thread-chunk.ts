/**
 * 最初の画面が読む JS を、1 つのチャンクにまとめる Vite のプラグイン（docs/decisions/performance.md の 1）。
 *
 * rolldown は、入口と、開いたときに読み込む画面（購読の管理、設定など）の両方が使うモジュールを、使う画面の
 * 組ごとに別のチャンク（Icon-*.js、format-*.js など）に分ける。最初の画面はそれらをすべて読むので、分けても
 * 読む量は減らず、チャンクどうしの import と export、別々に gzip することの分だけ、画面のスレッドの JS が
 * 増える（gzip 後 約 1.7KB）。そこで、入口（src/main.ts）から静的に import するモジュールを、1 つのグループ
 * （app-*.js）に入れる。入口（src/main.ts）もこのグループに入るので、index.html が読む JS は app-*.js の
 * 1 つになる（vite.config.ts で modulepreload の polyfill を入れないため、入口のチャンクを別に作らない）。
 *
 * - たどるのは静的な import だけ。開いたときに読み込む画面（動的な import）は、今までどおり別のチャンクになり、
 *   app-*.js から使うものを import する
 * - core の入口（packages/core/src/index.ts）は、すべての処理を export し直すだけのファイルなので、その先は
 *   たどらない。たどると、最初の画面が使わない処理（System の画面だけが使う admin.ts など）まで、モジュールごと
 *   app-*.js に入る。core の入口から最初の画面が使うものは、グループに入れたモジュールの依存として入る
 *   （includeDependenciesRecursively の既定）
 * - 入口を含まないビルド（ワーカーなど）では、何もしない。ビルドのたびに数え直す
 *
 * 大きさは `pnpm size` が数える（scripts/check-size.mjs。index.html が読む JS と modulepreload の和）
 */
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const ENTRY = fileURLToPath(new URL("./src/main.ts", import.meta.url));
const CORE_BARREL = fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url));

interface ChunkingContext {
  getModuleInfo(id: string): { importedIds: readonly string[] } | null;
}

/** 入口から静的な import でたどれるモジュール（core の入口の先はたどらない） */
export function staticallyImported(ctx: ChunkingContext): Set<string> {
  const found = new Set<string>();
  if (ctx.getModuleInfo(ENTRY) === null) return found;
  const stack = [ENTRY];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (found.has(id)) continue;
    found.add(id);
    if (id === CORE_BARREL) continue;
    stack.push(...(ctx.getModuleInfo(id)?.importedIds ?? []));
  }
  return found;
}

export function mainThreadChunkPlugin(): Plugin {
  let modules: Set<string> | null = null;
  return {
    name: "sendo-reader:main-thread-chunk",
    apply: "build",
    buildStart() {
      modules = null;
    },
    config: () => ({
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                {
                  name: (id: string, ctx: ChunkingContext) => {
                    modules ??= staticallyImported(ctx);
                    return modules.has(id) ? "app" : null;
                  },
                },
              ],
            },
          },
        },
      },
    }),
  };
}
