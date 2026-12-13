// Svelte の設定。Vite のプラグイン、svelte-check、エディタの拡張が読む。
// TypeScript は Svelte 5 がそのまま扱える（型の注釈だけを書き、enum などは使わない）。
// 部品はすべて runes モードで書く（runes を使わない部品も、旧来の書き方として扱わない）。旧来の書き方の部品が
// 1 つでもあると、そのための Svelte の処理が、最初の画面の JS に入る（docs/decisions/performance.md の 1）
export default { compilerOptions: { runes: true } };
