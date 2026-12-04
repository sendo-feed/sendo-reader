# sendo-reader

Sendo の公式リーダー。`packages/core`（同期エンジン）と `apps/web`・`apps/mobile` のモノレポ。API の型は sendo の OpenAPI から生成する。

このファイルは AI エージェント（Claude Code、Codex など）共通の指示。開発は主に Claude Code で行い、Codex はおもにレビューに使う。

## 最初に読むもの

- [決定の残し方](docs/decisions/documentation.md)。決定文書を編集・レビューする前に必ず読む
- [決定の一覧](docs/decisions/README.md)と作業に関係する決定。ほかの文書と食い違ったら、決定を正とする
- サーバーとの約束ごと（認証、差分同期、設定の預かり方）は sendo の決定が正：`accounts.md`、`sync.md`、`settings.md`
- プロダクト全体の目的・進め方・技術構成は sendo リポジトリにある：
  - https://github.com/sendo-feed/sendo/tree/main/docs/decisions
  - https://github.com/sendo-feed/sendo/blob/main/docs/inception-deck.md
  - https://github.com/sendo-feed/sendo/blob/main/docs/tech-deck.md
  - https://github.com/sendo-feed/sendo/blob/main/docs/development-flow.md（開発の流れの図。sendo と sendo-reader に共通）
- モジュールの決まりは、そのファイルの先頭のコメントにある。触る前に読む

## 開発コマンド

- `pnpm install`：依存を入れる
- `pnpm check`：型チェック、lint、決定の参照の検査（`scripts/check-decision-refs.mjs`。sendo の決定への参照は、sendo の main を取る別のワークフロー `decision-refs.yml` で確かめる）、テストをまとめて実行する。変更したら、コミットの前に必ず通す
- `pnpm format`：整形して、直せる lint の指摘を直す（Biome。`.svelte` も対象）
- `pnpm dev`：画面の dev サーバー（http://localhost:5173）。sendo のパス（`apps/web/sendo-paths.ts` の一覧。本番と同じ。WebSocket の通知も）は、手元の sendo（sendo の `pnpm dev`、http://localhost:8787）に中継する。sendo は sendo の README のとおりに別に動かす
- `pnpm build`：画面をビルドし、コンテナのサーバーを `apps/web/dist-server/server.mjs` にバンドルする
- `pnpm --filter @sendo-reader/web start:server`：コンテナのサーバーを手元の Node で動かす（`pnpm build` のあとに。`SENDO_URL` で中継の先を、`PORT` で受けるポートを変える）。イメージは `docker build -t sendo-reader .`
- `pnpm size`：ビルドのあとに、画面のスレッドの JS（gzip 後 100KB）と、DB のワーカーの JS と wasm（550KB）が予算に収まるか確かめる
- `pnpm e2e`：画面を通したテスト（Playwright）。`pnpm build` のあとに動かす。本番のビルドを `vite preview` で開き、`/api` には `packages/core/test/fake-sendo.ts` の偽の sendo が答える。通知（WebSocket）はワーカーから開くので Playwright では横取りできず、`vite preview` の中継を通して `e2e/fake-updates.ts` の偽の通知のサーバー（ポート 8798）につなぐ。速さの予算（キャッシュ済みの起動から記事まで 1 秒、操作の反応 100ms）も、CPU を 4 倍遅くして確かめる
- `pnpm --filter @sendo-reader/web lighthouse`：初回の読み込みを Lighthouse で測り、`apps/web/.lighthouseci/` に残す（上限はまだ決めていない）。手元では `CHROME_PATH` に Chromium の場所を渡す
- sendo の API が変わったら、`pnpm --filter @sendo-reader/core api:fetch`（sendo の OpenAPI を `packages/core/src/api/openapi.json` に写す。既定は手元の sendo の `/api/v1/openapi.json`。`SENDO_OPENAPI` で、sendo の `spec/openapi.json` などの別のファイルか URL を指せる）と `pnpm --filter @sendo-reader/core api:generate`（`schema.gen.ts` を作る）を実行し、両方をコミットする。生成したファイルは手で直さない（CI で食い違いを検査している）

## ディレクトリ

- `packages/core/`：同期エンジンとローカル DB（UI に依存しない）。窓口は `packages/core/src/reader.ts` の `ReaderCore`、テストは `packages/core/test/`（偽の sendo が相手）
  - `packages/core/src/api/`：sendo の API。`/sync` の応答の形を扱うのは `sync-contract.ts` だけ
  - `packages/core/src/db/`：手元の DB（スキーマは足すだけ）。`packages/core/src/sync/`：差分同期と操作キュー
  - `packages/core/src/web/`：Web の実装（ワーカー、タブの間のやり取り）。やり取りの形（`protocol.ts`）の形か意味を変えたら `PROTOCOL_VERSION` を上げる（docs/decisions/local-first.md の 5）
  - `packages/core/src/content/`：記事の本文（信頼できない HTML を木にする、手元に置く量、書き出し）
  - `packages/core/src/online.ts`：sendo に届かないとできない操作（購読、タグの候補など）
  - `packages/core/src/bell-words.ts` と `packages/core/src/tag-input.ts` は sendo と同じ決まりにする。sendo が変えたら、ここと同じ値のテストを直す
- `apps/web/`：PWA（Svelte 5 ＋ Vite の SPA）。画面は `apps/web/src/`（`@sendo-reader/core/web` の窓口だけを使う）、Service Worker は `apps/web/sw/`、コンテナのサーバーは `apps/web/server/`、画面を通したテストは `apps/web/e2e/`
  - `apps/web/src/routes/`：画面、`apps/web/src/components/`：部品、`apps/web/src/lib/`：画面の状態と処理
  - `apps/web/x-embed/`：記事の中の埋め込みの隔離フレームのページ（docs/decisions/embeds.md）
  - `apps/web/security-headers.ts`：CSP などのヘッダー（dev・preview と本番の両方）
  - 読み込み直すと消えるものを出す画面を足したら、パスなら `apps/web/src/lib/reload-paths.ts` の `canReloadPage` に、パスで分からないもの（窓など）なら出している間 `reloadGuard.hold()` で印を付ける
  - reader の外へページごと移る操作を足したら、`ReaderState` の `leave` を使う（`apps/web/src/lib/back-forward-cache.ts`）
  - キーボードの操作を足したら、`apps/web/src/routes/Reader.svelte` と `apps/web/src/components/ShortcutHelp.svelte` の両方を直す
  - 開いたときや操作したときに読み込むものを足すなら、先に決定を直す（docs/decisions/performance.md の 1）
  - sendo が外に出すパスを足したら `apps/web/sendo-paths.ts` に足す。画面のルートはここと重ねない
  - 色・余白・文字の大きさは `app.css` の変数、アイコンは `Icon.svelte`、sendo が中継した画像は `RemoteImage.svelte`、記事の本文は `ArticleBody.svelte` を使う
- `scripts/`：手元と CI で動かす道具（Node で動く。`node:*` を使ってよい）
- apps/mobile：Capacitor（あとで作る）

## 言語

- 文書、コミットメッセージ、PR、レビューコメントは日本語で書く（一般に公開したら英語に切り替える）
- 識別子は英語
- 画面の文字は、短い呼び名を英語にする：画面の名前（All、Saved、Search、Settings）、操作の名前（Mark as read、Unread only、Sync now）、時刻（3h、2d、Today）。文になるもの（説明、確認、空のときの文、エラー）は日本語で書く

## コミットメッセージ

Conventional Commits を土台にする。全文は https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md

- 形式：`<type>(<scope>): <件名>`。type は feat ／ fix ／ docs ／ decision ／ refactor ／ perf ／ test ／ build ／ ci ／ chore ／ revert
- 本文には「なぜ」を書く
- `docs/decisions/` を変えるときは `decision(<テーマ>): …` にし、本文に何をなぜ変えたかを書く。ほかの変更とは分けて単独の PR にする（スカッシュマージで PR が1つのコミットになるため）
- `main` に force push しない

## 決定の扱い

- 決定は `docs/decisions/<テーマ>.md` にテーマごとに置き、今の決定だけを書く。決定が変わったらファイルを書き換え、古い内容は残さない
- 経緯を聞かれたら `git log -p -- docs/decisions/<テーマ>.md` を読んで答える
- 決定を変えるときは、その決定を参照する文書も検索して読み、影響する記述を現行の決定にそろえる
- 決定ファイルを足す・消す・改名する場合や、状態・概要が変わる場合は、`docs/decisions/README.md` の一覧も直す
- 決定を指すときは `docs/decisions/<テーマ>.md の N` と書く。sendo の決定は、同じ行のすぐ前に「sendo の 」を書くか、`https://github.com/sendo-feed/sendo/blob/main/` から始まる URL で書く（行をまたがない。リンクで書くときは URL にする）。sendo の OpenAPI から作ったファイルの中は、すべて sendo の決定として、それ以外でそう書かない参照は sendo-reader の決定として確かめる（`scripts/check-decision-refs.mjs`。sendo の決定で確かめるのは `node scripts/check-decision-refs.mjs --sendo <sendo のパス>`）

## AGENTS.md に書くもの

- AGENTS.md に書くのは、地図（1 項目 1〜2 行）と、モジュールをまたぐ規約だけにする
- モジュールの決まり（作り、守っていること、テストの道具）は、そのファイルの先頭のコメントに書く
- 機能を足しても、地図の 1 行で足りれば AGENTS.md を直さない
- モジュールの振る舞いを変えたら、そのファイルの先頭のコメントも直す
- 上限（`scripts/check-agents.mjs` の定数）を上げるときは、PR の説明に理由を書く。決定が書くと決めた文の項目は、印のコメントで 1 項目の上限から外す

## 守る規約

- 同期とローカル DB のロジックはすべて `packages/core` に入れる。`packages/core` は UI のフレームワーク（`svelte`）と `apps/` に依存しない（Biome の `noRestrictedImports` で検査している）
- `packages/core`、`apps/web/src` では `node:*` を使わない（ブラウザで動くため。Biome で検査している）。コンテナのサーバー（`apps/web/server`）は Node で動くので使ってよい
- 画面はネットワークを待たない。読み書きはローカル DB に対して行い、サーバーとは同期で揃える。例外は、sendo にしかないものを扱うアカウントの画面（設定、OAuth の許可の画面。`docs/decisions/account.md`）で、手元の DB に置かず、core の API の窓口（`createAccountApi`）で sendo に聞く。記事の翻訳を頼む操作も、sendo に届かないとできない（`docs/decisions/translation.md` の 6）。PDF の記事の PDF も、開いたときに sendo から取るので、届かないと出せない（取れなければ、抜いた文字の全文を出す。`docs/decisions/pdf.md` の 1・3）。この端末で通知を受ける操作（Settings と、ベルを付けたときの勧め）も、sendo とプッシュサービスに届かないとできない（`docs/decisions/notifications.md` の 1・3）。タグの候補の一覧、候補の却下、候補からタグを作ること、名前と説明を打ってタグを作ること、タグを消して候補に戻すこと（Manage semantic tags）も、sendo に届かないとできない（`docs/decisions/tags.md` の 4）。sendo の管理者が裏の仕事の実行状況を見る System の画面も、sendo に届かないと見られない（`docs/decisions/system.md` の 2）。読んだ記事と時間をふり返り、対処の要る問題を見る Dashboard の画面も、sendo に届かないと見られない（`docs/decisions/dashboard.md` の 2、`docs/decisions/dashboard-issues.md` の 8）。サイドバーの Dashboard の入口の印は、起動したときなどに裏で sendo に聞くが、画面は答えを待たず、届かなければ印を出さない（`docs/decisions/dashboard-issues.md` の 7）
- OpenAPI から生成したファイルは手で直さない。sendo の OpenAPI を直して生成し直す
- 記事のデータ（タイトル、要約、本文）は信頼できないデータとして扱う
  - `{@html}` を使わない（Biome の `noSvelteAtHtmlTags` で検査している）。本文の HTML は、sendo がサニタイズしてあっても信頼しない。core で、通すタグと属性だけの木にしてから（`src/content/parse.ts`）、専用の部品（`ArticleBody.svelte`）で出す。HTML の文字列を、画面に渡さない（`innerHTML` や `DOMParser` に入れない）
  - URL は `toSafeHttpUrl`（`packages/core`）を通し、http ／ https のものだけを `href` に入れる
  - 記事の PDF は、PDF.js で描き、ブラウザーの PDF ビューアーに渡さない。PDF.js のワーカーは `sendo-worker` のポリシーで画面の側が作り、XFA、scripting、文字の層、注釈の層は使わない。PDF の中のリンクは、`toSafeHttpUrl` を通るものだけを自前で重ねる。取った PDF は手元の DB にもキャッシュにも置かない（`docs/decisions/pdf.md`）
  - 通知の中身（タイトルと本文）は、Service Worker が文字のまま通知に出すだけにする。画面に渡さず、手元の DB、IndexedDB、ログ、Service Worker のキャッシュに入れない。IndexedDB に覚えるのは `tag` と覚えた時刻だけ（`docs/decisions/push-receive.md` の 6）
  - 画像の URL（記事の `thumbnailUrl`、フィードの `iconUrl`）は、sendo から受け取ったものをそのまま使う。組み立てない、書き換えない、中身（`url=` や `sig=`）を読まない（`docs/decisions/images.md`）。同じオリジンを指すかは、同期で受けるときに `toSameOriginUrl` で確かめる
- CSP を緩めない（`apps/web/security-headers.ts`）。インラインのスクリプト、`eval`、テンプレートの `style` 属性（本番の CSP で止まる。`style:` ディレクティブか CSS のクラスを使う）、ほかのオリジンへの通信を使わない。緩める必要が出たら、`docs/decisions/local-first.md` を直してから変える。例外は、`frame-src` に記事の中の埋め込み（X の投稿、YouTube の動画、Speaker Deck のスライド）の隔離フレームのオリジンを 1 つ足すことだけ（`docs/decisions/embeds.md`）。サービスが増えても、足すのはこの 1 つのまま
- ログインは sendo のセッションのクッキーで行う（`docs/decisions/local-first.md` の 6）。リクエストに `Authorization` を付けない。アクセストークンなど sendo が返す秘密は、画面に一度出すだけにし、手元の DB、ログ、エラーの表示、URL、Service Worker のキャッシュに入れない
- 速さの予算（`docs/decisions/performance.md`）を超える依存を足さない。足す前に `pnpm build && pnpm size` で確かめる
- Svelte の `generics="…"` の中に `{` を書かない（Biome が解析に失敗する）。型に名前を付けてから使う

## テスト

- 振る舞いを変える変更には、それを確かめるテストを足す
- テストは、本番と同じ道と順で呼ぶ。確かめたい処理は、本番の呼び出し元（core なら画面、コンテナのサーバーなら HTTP の要求）と同じ入口から、本番と同じ順と状態で呼ぶ（本番で別の操作のあとに呼ばれる処理は、その操作のあとに呼ぶ）。前提の状態は、本番でその処理が呼ばれるときと同じにする。本番の操作で手軽に作れるものはその操作で作り、作るのに手間のかかる状態や、失敗・割り込みを起こすときだけ、直接の書き込みや差し替えを使う。本番と違う道や順を通ると、本番でだけ起きる不具合をテストが通してしまうため
- 正常の流れに加えて、次のうち当てはまるものを入れる
  - 途中で失敗する：失敗したあとに何が残るか、やり直すと正しい状態に戻るか
  - 境界のちょうど：上限・下限と同じ値、ゼロ、空
  - ほかの操作と重なる：処理の途中に、利用者の操作、同期、別のタブからの頼みが入る

## 変更の進め方

流れの全体（段階、人間が判断する場所、止まる条件）は、sendo の[開発の流れ](https://github.com/sendo-feed/sendo/blob/main/docs/development-flow.md)に図にしてある。下の決まりとスキル（`.claude/skills/` の `create-issue`、`resolve-issue`、`review-loop`）、CONTRIBUTING.md が正本で、図はそこへの案内。この節、スキル、CONTRIBUTING.md の流れ（段階、人間が判断する場所、止まる条件）を変えたら、図も直す。図は sendo にあるので、sendo に図を直す PR を別に出す

- 作業の前に Issue を用意する。Issue が要るのは feat ／ fix ／ perf ／ 振る舞いが変わる refactor ／ decision。docs ／ ci ／ build ／ chore ／ test ／ 振る舞いを変えない refactor ／ Dependabot の PR には要らない
- 1 Issue ＝ 1 PR。1 本の PR に収まらない作業は、親 Issue（やりたいこと、やらないこと、サブ Issue の一覧と順番）とサブ Issue（PR と 1 対 1）に分ける。決定の変更は、それだけで 1 つの Issue（またはサブ Issue）にする
- 着手の判定：始める前に Issue を読み、「やりたいこと」「やらないこと」「受け入れ条件（確かめる入力と期待する結果、対象外）」が書かれていて、1 本の PR に収まることを確かめる。足りないときは始めず、足りない情報を人間に聞いて Issue に書き足す。ラベルや人間の了承は要らない。Issue はエージェントが書いてよい（テンプレートと同じ見出しで書く）。ただし、エージェントが Issue を作るときは、下書きを人間に見せて了承をもらってから作る（着手の了承や、やり直す前の Issue の見直しとは別で、新しく Issue を作るところだけ。Claude Code では `/create-issue` スキル）
- 単位の分け方：新しく持つ状態（手元の表、印、設定など）が 2 つ以上増え、片方の変化がもう片方に効く変更は、1 本の PR に収まりそうでも、着手の判定でサブ Issue に分ける。切るときは、受け入れ条件を書ける振る舞いごとに 1 本にし、使う側のない状態だけの PR は作らない。作り始めてから気づいたら、先に Issue を分ける。状態どうしの関わりが不具合になりやすく、1 本にまとめるとレビューで見つけきれないため
- 途中で受け入れ条件や範囲を変えたくなったら、先に Issue を直し、理由を添える。PR の説明だけを変えない
- すべての変更は下書きの PR で出す。`main` へは直接 push できない。Issue が要る変更の PR は、説明に `Closes #番号` を 1 つだけ書き、受け入れ条件を Issue から写す（正本は Issue）
- Codex に出す前に（下書きの PR を作る前に）自己レビューし、見つけたものを直してから出す。書いた側の考えを持ち込まないよう、差分と関係する決定だけを見て見直す。見る観点と終わり方は `.claude/skills/review-loop/SKILL.md` の手順 1。自己レビューはラウンドに数えない
- 自己レビューのあとで下書きの PR を作り、レビュー待ちに切り替えて自動レビューを始める。修正後はレビュー待ちのまま push する。Claude Code では `/review-loop` スキルが、自己レビューも含めてこれを回す
- セキュリティ指摘は報告元を問わず全件判定し、PR が持ち込むか悪化させる有効な問題をマージ前に解消する。セキュリティ対応だけの push で自動起動した Code Review は、通常のラウンド数に加えない
- マージ前には最新 HEAD のレビューと CI を確認する。Security Review が対象なら、その完了と対象 SHA も確認する。手順は `/review-loop` を参照
- マージは、人間にマージを指示されたときだけ行う。自分の判断ではマージしない。人間の「#N を resolve して」もマージの指示で、及ぶ範囲とマージの条件は CONTRIBUTING.md の「渡された Issue をエージェントが最後まで進める」に従う。Claude Code では `/resolve-issue` スキルがこれを回す
- 通常のコードレビューは 3 回で打ち切る。打ち切るときは修正を push する前に下書きに戻す。打ち切った PR では通常のループを再開せず、セキュリティ対応を続ける。人間が「そのまま受け入れる」か「捨ててやり直す」を選ぶ。やり直すときは、コードを引き継がず、PR を閉じて Issue に戻り、やりたいこと、受け入れ条件、単位を、この順に見直して直し、着手の判定をやり直してから `main` から作る
- Issue の決まりの全文は CONTRIBUTING.md の「始める前に」、終了の条件、打ち切りのあとの扱い、優先度の定義、指摘の扱いの全文は「レビューの進め方」にある。単位の分け方と自己レビューの詳しい方法は、このリポジトリで定めている

## Code Review Rules

### 決定文書

- 実装の変更は、該当する Reader と Sendo の決定ファイルと照合する。決定を変える場合は決定ファイルを単独の PR で更新し、実装の PR からその決定を参照する。
- 決定文書のレビューでは `docs/decisions/documentation.md` を読み、変更した決定を参照する文書と一覧も照合する。冒頭・理由・代替案・見直す条件に、旧仕様を現行として書いた記述や、実装済みの仕様を予定とした記述が残っていれば P1 とする。

### Review guidelines

指摘には、必ず次の優先度のどれかを付ける。終了の条件はこの優先度で判定するので、ぶれないようにする。

| 優先度 | 意味 |
|---|---|
| P0 | データの消失や破損、セキュリティの穴、本番が動かなくなる |
| P1 | 明らかなバグ、`docs/decisions/` との食い違い、下の観点で挙げた規約の破れ |
| P2 | 直すべきだが今すぐでなくてよい（境界条件、テスト不足など） |
| P3 | 軽微なことや好み |

PR の説明に `Closes #番号` があるときは、その Issue を読む。前提（やりたいこと、やらないこと、受け入れ条件）は Issue にあり、PR の説明の受け入れ条件はその写し（食い違ったら Issue を正とし、食い違いを P1 で指摘する）。受け入れ条件を「できた」の定義として読む。受け入れ条件の外の入力への指摘は、P0 でない限り P2 以下にする。「対象外」と「やらないこと」に書いたものは指摘しない。Issue が要る変更（feat ／ fix ／ perf ／ 振る舞いが変わる refactor ／ decision）の PR に Issue が結ばれていなければ、P1 とする。

レビューは日本語で書く。いまは2人で試作を繰り返している段階なので、捨てる前提の試作の完成度や、書き方の好みは指摘しなくてよい（整形と lint は Biome に任せる）。次の観点を優先する。

1. **core と画面の境界**：`packages/core` が UI のフレームワークや `apps/` に依存していないか。同期やデータのロジックが `apps/` に漏れていないか
2. **ローカルファースト**：画面の操作がネットワークの応答を待っていないか（アカウントの画面と、翻訳を頼む操作、PDF の記事の PDF を取ること（取れなければ抜いた文字の全文に落とすこと）、この端末で通知を受ける操作、タグの候補・却下・タグを作る操作（候補からも、名前と説明を打っても）、タグを消して候補に戻す操作、Dashboard の画面（Reading と Issues のタブ、Issues の候補を購読する操作）、System の画面を除く。サイドバーの Dashboard の入口の印は裏で読み、待たないこと）。オフラインで操作したときに、操作キューと楽観的更新で正しく戻せるか
3. **速さの予算**：JS が gzip 後 100KB を超えそうな依存の追加や、操作の反応が 100ms を超えそうな処理がないか
4. **セキュリティ**：記事のデータの HTML の出し方（XSS）、URL のスキームの確かめ漏れ、CSP や Trusted Types を緩める変更、秘密（発行したトークンなど）の置き場所、ログへの秘密情報の出力、状態を変えるリクエストを同じオリジンから送っているか
5. **生成物**：OpenAPI から生成したファイルを手で直していないか
6. **テスト**：振る舞いを変える変更に、それを確かめるテストがあるか
7. **PR の書き方**：タイトルがコミットメッセージの形式か。説明に「なぜ」が書かれているか
