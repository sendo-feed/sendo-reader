import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // 画面の状態（*.svelte.ts。$state などのルーンを使う）も読み込めるようにする
  // Svelte をクライアントの形で読み、クライアントの実行環境で動かす（サーバーの形では $effect が動かず、
  // 画面と同じ道（effect の中で読み直しを始める）で確かめられない）
  plugins: [svelte({ dynamicCompileOptions: () => ({ generate: "client" }) })],
  ssr: { resolve: { conditions: ["browser", ...defaultServerConditions] } },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
