# apps/web

画面（`apps/web/`）のファイルを変えるときだけ要る決まりと、`apps/web/` の中の地図。リポジトリ全体の決まり（core と画面の境界、画面はネットワークを待たない、記事のデータを信頼しない、テスト、変更の進め方）は、ルートの AGENTS.md にある。パスはリポジトリの根から書く。

## ディレクトリ

- `apps/web/src/`：画面（core は `@sendo-reader/core/web` だけを使う）。Service Worker は `apps/web/sw/`、コンテナのサーバーは `apps/web/server/`、画面を通したテストは `apps/web/e2e/`
  - `apps/web/src/routes/`：画面、`apps/web/src/components/`：部品
  - `apps/web/src/lib/`：画面の状態と処理。直下は土台だけ（`scripts/check-lib-layout.mjs`）
    - `apps/web/src/lib/app/`：起動、版の切り替え、読み込み直し。reader の外へページごと移るときは `ReaderState` の `leave` を使う
    - `apps/web/src/lib/reader/`：`Reader.svelte` のつなぎ。キー操作は `shortcuts.ts` の表に 1 行足す（ヘルプにも出る。動きは `shortcutActions`）
    - `apps/web/src/lib/list/`：記事の一覧
    - `apps/web/src/lib/article/`：記事の画面
    - `apps/web/src/lib/embeds/`：記事の埋め込み
    - `apps/web/src/lib/notifications/`：通知、push、ベル
    - `apps/web/src/lib/manage/`：購読とタグの管理、URL の保存
    - `apps/web/src/lib/settings/`：設定とアカウント
    - `apps/web/src/lib/dashboard/`：Dashboard
    - `apps/web/src/lib/system/`：System
- `apps/web/x-embed/`：埋め込みの隔離フレームのページ（docs/decisions/embeds.md）
- `apps/web/security-headers.ts`：CSP などのヘッダー（dev・preview と本番）
- 読み込み直すと消えるものを出す画面は、パスなら `apps/web/src/lib/reload-paths.ts` の `canReloadPage` に足し、窓などは出している間 `reloadGuard.hold()` で印を付ける
- 指の動き（スワイプなど）のしきい値と判定は `apps/web/src/lib/gestures.ts` に書く（ほかに書くと検査で落ちる）
- 開いたときや操作したときに読むものを足すなら、先に docs/decisions/performance.md の 1 を直す
- sendo が外に出すパスを足したら `apps/web/sendo-paths.ts` に足す。画面のルートはここと重ねない
- 色・余白・文字の大きさは `app.css` の変数、アイコンは `Icon.svelte`、sendo が中継した画像は `RemoteImage.svelte`、記事の本文は `ArticleBody.svelte` を使う

## コマンド

- `pnpm dev`：画面の dev サーバー。sendo のパスは手元の sendo に中継する
- `pnpm --filter @sendo-reader/web start:server`：コンテナのサーバーを手元で動かす
- `pnpm e2e`：画面を通したテスト（`pnpm build` のあとに）。速さの予算のテストは `pnpm e2e:performance`
- `pnpm --filter @sendo-reader/web lighthouse`：初回の読み込みを測る

## 守る規約

- 記事の PDF は、PDF.js で描き、ブラウザーの PDF ビューアーに渡さない。PDF.js のワーカーは `sendo-worker` のポリシーで画面の側が作り、XFA、scripting、文字の層、注釈の層は使わない。PDF の中のリンクは、`toSafeHttpUrl` を通るものだけを自前で重ねる。取った PDF は手元の DB にもキャッシュにも置かない（`docs/decisions/pdf.md`）
- 通知の中身（タイトルと本文）は、Service Worker が文字のまま通知に出すだけにする。画面に渡さず、手元の DB、IndexedDB、ログ、Service Worker のキャッシュに入れない。IndexedDB に覚えるのは `tag` と覚えた時刻だけ（`docs/decisions/push-receive.md` の 6）
- ログインは sendo のセッションのクッキーで行う（`docs/decisions/local-first.md` の 6）。リクエストに `Authorization` を付けない。アクセストークンなど sendo が返す秘密は、画面に一度出すだけにし、手元の DB、ログ、エラーの表示、URL、Service Worker のキャッシュに入れない
- CSP を緩めない（`apps/web/security-headers.ts`）。インラインのスクリプト、`eval`、テンプレートの `style` 属性（本番の CSP で止まる。`style:` ディレクティブか CSS のクラスを使う）、ほかのオリジンへの通信を使わない。緩める必要が出たら、`docs/decisions/local-first.md` を直してから変える。例外は、`frame-src` に記事の中の埋め込み（X の投稿、YouTube の動画、Speaker Deck のスライド）の隔離フレームのオリジンを 1 つ足すことだけ（`docs/decisions/embeds.md`）。サービスが増えても、足すのはこの 1 つのまま
- `apps/web/src` の部品（`.svelte`）の `$effect` は、決めた数（`scripts/effect-budget.json`）より多くしない。超えたら処理を `lib/` のコントローラーに分ける。一覧を上げるのは、行数の予算と同じ `size-budget-raise` のラベル（人間だけが付ける。`scripts/check-effect-budget.mjs`）
- `apps/web/src` の `components/`、`routes/` のファイル（部品と `.ts`）から core の窓口（`reader.client`）を直に呼ばない。`lib/` のコントローラーを通す。今呼んでいる部品は一覧（`scripts/client-call-budget.json`）の数より増やさない。一覧を上げるのは同じ `size-budget-raise` のラベル（`scripts/check-client-calls.mjs`）
- Svelte の `generics="…"` の中に `{` を書かない（Biome が解析に失敗する）。型に名前を付けてから使う
