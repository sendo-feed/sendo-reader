# コンテナ版

- 状態：提案中
- 関連：[UI とツール](ui.md)（4。配信と中継、手元の開発）、[記事の中の埋め込み](embeds.md)（3。隔離フレームの配り方と設定）、[ローカルファースト](local-first.md)（6 のログイン、「記事の本文」、「ページの守り」）、[アカウントの画面](account.md)（5 の OAuth の許可の画面）、[通知](notifications.md)（1 の Web Push の有無）、[プッシュの受信と、押したとき](push-receive.md)（1 の `sw.js`）、[System の画面](system.md)（3 の状態の通知）、sendo の[テックスタック](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/tech-stack.md)（2）・[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)（13 の自動の更新）・[MCP サーバー](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/mcp.md)（3・4）・[API の版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/api-version.md)（3、6、8）

sendo-reader は、[sendo のコンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)と並べて、コンテナだけで動かす。reader が公式の画面と中継を提供し、ログインや MCP の OAuth の許可も同じオリジンで扱う。

## 決定

1. **reader は、コンテナだけで配る。Cloudflare（Workers、Static Assets、Service binding）では動かさない。**
   - 上流の CI がイメージを作り、GHCR（`ghcr.io/sendo-feed/sendo-reader`）に置く。使う人は fork しない
   - タグと CPU は sendo にそろえる。`main` に入るたびに `main` と `sha-<コミット>` のタグで出し、amd64 と arm64 の両方で作る。版のタグは、sendo が版を切るときに一緒に決める
   - イメージは公開する（sendo のイメージと同じ）。使う人は `docker login` せずに取ってこられる
   - sendo の `compose.yaml` に reader のサービスを並べ、`docker compose pull && docker compose up -d` で sendo と一緒に更新する。reader は、sendo のヘルスチェックが通ってから始める（`depends_on` の `condition: service_healthy`）
2. **外からは、reader のオリジン 1 つに見せる。** 例外は、記事の中の埋め込みの隔離フレームのホスト名（下の 4。[記事の中の埋め込み](embeds.md)の 3）で、画面と sendo のどちらにも使わない
   - 外に出すのは reader のコンテナのポート（`compose.yaml` では `127.0.0.1:8080:8080`）だけにする。TLS は、sendo と同じく、手前に置くリバースプロキシ（Caddy など）や Cloudflare Tunnel で終える。コンテナは HTTP だけを受ける
   - sendo のコンテナは、ポートを外に出さない。reader のコンテナが、compose の中のネットワークで呼ぶ
   - sendo の `PUBLIC_URL` と `READER_URL` には、どちらも reader のオリジン（例：`https://reader.example.com`）を入れる。`PUBLIC_URL` は欠かせない。コンテナは HTTP だけを受けるので、ないと sendo から見える URL は、中継の先の URL（`http://sendo:8787`）か、ホスト名は合っていても `http` のままのオリジンになり、ログインの戻り先や `__Host-` のクッキーが合わない
   - Google のリダイレクト URI、REST API と MCP の URL も、このオリジンにする
   - 画面を使わない人は、reader のコンテナを外して sendo のポートを出してよい（sendo の[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)の 7。このとき OAuth は使えない）。reader は、この形には関わらない
3. **reader のコンテナは、画面の静的なファイルを返し、sendo のパスを sendo に中継する。中継するパスは、許す一覧で持つ。**
   - Google Reader 互換 API の廃止後の一覧：`/api`、`/api/`（の下すべて）、`/mcp`、`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server`、`/oauth/token`、`/oauth/register`、`/healthz`
   - [Sendo の Google Reader 互換 API の廃止](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/greader.md)に合わせて、Sendo で入口が削除されたら `/accounts/ClientLogin` と `/reader/api/0/` 以下を同じ一覧から外す。
   - 一覧にないパスには、静的なファイルか、なければ `index.html` を返す（SPA）
   - 一覧は 1 か所に置き、コンテナのサーバー、Service Worker のページの移動の横取り（`index.html` を返す道から除く一覧）、手元の Vite の dev サーバーの中継（[UI とツール](ui.md)の 4）が同じものを使う。ブラウザでこれらのパスを開いたときに、Service Worker が `index.html` を返さないようにする
   - 画面のルートは、一覧と重ねない。`/oauth/authorize` は画面（許可の画面）で、`/oauth/token` と `/oauth/register` は sendo。`/oauth/` で始まるパスをまとめて回さない
   - sendo が外に出すパスを足したら、この一覧にも足す。CI で、sendo の `main` の実際のルートと一覧を突き合わせる
   - `/healthz` は sendo の生死を答える。外から `https://reader.example.com/healthz` を見ると、reader と sendo をつないだ全体を確かめられる
4. **中継では、リクエストと応答を書き換えない。**
   - メソッド、パスとクエリ、ヘッダー、本文をそのまま sendo に渡す。除くのは、1 回の接続にだけ関わるヘッダー（`Connection`、`Transfer-Encoding` など）だけにする。`Cookie`、`Origin`、`Sec-Fetch-*`、`Authorization` はそのまま渡す
   - `X-Forwarded-*` は付けない。sendo はそれを信じず、URL のオリジンを `PUBLIC_URL` に置き換える
   - リダイレクトは追わずに、そのまま返す（ログインの 302 など）
   - WebSocket の Upgrade（sendo の通知の `/api/v1/sync/updates`。sendo の[差分同期](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/sync.md)の 9。System の画面の状態の通知の `/api/v1/admin/status/updates`。sendo の[裏の仕事の実行状況](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/system-status.md)の 15、[System の画面](system.md)の 3）も、一覧のパスなら書き換えずに中継する。`Origin`、`Cookie`、`Sec-WebSocket-*` はそのまま渡す。sendo が `101` を返したら、そのあとは両方向のバイト列を、中身（フレーム）を読まずにそのまま流す。`101` 以外の応答（401、403、429 など）は、そのままブラウザに返す。一覧にないパスの Upgrade は断る
   - reader のコンテナが止まるときは、中継している WebSocket も切る。ブラウザはつなぎ直す（[ローカルファースト](local-first.md)の 3）
   - 応答の状態、ヘッダー（複数の `Set-Cookie` を含む）、本文をそのまま返す。本文は溜めずに流す（MCP、OPML の書き出しなど）
   - sendo の応答には、画面のセキュリティのヘッダーを足さない
   - 中継の先は設定 `SENDO_URL` で変えられる（既定は compose の中の `http://sendo:8787`）。reader のコンテナに、ほかに欠かせない設定はない（自分のオリジンも知らなくてよい）
   - 記事の中の埋め込み（X の投稿、YouTube の動画、Speaker Deck のスライド）の隔離フレームを使うときだけ、設定 `EMBED_ORIGIN`（隔離フレームのオリジン）を足す。前の名前の `X_EMBED_ORIGIN` は読まず、値があっても、ないものとして扱う（読み方は、[記事の中の埋め込み](embeds.md)の 3）。このホスト名への要求には、隔離フレームのページ（サービスごとに分けたもの）だけを返し、sendo には中継しない。未設定なら、この機能は出ない（[記事の中の埋め込み](embeds.md)の 3）
5. **静的なファイルは、次のように返す。**
   - `apps/web/security-headers.ts` のヘッダーを、静的なファイルのすべての応答に付ける。手元の Vite の dev サーバー・preview も同じところから付け、別に書き写さない。例外は、隔離フレームのホスト名への応答で、ページごとに決めた隔離フレームのページのヘッダーを付ける（[記事の中の埋め込み](embeds.md)の 2・10・15）
   - 隔離フレームのオリジンを設定したときは、起動時に、メモリーに読んだ `index.html` に隔離フレームのオリジンの `<meta>` を足し、CSP に `frame-src` を足し、`sw.js` の中の `index.html` の版の印（形は[プッシュの受信と、押したとき](push-receive.md)の 1）を書き換える。書き換える場所が見つからなければ起動しない。未設定なら、ビルドしたものをそのまま返す（[記事の中の埋め込み](embeds.md)の 3）
   - キャッシュは、毎回確かめさせる（`Cache-Control: public, max-age=0, must-revalidate` と ETag で、変わっていなければ 304）。Service Worker（`sw.js`）が新しい版を見つけられるように、長く持たせない
   - JS、CSS、wasm などは、ブラウザが受けられれば圧縮して返す（brotli か gzip）
6. **reader のコンテナのヘルスチェック（イメージの `HEALTHCHECK`）は、reader 自身が返す `/`（`index.html`）を見る。** `/healthz` は sendo に中継するので、reader のコンテナで見ると sendo の生死を見ることになる。reader のためだけのパスは足さない（sendo のパスと重なるおそれを増やさない）。
7. **サーバーは Node で書く。** HTTP は Hono と `@hono/node-server`（sendo と同じ）で受ける。コードは `apps/web/server/` に置き、ここだけ `node:*` を使ってよい。イメージには、画面のビルド（`vite build` の `dist`）と、依存ごと 1 つのファイルにまとめたサーバーを入れる。
8. **設定によって有無が分かれる機能は、その機能の API の応答で判断する。** 機能一覧の `GET /api/v1/features` は使わない（sendo の[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)の 3）。
   - sendo はページ本文の抽出と言語判定を常に動かす（sendo の同じ決定の 1、2）。reader は、機能の有無を事前に確かめずに全文を取り、取得に失敗したときは表示中の本文か要約を残す（[ローカルファースト](local-first.md)の「記事の本文」）
   - 翻訳の表示と操作は、差分同期で記事ごとに届く翻訳の項目と状態に従う（[記事の翻訳](translation.md)の 1、4、5）
   - Discord の設定画面は、`GET /api/v1/integrations/discord` の `available` が true のとき、接続状態に応じて接続か新規購読の操作を出す。設定を外して `available` が false になっても、接続が残っていれば連携解除を出し、購読済みのチャンネルには購読解除も出す
   - Web Push は、`GET /api/v1/push` の `available` が true のとき、この端末で受ける操作を出す。設定を外して `available` が false になっても、この端末の登録が残っていれば、使えないことと、切る操作を出す（[通知](notifications.md)の 1〜3）
   - Service Worker に残った古い版の画面が `GET /api/v1/features` を呼んで 404 を受けたときは、全文の取得の操作を出さずに動き続ける。現行の画面への切り替えは[UI とツール](ui.md)の 5 に従う
9. **テストは Node で動かす。** 中継するパスの振り分け、中継（ヘッダー、`Set-Cookie`、リダイレクト、ストリーム、WebSocket の Upgrade）、静的なファイルのヘッダー、隔離フレームのオリジン（`EMBED_ORIGIN`）を設定したときの値の確かめ・振り分け・書き換えと、前の名前の `X_EMBED_ORIGIN` だけに値があるときに、未設定と同じに動くことを、偽の sendo を相手に Vitest で確かめる。CI では、PR でイメージが作れて動くことを確かめ、`main` に入ったらイメージを出す（sendo と同じ形）。
10. **sendo-reader は、同じかそれより新しい sendo とだけ組み合わせる。古い sendo との互換は持たない。版が合わない組み合わせは、見つけて知らせる。**
    - 推奨の手順では、sendo を先に上げる。手で上げるときは、`compose.yaml` で reader が sendo の healthy を待つ（1）。自動の更新の例は、sendo のあとに sendo-reader を上げ、片方を上げられないときはもう片方も上げない（sendo の[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)の 13）
    - 手順の外の組み合わせ（sendo だけを固定したなど）は支えない。古い sendo に合わせて動かす手当てはしないが、sendo が版の合わないリクエストを断る（sendo の[API の版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/api-version.md)の 3）ので、画面は操作キューと同期を止めて操作を残し、「sendo を新しくしてください」と知らせる（[ローカルファースト](local-first.md)の 7）。sendo を上げれば、残した操作から続きが送られる
    - 推奨の手順の中でも、sendo-reader のイメージが sendo のイメージより先に出ている間（sendo の `main` のイメージのビルドが遅れた、落ちた）に手で `docker compose pull` すると、新しい sendo-reader と古い sendo になる。この間の組み合わせも支えない。上と同じく、止めて残して知らせ、sendo の新しいイメージが出たあとの次の更新で直る
    - 決定にもコードにも、古い sendo に合わせて動かす決まりと分岐（古い形で送る、古い形の応答を読む）を持たない。持つのは、版が合わないと断られたときに止めて知らせる決まり（[ローカルファースト](local-first.md)の 7）だけで、これは相手の sendo の版によらず同じに動く
    - sendo の版の決まり（sendo の[API の版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/api-version.md)）より前の sendo は、版のヘッダーを読まずに処理するので、組み合わさっても見つけられない（sendo の[API の版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/api-version.md)の 8）。この組み合わせでは、画面は失敗を出すことがあり、手当てはしない
    - 次のものは、この決まりに当たらず、残す
      - 逆の向き：古い版の sendo-reader と新しい sendo の組み合わせ。ブラウザに残った古い版の画面（Service Worker。8 の最後の項目、[UI とツール](ui.md)の 5）と、自動の更新の例で新しい sendo-reader が healthy にならず前のイメージに戻したときの、古い sendo-reader のコンテナ（sendo の[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)の 13）
        - 互換を持つのは sendo の側で、sendo が受け入れる最も古い画面の版を上げるのは、版を名乗る画面が頼っている互換を消すときと、同期する表を足すときだけ（sendo の[API の版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/api-version.md)の 6）。版を名乗る画面が頼っていない互換（同期で表を選ぶ旗、位置を持たない表のあるカーソルの扱い）を消すときは上げない。版を名乗る sendo-reader は、旗がなくてもすべての表を受け、位置の足りないカーソルを断られても最初から同期し直すだけで、操作キューの操作は残る（[ローカルファースト](local-first.md)の 3）
        - 最も古い画面の版を上げたあとは、古い版の sendo-reader のリクエストは断られる。ブラウザに残った古い画面は、新しい版に読み込み直せば直る。前のイメージに戻したコンテナは、「sendo-reader を新しくしてください」と知らせる（[ローカルファースト](local-first.md)の 7）
      - 手元の DB に残った、前の版の sendo から受けた行（値が null の列など）の読み方。手元の DB のスキーマは足すだけ（[ローカルファースト](local-first.md)）なので、残った行はこれからも読む
      - 設定によって有無が分かれる機能の扱い（8）。sendo の版ではなく、設定の違い

## 理由

- **コンテナだけにする**
  - sendo が、Cloudflare 版をやめてコンテナだけで動くことになった（sendo の[テックスタック](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/tech-stack.md)の 2、[sendo-feed/sendo#129](https://github.com/sendo-feed/sendo/pull/129)）。Sendo がほかの RSS リーダーと違う価値を出すのは、ページ本文の抽出、言語判定、これから作る LLM・埋め込みなど、CPU を多く使う処理。Cloudflare の無料プランの上限（CPU、1 回の実行のクエリ 50、外への取得 50、D1 の容量と書き込み）にはこれらが収まらず、Cloudflare 版は普通の RSS リーダーの範囲にとどまった。2 つの版を保つ手間も大きかった
  - sendo の Worker がなくなったので、reader Worker から Service binding でつなぐ先がない。reader だけを Cloudflare に残す形は、下の代替案のとおり、使う人が置くものが 2 か所に分かれる
  - 配り方が 1 つになり、fork、Workers Builds、sendo-updater が要らなくなる。sendo と reader は `docker compose pull` で一緒に新しくなり、sendo を先に上げる順番は、使う人が手で守らなくても compose（`depends_on` の healthy）と自動の更新の例（sendo の[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)の 13）が守る（10）
- **reader のオリジン 1 つに見せる**
  - コンテナの sendo は、リクエストの URL のオリジンを `PUBLIC_URL` に置き換える。`PUBLIC_URL` を reader のオリジンにすれば、ログインの戻り先（ブラウザから見た `/api/v1/auth/<提供元>/login` の隣）、セッションのクッキー、状態を変えるリクエストの確かめ（`Sec-Fetch-Site` と `Origin`）、OAuth の発行者（issuer）と MCP の宛先、`/mcp` の `Origin` の確かめが、どれも reader のオリジンでそろう
  - sendo の設定は、`PUBLIC_URL` と `READER_URL` が同じオリジンでも受ける（2 つを比べない）。sendo のコードを変えずに済む
  - 画面の CSP（`connect-src 'self'`、`img-src 'self' data:`）を緩めずに済む
- **reader のイメージを sendo と分ける**
  - リポジトリをまたいだビルドにしない。sendo の CI が reader のビルドを取りにいく必要も、2 つのリポジトリのコミットをそろえる仕組みも要らない
  - sendo は API だけを持ち、画面は reader が持つという分け方（sendo の tech-deck、mcp.md の 4）を保てる。CSP など画面の守りは、reader が決めて reader が付ける
  - reader だけを直したときに、reader のイメージだけを出せる
- **許す一覧で中継する**
  - 画面と sendo の両方が `/oauth/` の下を使うので、前に付く文字だけでは分けられない
  - 「静的なファイル以外は全部 sendo に回す」と、画面のルート（`/settings`、`/feeds/<ID>`、`/oauth/authorize` など）を `index.html` にするために、結局、画面のルートの一覧が要る。画面のルートは増えやすい
  - ページの移動（`Sec-Fetch-Mode: navigate`）かどうかで分けると、同じパスでも、ブラウザで開いたときとアプリから呼んだときで行き先が変わる
  - sendo が外に出すパスは、プロトコルで決まったもので数が少なく、めったに増えない。一覧なら、何が sendo に届くかを 1 か所で読める
- **書き換えずに中継する**：sendo は、受けたヘッダー（`Sec-Fetch-Site`、`Origin`、`Cookie`）でセッションと CSRF を確かめる。書き換えなければ、sendo から見て、ブラウザが直接呼んだのと変わらない。WebSocket も同じで、`Origin` とクッキーをそのまま渡せば sendo が接続を確かめられ、フレームを読まずに流せば、sendo の閉じるコードもそのままブラウザに届く。sendo はクライアントの IP を使わない（`X-Forwarded-For` などを読まない）ので、すべてのリクエストが reader のコンテナから来ても困らない
- **ヘルスチェックで `/` を見る**：sendo が止まっても、reader のコンテナは静的なファイルを返し続けられ、作り直しても直らない。reader の生死に sendo を混ぜると、sendo だけの不調で reader まで不健全と出て、どちらが悪いか分からなくなる。sendo の生死は、sendo のコンテナのヘルスチェック（compose の `depends_on` もこれを見る）と、外からの `/healthz` で見る
- **Node で書く**
  - `security-headers.ts` をそのまま読み込めて、ヘッダーを 1 か所で保てる
  - 振り分けと中継を、ほかのテストと同じ Vitest で確かめられる
  - sendo と同じ道具（Node、Hono）で、2 つのコンテナの作りがそろう
- **機能ごとの応答で判断する**
  - 全文の抽出は sendo が常に動かすので、記事を開くときに機能の有無を問い合わせる必要がない
  - 翻訳の表示と操作には記事ごとの状態が要り、Discord の設定画面には連携状態と購読一覧が要る。画面が読む応答に必要な情報がそろうので、機能一覧を別に取りにいかずに済む
- **同じかそれより新しい sendo とだけ組み合わせる**
  - 推奨の手順では sendo を先に上げるので、ふつうは新しい sendo-reader が古い sendo と組み合わさらない。手で上げるときは、`compose.yaml` で sendo-reader が sendo の healthy を待つ。自動の更新の例は、sendo のあとに sendo-reader を上げ、片方を上げられないときはもう片方も上げない（sendo の[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)の 13）
  - 組み合わさるのは、手順の外と、sendo-reader のイメージが sendo のイメージより先に出ている間に手で上げたときだけ。後者は、sendo のイメージが出れば次の更新で直る間のことなので、支えない側に入れる
  - 支えない組み合わせでも、黙って失敗させたり、操作を捨てさせたりはしない。版が合わないことを見つけて止めれば、操作は残り、何を上げればよいかも伝えられる。止めて知らせる決まりは、相手の sendo の版によらず 1 つなので、互換の分岐のように 2 つの形を保たずに済む
  - 互換の分岐は、決定にもコードにも、2 つの形を持たせる。ふつうの手順では起きない組み合わせのために、決まりを読み、テストで確かめ続けることになる
  - 逆の向き（古い版の sendo-reader と新しい sendo）は、推奨の手順でも起きる。sendo を先に上げても、ブラウザの画面は読み込み直すまで古い版のまま残り（[UI とツール](ui.md)の 5）、自動の更新の例は新しい sendo-reader が healthy にならなければ前のイメージに戻すため（sendo の[コンテナ版](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/container.md)の 13）
  - 手元の DB に残った行は、前の版の sendo から受けたものでも、消さずに読み続ける。手元の DB のスキーマは足すだけで、同期し直させずに使い続けるため

## 検討した代替案

- **sendo のイメージに画面を入れて、sendo が配る**：コンテナが 1 つで済み、中継の手間もない。ただ、リポジトリをまたいだビルドになり、reader を直すたびに sendo のイメージを作り直すことになる。sendo に、静的なファイルの配信と画面の CSP を持たせることになり、「sendo は API だけ」の分け方に合わない。
- **sendo のコンテナが前に立ち、画面のパスを reader のコンテナに回す**：外の入口が sendo になるだけで、中継の仕事を sendo に持たせることになる。上と同じく分け方に合わない。
- **reader だけを Cloudflare（Workers Static Assets）に残し、外に出したコンテナの sendo に URL で中継する**：サーバーを持たずに画面を配れる。ただ、次のどれかになる
  - sendo の `PUBLIC_URL` を sendo のオリジンにすると、ログインの戻り先もクッキーも sendo のオリジンのものになり、reader のオリジンにセッションができない
  - reader Worker が `X-Forwarded-Host` を付け、sendo がそれを信じる形は、sendo が避けている。そのヘッダーは誰でも付けられる
  - sendo の `PUBLIC_URL` を reader のオリジンにすれば、sendo を変えずに動く。ただ、OAuth の発行者と MCP の宛先も reader のオリジンになるので、reader Worker が `/mcp` と OAuth のパスも中継することになる。sendo のコンテナも外に出す必要があり、使う人が置くものが 2 か所（Cloudflare とサーバー）に分かれ、配り方と中継を 2 組保つことになる
- **WebSocket は中継せず、sendo のポートを外に出してブラウザから直接つなぐ**：中継の作りが要らないが、外から見えるオリジンが 2 つになる。クッキーと `Origin` の確かめが合わなくなり、CSP の `connect-src` も緩めることになる。
- **静的な配信のサーバー（Caddy、nginx）で返し、中継する**：配信と中継はよくこなれていて、イメージも小さい。ただ、設定の言語が 1 つ増え、ヘッダーを `security-headers.ts` とは別の形で書き出すことになる。振り分けを確かめるにも、サーバーを動かす必要がある。
- **中継するパスを、`/` 以外は全部 sendo にする、ページの移動かどうかで分ける**：上の「許す一覧で中継する」の理由で採らない。
- **機能一覧 API を読んで表示や操作を切り替える。** 機能の有無をまとめて判断できる。翻訳と Discord の画面には、一覧に加えて記事ごとの翻訳状態と Discord の連携状態が要るため、問い合わせと状態の管理が増える。
- **古い sendo との互換を持ち続ける**：sendo だけを固定した人も、新しい sendo-reader を使える。ただ、決まりとコードが 2 つの形を持ち、ふつうの手順では起きない組み合わせのために、両方の形を確かめ続けることになる。
- **支えない組み合わせを見つけず、失敗のまま受け入れる**：作りは小さいが、画面は黙って失敗し、sendo が受け付けなかったとみなした操作は捨てられる。何を上げればよいかも分からない。

## 見直す条件

- sendo が外に出すパスを足したり、変えたりしたとき。一覧を直す。
- sendo が版を切るようになったとき。reader のイメージのタグも、そろえて決める。
- sendo がページ本文の抽出を設定で切り替えるようになったときや、機能ごとの応答だけでは画面を出し分けられなくなったとき。8 の扱いを見直す。
- サーバーを持たない人にも使ってもらう必要が出たとき（sendo の[テックスタック](https://github.com/sendo-feed/sendo/blob/main/docs/decisions/tech-stack.md)の見直す条件と一緒に）。
- ネイティブ（Capacitor）で包むとき。アプリがどのオリジンを呼ぶかを決め直す。アプリは sendo と別に上がるので、10 の組み合わせの決まりも決め直す。
- sendo を先に上げない手順を勧めることになったとき（自動の更新の順を変える、sendo-reader を sendo と別に配るなど）。10 を見直す。
- 版が合わないと知らせても、sendo をすぐ上げられず、長く同期が止まったままになる使い方（sendo だけを固定したいなど）が出たとき。10 の、古い sendo との互換を持たない決まりを見直す。
