import { parseBellWords } from "../src/bell-words";

/**
 * テスト用の偽の sendo。差分同期の決定（sendo の docs/decisions/sync.md）と、sendo の OpenAPI
 * （src/api/openapi.json の /sync と /articles/mark-read）に沿って、手元のメモリーで動く。
 * core のテストはこれを相手にし、外へは通信しない。手元の DB は、本番と同じ sqlite-wasm を Node の
 * メモリーで開く（test/helpers.ts の openMemoryDb）。
 *
 * - 人ごとの行（フォルダ、購読、受信箱）は、表ごとに書き込み順の変更番号（seq）を持つ
 * - カーソルは表ごとの番号をまとめたもの。中身はクライアントに見せない
 * - フォルダと購読は、消すときに消した印（deleted: true）を付ける
 * - 受信箱の行は物理的に消し、消した記録（{ id, deleted: true }）を受信箱の続きの番号で残す。
 *   購読をやめると、スターのない記事が受信箱から消える
 * - 印と記録を回収したら、それより古いカーソルは 400（invalid_cursor）
 * - 最初の同期は、未読・スター・直近 30 日に受信箱に入った記事だけ（消した印と記録は送らない）
 * - カーソルを境界にしたまとめて既読は、最後まで同期し終えたカーソルだけを受け付け
 *   （途中なら 400 の sync_incomplete）、既読・未読が最後に変わった番号（readSeq）が境界まで
 *   の未読の記事だけを既読にする
 *
 * 認証は sendo のセッションのクッキー（__Host-sendo_session）だけを受ける（sendo の
 * src/api/auth.ts、login.ts と同じ形）。
 * - リクエストの cookie ヘッダーにあればそれを使う（画面を通したテストでは、ブラウザが付ける）。
 *   なければ、ブラウザの代わりに持っている cookie を使う（Node のテスト）
 * - Authorization を付けたリクエストは 401（reader は付けない決まり。sendo はクッキーを見ない）
 * - ブラウザから来た（cookie ヘッダーのある）状態を変えるリクエストは、Sec-Fetch-Site が
 *   same-origin のものだけを受ける
 * - 行はユーザーごとに分けない（どのユーザーでも同じ行を返す。手元を消すかの確かめに使う）
 *
 * 通知のベル（sendo の docs/decisions/notifications.md の 1〜7）は、付ける・外す・一覧と、同期の
 * includeBells に答える。購読をやめると、その購読のベルに外した印を付ける（sendo のトリガーと同じ）。
 * 言葉は sendo と同じ決まり（sendo と同じ値で確かめた src/bell-words.ts）で受け、同じ組かは
 * 照合用の言葉で見分ける
 *
 * タグと記事のタグ（sendo の docs/decisions/tags.md の 5〜7）は、同期の includeTags と、
 * GET /articles?tagId に答える。タグを消すと、その記事のタグに消した印を付け、受信箱から消えた記事の
 * 記事のタグにも消した印を付ける（sendo のトリガーと同じ）。番号を振るのは、見える状態が変わった
 * ときだけ。タグの位置のないカーソルでは、タグは最初から、記事のタグは最初の同期と同じ範囲の記事の
 * 分だけを送る。受信箱と同じく、最初の同期をページに分けて送る間（続きがある間）は、消した印と
 * 範囲の外の行を除き続ける（本物は、始めたときの番号までで区切り、そのあとの変化は差分として送る。
 * 偽のほうが、途中で消えた行の消した印を落とす側に違う）
 *
 * アカウントの画面のための、アクセストークン（発行・一覧・取り消し）と OAuth の許可（一覧・
 * 取り消し、許可の画面の確かめと決定）にも、sendo と同じ形で答える。認可のリクエストは、
 * client_id、redirect_uri、response_type、scope、state だけを見る（PKCE などは見ない）。
 */

type TableName =
  | "folders"
  | "feeds"
  | "articles"
  | "settings"
  | "savedPages"
  | "workspaces"
  | "bells"
  | "tags"
  | "articleTags";

export interface TagRow {
  id: string;
  name: string;
  description: string;
  createdAt: number;
  deleted: boolean;
  seq: number;
}

export interface ArticleTagRow {
  id: string;
  tagId: string;
  articleId: string;
  kind: "auto" | "manual";
  on: boolean;
  deleted: boolean;
  seq: number;
}

export interface BellRow {
  id: string;
  subscriptionId: string | null;
  feedId: string | null;
  words: string | null;
  /** 照合用の言葉（同期と API では返さない） */
  matchKey: string | null;
  createdAt: number;
  deleted: boolean;
  seq: number;
}

interface SavedPageRow {
  id: string;
  url: string;
  title: string | null;
  savedAt: number;
  deleted: boolean;
  seq: number;
}

/** 設定の項目（sendo の docs/decisions/settings.md）。消すと、行を残して消した印を付け、値を捨てる */
export interface SettingRow {
  deviceType: string;
  name: string;
  value: unknown;
  deleted: boolean;
  seq: number;
}

const SETTING_NAME = /^[a-z][a-z0-9-]{0,31}\.[\x21-\x7e]+$/;
const DEVICE_TYPES = new Set(["mobile", "desktop"]);

interface FolderRow {
  id: string;
  name: string;
  createdAt: number;
  deletedAt: number | null;
  seq: number;
}

/** 一覧のページとして読んだ結果（GET /feeds/preview の page。日付は sendo と同じ ISO 8601 の文字） */
export interface FakePreviewPage {
  url: string;
  title: string | null;
  articles: { url: string; title: string | null; publishedAt: string | null; otherHost: boolean }[];
  /**
   * サイトマップの区切りの候補（sendo の page-feed-sitemaps.md の 13）。同じホストのカードが 0 件のサイトで
   * だけ渡す。省くと null を返す
   */
  sitemap?: {
    partial: boolean;
    groups: { prefix: string; count: number; examples: string[] }[];
  } | null;
}

/** 購読の取得の状態（JSON の形のまま。知らない値や、形の違う値も試せるように unknown を許す） */
export interface FakeFetchState {
  status: unknown;
  lastErrorCode: unknown;
  relocationCandidate: unknown;
}

interface FeedRow {
  id: string;
  url: string;
  title: string | null;
  displayName: string | null;
  siteUrl: string | null;
  folderId: string | null;
  workspaceId: string | null;
  subscriptionId: string;
  /** 自動のタグを付けるか（sendo の docs/decisions/auto-tagging.md の 9）。購読したときは true */
  autoTagging: boolean;
  /** 取得の状態（sendo の status、lastErrorCode、relocationCandidate。docs/decisions/dashboard-issues.md の 5） */
  fetchState: FakeFetchState;
  iconUrl: string | null;
  lastFetchedAt: number | null;
  lastSuccessfulFetchAt: number | null;
  /**
   * サイトマップの方式のフィードの基準（GET /feeds の sitemap。sendo の page-feed-sitemaps.md の 15）。
   * ほかのフィードは null。区切りを付けて購読すると、基準のない形で置く
   */
  sitemap: FakeSitemapBaseline | null;
  createdAt: number;
  deletedAt: number | null;
  seq: number;
}

export interface FakeSitemapBaseline {
  baselineAt: number | null;
  urlCount: number | null;
  prefixes: string[];
}

interface InboxRow {
  id: string;
  feedId: string;
  url: string | null;
  title: string | null;
  summary: string | null;
  author: string | null;
  thumbnailUrl: string | null;
  /** 本文（サニタイズした HTML）。なければ null。取り込んだときに決まり、あとから変わらない */
  content: string | null;
  publishedAt: number;
  receivedAt: number;
  readAt: number | null;
  starredAt: number | null;
  /**
   * 翻訳（sendo の docs/decisions/sync.md の 10）。応答にそのまま載せる（形の崩れた値も試せるよう、
   * 形を決めない）。翻訳のない記事は null
   */
  translation: unknown;
  seq: number;
  /** 既読・未読が最後に変わったときの番号（カーソルを境界にした「まとめて既読」に使う） */
  readSeq: number;
}

interface Cursor {
  folders: number;
  feeds: number;
  articles: number;
  /** 設定の位置。設定を配る前の版が出したカーソルには、ない */
  settings?: number;
  savedPages?: number;
  workspaces?: number;
  /** ベルの位置。ベルを配る前のカーソルと、includeBells のないカーソルには、ない */
  bells?: number;
  /** タグの位置。タグを配る前のカーソルと、includeTags のないカーソルには、ない */
  tags?: number;
  articleTags?: number;
  /** 記事のタグを最初の同期と同じ範囲で送っている途中なら、その範囲の起点 */
  articleTagsSince?: number;
  /** 最初の同期の途中なら、その範囲の起点（直近 30 日の始まり） */
  initialSince?: number;
  /** 最後まで送り終えた（この応答の hasMore が false だった） */
  done: boolean;
}

/** POST /activity の、リンクを開いた項目 */
interface LinkOpenedEvent {
  id: string;
  type: "link_opened";
  articleId: string;
  openedAt: string;
  kind: "original" | "body";
  url: string;
}

/** POST /activity の項目。閲覧（新しい形）、リンクを開いたこと、前の版の開封の記録（記録しない） */
type ActivityEvent =
  | LinkOpenedEvent
  | {
      id: string;
      type: "article_opened";
      articleId: string;
      startedAt: string;
      activeSeconds: number;
      depth: number;
    }
  | { id: string; articleId: string; occurredAt: string };

/** sendo が記録した閲覧（sendo の docs/decisions/activity.md の 1〜3） */
interface RecordedView {
  id: string;
  articleId: string;
  startedAt: string;
  activeSeconds: number;
  depth: number;
}

/** 記録を作ったときの記事とフィード */
interface ActivitySubject {
  articleTitle: string | null;
  articleUrl: string | null;
  feedId: string;
  feedTitle: string | null;
}

/** 集計の期間の端は、UTC からのずれ（Z か ±HH:MM）を付けた ISO 8601 だけを受ける（sendo と同じ） */
const OFFSET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** 短い閲覧として捨てる長さ（sendo の ACTIVITY_MIN_VIEW_SECONDS の既定） */
const MIN_VIEW_SECONDS = 3;

type Failure = "network" | number | "hang" | "hang-body" | null;

const DAY = 24 * 60 * 60 * 1000;

/** セッションのクッキーの名前（sendo と同じ） */
export const SESSION_COOKIE = "__Host-sendo_session";

export interface FakeUser {
  id: string;
  email: string;
}

export interface FakeToken {
  id: string;
  name: string;
  purpose: "reader" | "mcp";
  scopes: ("read" | "write")[];
  createdAt: number;
  lastUsedAt: number | null;
  secret: string;
}

export interface FakeOAuthClient {
  name: string | null;
  kind: "metadata_document" | "registered";
  redirectUris: string[];
}

export interface FakeGrant {
  id: string;
  clientId: string;
  clientName: string | null;
  clientKind: "metadata_document" | "registered";
  scopes: ("read" | "write")[];
  createdAt: number;
  lastUsedAt: number | null;
}

/** 既定でログインしているユーザー */
export const USER: FakeUser = { id: "user-1", email: "you@example.com" };

/** 偽の VAPID の公開鍵（P-256 の非圧縮の点 65 バイトの base64url の形。鍵として使えるかは見ない） */
export const FAKE_VAPID_PUBLIC_KEY = `B${"A".repeat(86)}`;

export interface PushRegistrationRow {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export class FakeSendo {
  /** サーバーの時計 */
  now = Date.parse("2026-11-01T00:00:00.000Z");
  /** 1 回の応答に載せる行の数の上限 */
  pageSize = 100;
  /** セッション（クッキーの値から、そのユーザーへ） */
  readonly sessions = new Map<string, FakeUser>();
  /**
   * ブラウザの代わりに持っている、セッションのクッキーの値（Node のテスト用）。リクエストの
   * cookie ヘッダーにクッキーがなければ、これを使う
   */
  cookie: string | null = null;
  /** GET /auth/google/login でログインさせるユーザー。null なら許可していないメール（not_allowed） */
  loginUser: FakeUser | null = USER;
  /** POST /auth/logout を受けた数 */
  logouts = 0;
  /** 発行したアクセストークン（secret は発行の応答でだけ返す） */
  readonly tokens = new Map<string, FakeToken>();
  /** OAuth で出した許可 */
  readonly grants = new Map<string, FakeGrant>();
  /** OAuth のクライアント（client_id から） */
  readonly oauthClients = new Map<string, FakeOAuthClient>();
  /** sendo で OAuth を使う設定があるか。なければ許可の画面の API は 404（oauth_disabled） */
  oauthEnabled = true;
  /** 管理者のメール（sendo の ADMIN_EMAILS。sendo の docs/decisions/system-status.md の 5） */
  readonly adminEmails = new Set<string>();
  /**
   * 管理者の API に対応しているか。対応する前の sendo のふりをするなら false（/me に isAdmin がなく、
   * /admin/ の下は 404）
   */
  adminSupported = true;
  /** GET /admin/status が返す本文（JSON の形のまま）。null なら既定の形を作る */
  adminStatus: Record<string, unknown> | null = null;
  /** 取った標本（JSON の形のまま。takenAt は ISO の時刻）。GET /admin/samples が期間で絞って返す */
  readonly adminSamples: Record<string, unknown>[] = [];
  /** 仕事の実行の記録（JSON の形のまま。時刻は ISO）。GET /admin/job-runs と /summary が返す */
  readonly adminJobRuns: Record<string, unknown>[] = [];
  /** 次の GET /admin/job-runs を、結果（result の引数。絞らなければ "all"）ごとに、この状態コードで失敗させる */
  readonly adminJobRunsFailures = new Map<string, { status: number; count: number }>();
  /** 次の GET /admin/samples を、この状態コードで失敗させる（数だけ） */
  adminSamplesFailures: { status: number; count: number } = { status: 500, count: 0 };
  /** 次の GET /admin/status を、この状態コードで失敗させる（数だけ。0 なら失敗させない） */
  adminStatusFailures: { status: number; count: number } = { status: 500, count: 0 };
  /**
   * 健全性の記録（JSON の形のまま。時刻は ISO）。GET /admin/health-events が始めた時刻の新しい順に返す
   * （sendo の docs/decisions/system-status.md の 10）
   */
  readonly adminHealthEvents: Record<string, unknown>[] = [];
  /** 健全性の記録の API に対応しているか。対応する前の sendo のふりをするなら false（その API だけ 404） */
  adminHealthEventsSupported = true;
  /** 次の GET /admin/health-events を、この状態コードで失敗させる（数だけ） */
  adminHealthEventsFailures: { status: number; count: number } = { status: 500, count: 0 };

  workspacesSupported = false;
  /**
   * 購読ごとの自動のタグを付けないに対応する前の版の sendo のふりをする（false なら、購読の応答と
   * 同期の購読の項目に autoTagging がなく、PATCH /feeds/{id} は autoTagging を読まない）
   */
  autoTaggingSupported = true;
  /**
   * 購読の取得の状態（status、lastErrorCode、relocationCandidate）を配るか。false なら、配る前の版の sendo
   * （同期の購読の項目と、購読の応答に入れない）
   */
  fetchStateSupported = true;
  defaultWorkspaceOnSubscribe = false;
  workspaceDefaultId: string | null = null;
  readonly workspaces = new Map<string, FolderRow>();
  readonly folders = new Map<string, FolderRow>();
  /** ほかの人のフォルダが使っている ID（POST /folders で、その ID では作れない） */
  readonly foreignFolderIds = new Set<string>();
  /** 受けた POST /folders の本文 */
  readonly folderRequests: Record<string, unknown>[] = [];
  readonly feeds = new Map<string, FeedRow>();
  readonly inbox = new Map<string, InboxRow>();
  /** 受信箱から消えた記事の記録（記事の ID と、受信箱の続きの番号） */
  readonly removals = new Map<string, number>();
  /** 受けたリクエスト（"GET /sync?cursor=…" の形） */
  readonly requests: string[] = [];
  readonly subscribeRequests: Record<string, unknown>[] = [];
  /** 受けた「まとめて既読」の本文 */
  readonly markReadRequests: Record<string, unknown>[] = [];
  readonly activityRequests: ActivityEvent[][] = [];
  /** 記録した閲覧（鍵は「ユーザー:イベント ID」） */
  readonly views = new Map<string, RecordedView>();
  /** 受けたリンクを開いた記録（ユーザー ID:イベント ID ごと） */
  readonly links = new Map<string, Omit<LinkOpenedEvent, "type">>();
  /** 閲覧を記録できない前の版の sendo のふりをする（新しい形の項目を 400 で断る） */
  viewsSupported = true;
  /**
   * 読書の記録の集計（GET /activity/summary。sendo の docs/decisions/activity.md の 8）に対応しているか。対応する
   * 前の sendo のふりをするなら false（404）
   */
  activitySummarySupported = true;
  /**
   * 集計がワークスペースの指定を知っているか。知らない前の版の sendo のふりをするなら false（応答に workspaces の
   * 項目がなく、workspaceIds は無視する）
   */
  activitySummaryWorkspacesSupported = true;
  /** 集計をこの状態コードで断る（400 なら invalid_request）。null なら断らない */
  activitySummaryStatus: number | null = null;
  /**
   * 利用者の健全性の指標（GET /health。sendo の docs/decisions/user-health.md の 6・7）に対応しているか。対応する
   * 前の sendo のふりをするなら false（404）
   */
  userHealthSupported = true;
  /** 指標をこの状態コードで断る（400 なら invalid_request）。null なら断らない */
  userHealthStatus: number | null = null;
  /**
   * 返す指標の並び（応答の health。JSON の形のまま）。null なら、3 つの指標をどれも対象なしの ok で返す（判定した
   * 時刻は now）
   */
  userHealth: unknown[] | null = null;
  /** 応答の本文をこれに替える（形の違う応答を確かめる）。null なら替えない */
  userHealthBody: unknown = null;
  /**
   * 記録を作ったときの記事とフィード（sendo の activity.md の 1。集計は、行を作ったときのフィードとその名前で
   * 数える）。鍵は views ／ links と同じ
   */
  readonly #activitySubjects = new Map<string, ActivitySubject>();
  /** サイトの URL ごとの、フィードの候補（GET /feeds/discover） */
  readonly discoverable = new Map<string, { url: string; title: string | null }[]>();
  /** 購読できるフィードの URL と、そのタイトル（POST /feeds で取得できたことにする） */
  readonly fetchable = new Map<string, string | null>();
  /**
   * 購読する前のプレビュー（GET /feeds/preview。sendo の page-feed-discovery.md の 12）に対応しているか。
   * 対応する前の sendo のふりをするなら false（404）
   */
  previewSupported = true;
  /**
   * フィードのないサイトの URL ごとの、一覧のページとして読んだ結果か、断る理由。プレビューと POST /feeds の
   * 両方が使う（記事が 1 件以上なら、POST /feeds は一覧のページから作るフィードとして購読する）。
   * 候補（discoverable）か購読できるフィード（fetchable）にある URL は、ふつうのフィードとして扱う
   */
  readonly previewable = new Map<string, FakePreviewPage | { status: number; code: string }>();
  /**
   * プレビューの page に、サイトマップの区切りの候補（sitemap）の項目を返すか。返す前の版の sendo の
   * ふりをするなら false（項目そのものを省く）
   */
  sitemapPreviewSupported = true;
  /**
   * GET /feeds の項目に、サイトマップの方式のフィードの基準（sitemap）を付けるか。付ける前の版の sendo の
   * ふりをするなら false（項目そのものを省く）
   */
  sitemapBaselineSupported = true;
  /** サイトマップの方式のフィードの、並べ替えた区切りの組（フィードの ID ごと。ほかのフィードにはない） */
  readonly #sitemapKeys = new Map<string, string>();
  /** プレビューの応答をこれが済むまで待たせる（待っている間の表示を確かめる） */
  previewGate: Promise<void> | null = null;
  /** 受けた OPML */
  readonly opmlImports: string[] = [];
  /** リクエストを受けて、答える前に呼ぶ（送っている途中に画面で操作したことにする、など） */
  onRequest: ((path: string) => Promise<void>) | null = null;

  /** 設定の項目（鍵は「端末の種類 ＋ 改行 ＋ 名前」） */
  readonly settings = new Map<string, SettingRow>();
  /** 受けた PATCH /settings/{deviceType} */
  readonly settingsRequests: { deviceType: string; body: Record<string, unknown> }[] = [];
  /** 設定を配る前の版の sendo のふりをする（/sync に settings がなく、/settings は 404） */
  settingsSupported = true;
  /** 端末の種類ごとの、項目の数の上限（超えると 409 の settings_full） */
  maxSettings = 1000;
  savedPagesSupported = true;
  maxSavedPages = 2000;
  readonly #savedPages = new Map<string, Map<string, SavedPageRow>>();
  /** ベルに対応する前の版の sendo のふりをする（/sync に bells がなく、/bells は 404） */
  bellsSupported = true;
  /** 有効なベルの数の上限（超えると 409 の bell_limit_reached） */
  maxBells = 100;
  /** ベル（外したものも、外した印を付けて残す） */
  readonly bells = new Map<string, BellRow>();
  /** タグに対応する前の版の sendo のふりをする（/sync に tags がなく、/tags は 404） */
  tagsSupported = true;
  /** タグ（消したものも、消した印を付けて残す） */
  readonly tags = new Map<string, TagRow>();
  /** 記事のタグ（消したものも、消した印を付けて残す） */
  readonly articleTags = new Map<string, ArticleTagRow>();
  /**
   * タグの候補（GET /tags/candidates に、却下した鍵と、有効なタグの名前と同じ鍵を外して返す）。
   * 鍵は、見出しを小文字にしたものにしておく
   */
  tagCandidates: { key: string; label: string; count: number }[] = [];
  /** 却下した鍵 */
  readonly tagRejections = new Set<string>();
  /** 受けた POST /tags の本文（順のまま） */
  readonly tagCreateBodies: { name?: unknown; id?: unknown; description?: unknown }[] = [];
  /** 有効なタグの上限（sendo は 100） */
  maxTags = 100;
  /** 却下の上限（sendo は 1000） */
  maxTagRejections = 1000;
  /** 受けた記事のタグの手の操作（"PUT 記事 タグ on" ／ "DELETE 記事 タグ"） */
  readonly articleTagRequests: string[] = [];
  /** 受けた GET /articles の URL（パスとクエリ） */
  readonly articleListRequests: string[] = [];
  /**
   * GET /articles だけを、順に失敗させる（"network" なら届かない、数ならその状態コード。400 は
   * sendo がカーソルを読めないときと同じ invalid_cursor）。null ならふつうに答える
   */
  readonly articleListFailures: ("network" | number | null)[] = [];
  /**
   * GET /articles の応答を作ってから、返す前に待つ（その時点の記事のタグを返すのが遅れた場面を作る）。
   * 一度使ったら外す
   */
  articleListGate: Promise<void> | null = null;
  /** 受けた POST /bells の本文 */
  readonly bellRequests: Record<string, unknown>[] = [];
  /**
   * Web Push（sendo の web-push.md の 3・4）。unavailable は使えない設定（GET /push は
   * available: false、PUT は 501）、unsupported は Web Push に対応する前の版（/push は 404）
   */
  push: "available" | "unavailable" | "unsupported" = "available";
  /** VAPID の公開鍵（GET /push の publicKey） */
  pushPublicKey = FAKE_VAPID_PUBLIC_KEY;
  /** 置いた Web Push の登録（セッションのクッキーの値から）。セッションが消えると一緒に消える */
  readonly pushRegistrations = new Map<string, PushRegistrationRow>();

  readonly #maxSeq: Record<TableName, number> = {
    folders: 0,
    feeds: 0,
    articles: 0,
    settings: 0,
    savedPages: 0,
    workspaces: 0,
    bells: 0,
    tags: 0,
    articleTags: 0,
  };
  /** 消した印を回収した範囲。これより古いカーソルでは差分を出せない */
  readonly #purgedUpTo: Record<TableName, number> = {
    folders: 0,
    feeds: 0,
    articles: 0,
    settings: 0,
    savedPages: 0,
    workspaces: 0,
    bells: 0,
    tags: 0,
    articleTags: 0,
  };
  readonly #failures: Failure[] = [];
  /** "hang-body" で止めた本文のうち、読み手に取り消されたものの数 */
  cancelledBodies = 0;
  #nextId = 1;

  /** GET /admin/status が既定で返す本文（今の時計で作る） */
  defaultAdminStatus(): Record<string, unknown> {
    const at = (ms: number) => new Date(ms).toISOString();
    return {
      collectedAt: at(this.now - 5_000),
      backlogs: [
        {
          name: "feed-fetch",
          pending: 3,
          oldestPendingAt: at(this.now - 120_000),
          lastProgressAt: at(this.now - 60_000),
          perRunCount: 1800,
          waitedSince: at(this.now - 120_000),
          delayAfterMinutes: 10,
          state: "on_schedule",
        },
        {
          name: "translation",
          pending: 0,
          oldestPendingAt: null,
          lastProgressAt: null,
          perRunCount: null,
          waitedSince: null,
          delayAfterMinutes: 120,
          state: "idle",
        },
      ],
      jobQueue: [
        {
          type: "fetch-feed",
          unclaimedDue: 2,
          oldestUnclaimedDueAt: at(this.now - 90_000),
          unclaimedScheduled: 1,
          claimedPending: 1,
          claimedDue: 0,
        },
      ],
      running: [{ type: "fetch-feed", attempt: 1, startedAt: at(this.now - 3_000) }],
      storage: { usedBytes: 50_000_000, limitBytes: 1_000_000_000, databaseBytes: 80_000_000 },
      memory: { rssBytes: 200_000_000, heapUsedBytes: 90_000_000 },
      lastSampleAt: at(this.now - 300_000),
      // 健全性の指標ごとの今の判定（sendo の system-status.md の 6）。既定はすべて ok
      health: [
        "backlog-delay",
        "storage-usage",
        "job-queue-delay",
        "job-gave-up",
        "job-lease-expired",
        "memory",
        "article-intake",
        "feed-fetch-failure",
        "external-service",
        "sampling-stall",
      ].map((metric) => ({
        metric,
        state: "ok",
        value: null,
        unit: null,
        judgedAt: at(this.now - 5_000),
        description: null,
        targets: [],
      })),
    };
  }

  #admin(request: Request, path: string, user: FakeUser): Response {
    if (!this.adminSupported) return error(404, "not_found", "not found");
    if (!this.adminEmails.has(user.email)) {
      return error(403, "admin_required", "administrator access is required");
    }
    if (request.method === "GET" && path === "/admin/status") {
      if (this.adminStatusFailures.count > 0) {
        this.adminStatusFailures.count--;
        return error(this.adminStatusFailures.status, "internal", "failed");
      }
      return json(200, this.adminStatus ?? this.defaultAdminStatus());
    }
    if (request.method === "GET" && path === "/admin/job-runs") {
      const params = new URL(request.url).searchParams;
      const failure = this.adminJobRunsFailures.get(params.get("result") ?? "all");
      if (failure !== undefined && failure.count > 0) {
        failure.count--;
        return error(failure.status, "internal", "failed");
      }
      return this.#adminJobRuns(params);
    }
    if (request.method === "GET" && path === "/admin/job-runs/summary") {
      return this.#adminJobRunSummary(new URL(request.url).searchParams);
    }
    if (request.method === "GET" && path === "/admin/health-events") {
      if (!this.adminHealthEventsSupported) return error(404, "not_found", "not found");
      if (this.adminHealthEventsFailures.count > 0) {
        this.adminHealthEventsFailures.count--;
        const status = this.adminHealthEventsFailures.status;
        return error(status, status === 403 ? "admin_required" : "internal", "failed");
      }
      const limit = Number(new URL(request.url).searchParams.get("limit") ?? "20");
      const sorted = [...this.adminHealthEvents].sort((a, b) =>
        String(b.startedAt).localeCompare(String(a.startedAt)),
      );
      return json(200, {
        events: sorted.slice(0, limit),
        nextCursor: sorted.length > limit ? "next" : null,
      });
    }
    if (request.method === "GET" && path === "/admin/samples") {
      if (this.adminSamplesFailures.count > 0) {
        this.adminSamplesFailures.count--;
        return error(this.adminSamplesFailures.status, "internal", "failed");
      }
      return this.#adminSamples(new URL(request.url).searchParams);
    }
    return error(404, "not_found", "not found");
  }

  /**
   * 標本を期間で絞って返す（sendo の GET /admin/samples と同じ決まり）。区切り（UNIX 時間の 0 から数える）が
   * 1,000 を超えるときは、間隔を 10 分ずつ広げ、区切りごとにいちばん早い標本を 1 つ返す
   */
  #adminSamples(params: URLSearchParams): Response {
    const until = params.has("until") ? Date.parse(params.get("until") ?? "") : this.now;
    const since = params.has("since")
      ? Date.parse(params.get("since") ?? "")
      : until - 24 * 3_600_000;
    if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) {
      return error(400, "invalid_request", "invalid range");
    }
    let stepMinutes = 10;
    const buckets = (step: number) =>
      Math.floor((until - 1) / (step * 60_000)) - Math.floor(since / (step * 60_000)) + 1;
    while (buckets(stepMinutes) > 1000) stepMinutes += 10;
    const stepMs = stepMinutes * 60_000;
    const inRange = this.adminSamples
      .map((sample) => ({ sample, at: Date.parse(String(sample.takenAt)) }))
      .filter(({ at }) => at >= since && at < until)
      .sort((a, b) => a.at - b.at);
    const picked = new Map<number, Record<string, unknown>>();
    for (const { sample, at } of inRange) {
      const bucket = Math.floor(at / stepMs);
      if (!picked.has(bucket)) picked.set(bucket, sample);
    }
    return json(200, {
      since: new Date(since).toISOString(),
      until: new Date(until).toISOString(),
      stepMinutes,
      samples: [...picked.values()],
    });
  }

  /**
   * 実行の記録を、新しい順（終えた時刻の降順、同じ時刻は ID の降順）にページで返す（sendo と同じ決まり）。
   * 続きの位置は、最後の行の（終えた時刻、ID）
   */
  #adminJobRuns(params: URLSearchParams): Response {
    const limit = Number(params.get("limit") ?? "50");
    const since = params.has("since") ? Date.parse(params.get("since") ?? "") : null;
    const until = params.has("until") ? Date.parse(params.get("until") ?? "") : null;
    const cursor = params.get("cursor");
    const after = cursor === null ? null : (JSON.parse(atob(cursor)) as [number, string]);
    const key = (run: Record<string, unknown>): [number, string] => [
      Date.parse(String(run.finishedAt)),
      String(run.id),
    ];
    const older = (a: [number, string], b: [number, string]) =>
      a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
    const runs = this.adminJobRuns
      .filter((run) => {
        const [at] = key(run);
        return (
          (!params.has("type") || run.type === params.get("type")) &&
          (!params.has("result") || run.result === params.get("result")) &&
          (!params.has("jobId") || run.jobId === params.get("jobId")) &&
          (since === null || at >= since) &&
          (until === null || at < until) &&
          (after === null || older(key(run), after))
        );
      })
      .sort((a, b) => (older(key(a), key(b)) ? 1 : older(key(b), key(a)) ? -1 : 0));
    const page = runs.slice(0, limit);
    const last = page.at(-1);
    return json(200, {
      runs: page,
      nextCursor:
        runs.length > limit && last !== undefined ? btoa(JSON.stringify(key(last))) : null,
    });
  }

  /** 区切り（UNIX 時間の 0 から）× 種類ごとの、結果ごとの数と、かかった時間の合計と最大 */
  #adminJobRunSummary(params: URLSearchParams): Response {
    const until = params.has("until") ? Date.parse(params.get("until") ?? "") : this.now;
    const since = params.has("since") ? Date.parse(params.get("since") ?? "") : until - 86_400_000;
    const bucket = params.get("bucket") ?? "1h";
    const size = bucket === "10m" ? 600_000 : bucket === "1d" ? 86_400_000 : 3_600_000;
    const rows = new Map<string, Record<string, unknown> & { start: string; type: string }>();
    for (const run of this.adminJobRuns) {
      const finished = Date.parse(String(run.finishedAt));
      if (finished < since || finished >= until) continue;
      const start = new Date(Math.floor(finished / size) * size).toISOString();
      const type = String(run.type);
      const id = `${start} ${type}`;
      const row = rows.get(id) ?? {
        start,
        type,
        succeeded: 0,
        retrying: 0,
        gaveUp: 0,
        totalDurationMs: 0,
        maxDurationMs: 0,
      };
      const field = run.result === "gave_up" ? "gaveUp" : String(run.result);
      row[field] = Number(row[field]) + 1;
      const duration = finished - Date.parse(String(run.startedAt));
      row.totalDurationMs = Number(row.totalDurationMs) + duration;
      row.maxDurationMs = Math.max(Number(row.maxDurationMs), duration);
      rows.set(id, row);
    }
    return json(200, {
      since: new Date(since).toISOString(),
      until: new Date(until).toISOString(),
      bucket,
      buckets: [...rows.values()],
    });
  }

  /** 実行の記録を 1 行足す */
  addJobRun(run: {
    id?: string;
    jobId: string;
    type: string;
    attempt: number;
    result: "succeeded" | "retrying" | "gave_up";
    errorKind?: string | null;
    finishedAt: number;
    durationMs?: number;
  }): void {
    this.adminJobRuns.push({
      id: run.id ?? this.#id("run"),
      jobId: run.jobId,
      type: run.type,
      attempt: run.attempt,
      result: run.result,
      errorKind: run.errorKind ?? (run.result === "succeeded" ? null : "ECONNRESET"),
      startedAt: new Date(run.finishedAt - (run.durationMs ?? 1_000)).toISOString(),
      finishedAt: new Date(run.finishedAt).toISOString(),
    });
  }

  /** 標本を 1 つ足す（values で、既定の標本の値を上書きする） */
  addAdminSample(takenAt: number, values: Record<string, unknown> = {}): void {
    const status = this.defaultAdminStatus();
    this.adminSamples.push({
      takenAt: new Date(takenAt).toISOString(),
      backlogs: status.backlogs,
      jobQueue: status.jobQueue,
      storage: status.storage,
      memory: status.memory,
      ...values,
    });
  }

  // --- テストから状態を作る ---

  /**
   * user のセッションを作り、ブラウザの代わりに持つクッキーをそれにする（Google でログインした
   * ことにする）。前に持っていたセッションは消す（sendo と同じ）。クッキーの値を返す
   */
  signInAs(user: FakeUser = USER): string {
    if (this.cookie !== null) this.#endSession(this.cookie);
    const value = this.createSession(user);
    this.cookie = value;
    return value;
  }

  /** OAuth で許可を出したことにする */
  addGrant(input: Partial<FakeGrant> & { clientId: string }): FakeGrant {
    const grant: FakeGrant = {
      id: this.#id("grant"),
      clientName: null,
      clientKind: "metadata_document",
      scopes: ["read"],
      createdAt: this.now,
      lastUsedAt: null,
      ...input,
    };
    this.grants.set(grant.id, grant);
    return grant;
  }

  /** 今のセッションを切る（期限切れ、取り消し）。クッキーは残る */
  expireSession(): void {
    if (this.cookie !== null) this.#endSession(this.cookie);
  }

  /** セッションを消す。そのセッションの Web Push の登録も消える（sendo の web-push.md の 4） */
  #endSession(value: string): void {
    this.sessions.delete(value);
    this.pushRegistrations.delete(value);
  }

  /** user のセッションを作り、クッキーの値を返す（ブラウザに置くのはテストが行う） */
  createSession(user: FakeUser): string {
    const value = `session-${this.#nextId++}`;
    this.sessions.set(value, { ...user });
    return value;
  }

  createFolder(name: string, id = this.#id("folder")): FolderRow {
    const row: FolderRow = {
      id,
      name,
      createdAt: this.now,
      deletedAt: null,
      seq: this.#bump("folders"),
    };
    this.folders.set(id, row);
    return row;
  }

  /** ほかの端末でワークスペースを削除したことにする（同期で消した印が届く） */
  deleteWorkspace(id: string): void {
    const row = this.#mustGet(this.workspaces, id);
    row.deletedAt = this.now;
    row.seq = this.#bump("workspaces");
  }

  createWorkspace(name: string, id: string = crypto.randomUUID()): FolderRow {
    const row = { id, name, createdAt: this.now, deletedAt: null, seq: this.#bump("workspaces") };
    this.workspaces.set(id, row);
    return row;
  }

  setDefaultWorkspace(id: string): void {
    if (this.workspaceDefaultId === id) return;
    const previous = this.workspaces.get(this.workspaceDefaultId ?? "");
    if (previous) previous.seq = this.#bump("workspaces");
    const next = this.#mustGet(this.workspaces, id);
    next.seq = this.#bump("workspaces");
    this.workspaceDefaultId = id;
  }

  #workspaceJson(row: FolderRow) {
    return {
      ...folderJson(row),
      ...(this.workspaceDefaultId === null
        ? {}
        : { isDefault: this.workspaceDefaultId === row.id }),
    };
  }

  deleteFolder(id: string): void {
    const folder = this.#mustGet(this.folders, id);
    for (const feed of this.feeds.values()) {
      if (feed.folderId === id && feed.deletedAt === null) {
        feed.folderId = null;
        feed.seq = this.#bump("feeds");
      }
    }
    folder.deletedAt = this.now;
    folder.seq = this.#bump("folders");
  }

  subscribe(input: {
    url: string;
    title?: string;
    folderId?: string | null;
    workspaceId?: string | null;
    id?: string;
    iconUrl?: string | null;
  }) {
    const row: FeedRow = {
      id: input.id ?? this.#id("feed"),
      url: input.url,
      title: input.title ?? null,
      displayName: null,
      siteUrl: null,
      folderId: input.folderId ?? null,
      workspaceId: input.workspaceId ?? null,
      subscriptionId: crypto.randomUUID(),
      autoTagging: true,
      fetchState: { status: "active", lastErrorCode: null, relocationCandidate: null },
      iconUrl: input.iconUrl ?? null,
      lastFetchedAt: null,
      lastSuccessfulFetchAt: null,
      sitemap: null,
      createdAt: this.now,
      deletedAt: null,
      seq: this.#bump("feeds"),
    };
    this.feeds.set(row.id, row);
    return row;
  }

  moveFeed(feedId: string, folderId: string | null): void {
    const feed = this.#mustGet(this.feeds, feedId);
    feed.folderId = folderId;
    feed.seq = this.#bump("feeds");
  }

  renameFeed(feedId: string, displayName: string | null): void {
    const feed = this.#mustGet(this.feeds, feedId);
    feed.displayName = displayName;
    feed.seq = this.#bump("feeds");
  }

  /** ほかの端末で、購読に自動のタグを付けるかを切り替えたことにする */
  setFeedAutoTagging(feedId: string, autoTagging: boolean): void {
    const feed = this.#mustGet(this.feeds, feedId);
    feed.autoTagging = autoTagging;
    feed.seq = this.#bump("feeds");
  }

  /** 購読の取得の状態が変わったことにする（sendo がフィードを取得して失敗した、など） */
  setFeedFetchState(feedId: string, state: Partial<FakeFetchState>): void {
    const feed = this.#mustGet(this.feeds, feedId);
    feed.fetchState = { ...feed.fetchState, ...state };
    feed.seq = this.#bump("feeds");
  }

  /**
   * 購読をやめる。受信箱からは、スターを付けたもの以外を消し、消した記録を残す。その購読のベルに
   * 外した印を付ける（sendo と同じ）
   */
  unsubscribe(feedId: string): void {
    const feed = this.#mustGet(this.feeds, feedId);
    feed.deletedAt = this.now;
    feed.seq = this.#bump("feeds");
    for (const row of [...this.inbox.values()]) {
      if (row.feedId === feedId && row.starredAt === null) this.removeFromInbox(row.id);
    }
    for (const bell of this.bells.values()) {
      if (bell.subscriptionId === feed.subscriptionId) this.removeBell(bell.id);
    }
  }

  /** ほかの端末でベルを付けたことにする（購読は、そのフィードの今の購読。言葉は sendo と同じ形にする） */
  addBell(input: { feedId?: string; words?: string; id?: string }): BellRow {
    const feed = input.feedId === undefined ? undefined : this.#mustGet(this.feeds, input.feedId);
    const words = input.words === undefined ? null : parseBellWords(input.words);
    if (typeof words === "string") throw new Error(`言葉を受けられない：${words}`);
    const row: BellRow = {
      id: input.id ?? crypto.randomUUID(),
      subscriptionId: feed?.subscriptionId ?? null,
      feedId: feed?.id ?? null,
      words: words?.words ?? null,
      matchKey: words?.matchKey ?? null,
      createdAt: this.now,
      deleted: false,
      seq: this.#bump("bells"),
    };
    this.bells.set(row.id, row);
    return row;
  }

  /** ほかの端末でベルを外したことにする。もう外してあれば、何も変えない */
  removeBell(id: string): void {
    const row = this.#mustGet(this.bells, id);
    if (row.deleted) return;
    row.deleted = true;
    row.seq = this.#bump("bells");
  }

  /** 有効なベル */
  activeBells(): BellRow[] {
    return [...this.bells.values()].filter((row) => !row.deleted).sort(bySeq);
  }

  /** 記事を受信箱から消し、消した記録を残す */
  removeFromInbox(id: string): void {
    this.#mustGet(this.inbox, id);
    this.inbox.delete(id);
    this.removals.set(id, this.#bump("articles"));
    // 受信箱の行が消えたら、その記事の記事のタグに消した印を付ける（sendo のトリガー）
    for (const row of this.articleTags.values()) {
      if (row.articleId === id && !row.deleted) {
        row.deleted = true;
        row.seq = this.#bump("articleTags");
      }
    }
  }

  /** タグを作る（ほかの端末で作ったことにする） */
  addTag(name: string, input: { id?: string; description?: string } = {}): TagRow {
    const row: TagRow = {
      id: input.id ?? this.#id("tag"),
      name,
      description: input.description ?? "",
      createdAt: this.now,
      deleted: false,
      seq: this.#bump("tags"),
    };
    this.tags.set(row.id, row);
    return row;
  }

  /** タグの名前を変える */
  renameTag(id: string, name: string): void {
    const row = this.#mustGet(this.tags, id);
    row.name = name;
    row.seq = this.#bump("tags");
  }

  /** タグを消す。その記事のタグにも消した印を付ける（sendo のトリガー） */
  deleteTag(id: string): void {
    const row = this.#mustGet(this.tags, id);
    row.deleted = true;
    row.seq = this.#bump("tags");
    for (const articleTag of this.articleTags.values()) {
      if (articleTag.tagId === id && !articleTag.deleted) {
        articleTag.deleted = true;
        articleTag.seq = this.#bump("articleTags");
      }
    }
  }

  /**
   * 記事のタグを、決めた状態にする（自動の判定か、ほかの端末の手の付け外し）。見える状態が変わる
   * ときだけ番号を振る。消した印の行は生き返らせる
   */
  setArticleTag(
    articleId: string,
    tagId: string,
    state: { kind: "auto" | "manual"; on: boolean },
  ): ArticleTagRow {
    const current = [...this.articleTags.values()].find(
      (row) => row.articleId === articleId && row.tagId === tagId,
    );
    if (current === undefined) {
      const row: ArticleTagRow = {
        id: this.#id("article-tag"),
        tagId,
        articleId,
        ...state,
        deleted: false,
        seq: this.#bump("articleTags"),
      };
      this.articleTags.set(row.id, row);
      return row;
    }
    if (!current.deleted && current.kind === state.kind && current.on === state.on) return current;
    current.kind = state.kind;
    current.on = state.on;
    current.deleted = false;
    current.seq = this.#bump("articleTags");
    return current;
  }

  /** ほかの端末で手直しを取り消したことにする（手で付け外しした行だけを自動に戻して消した印を付ける） */
  revertArticleTag(articleId: string, tagId: string): void {
    for (const row of this.articleTags.values()) {
      if (
        row.articleId === articleId &&
        row.tagId === tagId &&
        row.kind === "manual" &&
        !row.deleted
      ) {
        row.kind = "auto";
        row.deleted = true;
        row.seq = this.#bump("articleTags");
      }
    }
  }

  /** 記事のタグに消した印を付ける（自動で付いていたものが外れた、など） */
  removeArticleTag(articleId: string, tagId: string): void {
    for (const row of this.articleTags.values()) {
      if (row.articleId === articleId && row.tagId === tagId && !row.deleted) {
        row.deleted = true;
        row.seq = this.#bump("articleTags");
      }
    }
  }

  /** 記事を受信箱に配る（受信の時刻はサーバーの今） */
  deliver(
    feedId: string,
    input: {
      title?: string;
      summary?: string;
      author?: string;
      publishedAt?: number;
      url?: string | null;
      id?: string;
      thumbnailUrl?: string | null;
      /** 本文の HTML（sendo がサニタイズしたあとの形で渡す） */
      content?: string | null;
      /** 翻訳（応答の形のまま） */
      translation?: unknown;
    } = {},
  ): InboxRow {
    const seq = this.#bump("articles");
    const row: InboxRow = {
      id: input.id ?? this.#id("article"),
      feedId,
      url: input.url === undefined ? "https://example.com/post" : input.url,
      title: input.title ?? null,
      summary: input.summary ?? null,
      author: input.author ?? null,
      thumbnailUrl: input.thumbnailUrl ?? null,
      content: input.content ?? null,
      publishedAt: input.publishedAt ?? this.now,
      receivedAt: this.now,
      readAt: null,
      starredAt: null,
      translation: input.translation ?? null,
      seq,
      readSeq: seq,
    };
    this.inbox.set(row.id, row);
    return row;
  }

  /**
   * 記事の翻訳が変わったことにする（応答の形のまま渡す）。sendo の訳文の表のトリガーと同じく、
   * 受信箱の行に新しい番号を振り、既読の番号は変えない
   */
  setTranslation(id: string, translation: unknown): void {
    const row = this.#mustGet(this.inbox, id);
    row.translation = translation;
    row.seq = this.#bump("articles");
  }

  /**
   * フィードのアイコンが付いた ／ 変わったことにする（sendo は 30 日に 1 回探し直す）。名前が
   * 変わったときと同じく、同期の feeds に、そのフィードの行がもう一度届く
   */
  setFeedIcon(id: string, iconUrl: string | null): void {
    const row = this.#mustGet(this.feeds, id);
    row.iconUrl = iconUrl;
    row.seq = this.#bump("feeds");
  }

  /**
   * sendo が配る形の、画像の中継の URL を作る（オリジンの付かないパス）。偽の署名は、もとの URL
   * から決まる。クライアントは、この形を組み立てない ／ 読まない
   */
  imageUrl(original: string): string {
    return `/api/v1/images?url=${encodeURIComponent(original)}&sig=${fakeSignature(original)}`;
  }

  /** 本文を取りに来たリクエスト（記事の ID） */
  readonly contentRequests: string[] = [];
  /** 元ページから抜いた全文（sendo は全文の抽出を常に動かす） */
  readonly pageContents = new Map<string, string>();
  readonly pageContentRequests: string[] = [];
  /**
   * 保管した PDF（sendo の docs/decisions/content.md の 28〜30）。ある記事の全文の応答に hasPdf を付け、
   * GET /articles/{id}/pdf で返す。全文（pageContents）がなければ、全文は空の html にする（文字が抜けて
   * いない PDF）
   */
  readonly pdfs = new Map<string, Uint8Array>();
  /** PDF を取りに来たリクエスト（記事の ID） */
  readonly pdfRequests: string[] = [];
  /** hasContent は true のまま、本文だけがなくなったことにする記事（片付けの途中など） */
  readonly contentGone = new Set<string>();
  /** 本文の出どころとして返す値（あとで、記事のページから抜いた本文の値が増える） */
  contentSource = "feed";
  /** 本文を配る前の版の sendo のふりをする（記事に hasContent を付けない） */
  omitHasContent = false;
  /** 翻訳に対応する前の版の sendo のふりをする（記事に translation を付けない） */
  omitTranslation = false;
  /**
   * 訳した本文（GET /articles/{id}/translation の content）。記事の翻訳に訳した時刻があれば返す。
   * 決めていない記事と null は、本文を訳さなかったことにする
   */
  readonly translatedContents = new Map<string, string | null>();
  /** 訳文を取りに来たリクエスト（記事の ID） */
  readonly translationContentRequests: string[] = [];
  /**
   * 訳文の応答を作ってから、返す前に待つ（その時点の訳文を返すのが遅れた場面を作る）。一度
   * 使ったら外す
   */
  translationResponseGate: Promise<void> | null = null;
  /** その場の翻訳を頼まれた記事（POST /articles/{id}/translation） */
  readonly translationRequests: string[] = [];
  /** 訳し直しを頼まれた記事（POST /articles/{id}/translation の本文 { retranslate: true }） */
  readonly retranslationRequests: string[] = [];
  /** その場の翻訳の求めに、決めた失敗を返す（null なら sendo と同じに答える） */
  translationRequestError: { status: number; code: string } | null = null;
  /** その場の翻訳の求めに答える前に待つ（返る前にほかの操作をする場面を作る） */
  translationRequestGate: Promise<void> | null = null;

  /** 画像の中継が返す状態（200 なら 1×1 の PNG）。502 は配信元から取れない、など */
  imageStatus = 200;
  /** もとの URL ごとに、中継が返す状態（決めていない URL は imageStatus） */
  readonly imageStatusFor = new Map<string, number>();
  /** 画像の中継に来たリクエスト（もとの URL） */
  readonly imageRequests: string[] = [];

  /** 別の端末で既読・スターを変えたことにする */
  setArticleState(id: string, state: { read?: boolean; starred?: boolean }): void {
    const row = this.#mustGet(this.inbox, id);
    row.seq = this.#bump("articles");
    if (state.read !== undefined) {
      const readAt = state.read ? (row.readAt ?? this.now) : null;
      if (readAt !== row.readAt) row.readSeq = row.seq;
      row.readAt = readAt;
    }
    if (state.starred !== undefined) {
      row.starredAt = state.starred ? (row.starredAt ?? this.now) : null;
    }
  }

  /** ほかの端末が設定を置いたことにする。今と同じ値なら、何も変えない */
  putSetting(deviceType: string, name: string, value: unknown): void {
    const key = `${deviceType}\n${name}`;
    const row = this.settings.get(key);
    if (row !== undefined && !row.deleted && JSON.stringify(row.value) === JSON.stringify(value)) {
      return;
    }
    this.settings.set(key, {
      deviceType,
      name,
      value,
      deleted: false,
      seq: this.#bump("settings"),
    });
  }

  /** ほかの端末が設定を消したことにする。ない項目、もう消してある項目は、何も変えない */
  removeSetting(deviceType: string, name: string): void {
    const row = this.settings.get(`${deviceType}\n${name}`);
    if (row === undefined || row.deleted) return;
    row.deleted = true;
    row.value = undefined;
    row.seq = this.#bump("settings");
  }

  /** その種類の、消していない項目（名前から値へ） */
  settingsOf(deviceType: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const row of this.settings.values()) {
      if (row.deviceType === deviceType && !row.deleted) out[row.name] = row.value;
    }
    return out;
  }

  /** 消した印と記録をすべて物理的に消す。それより古いカーソルには 400 を返すようになる */
  purgeTombstones(): void {
    for (const [table, rows] of [
      ["folders", this.folders],
      ["feeds", this.feeds],
    ] as const) {
      for (const [id, row] of rows) {
        if (row.deletedAt === null) continue;
        rows.delete(id);
        this.#purgedUpTo[table] = Math.max(this.#purgedUpTo[table], row.seq);
      }
    }
    for (const seq of this.removals.values()) {
      this.#purgedUpTo.articles = Math.max(this.#purgedUpTo.articles, seq);
    }
    this.removals.clear();
    for (const [key, row] of this.settings) {
      if (!row.deleted) continue;
      this.settings.delete(key);
      this.#purgedUpTo.settings = Math.max(this.#purgedUpTo.settings, row.seq);
    }
    for (const [id, row] of this.bells) {
      if (!row.deleted) continue;
      this.bells.delete(id);
      this.#purgedUpTo.bells = Math.max(this.#purgedUpTo.bells, row.seq);
    }
    for (const [id, row] of this.tags) {
      if (!row.deleted) continue;
      this.tags.delete(id);
      this.#purgedUpTo.tags = Math.max(this.#purgedUpTo.tags, row.seq);
    }
    for (const [id, row] of this.articleTags) {
      if (!row.deleted) continue;
      this.articleTags.delete(id);
      this.#purgedUpTo.articleTags = Math.max(this.#purgedUpTo.articleTags, row.seq);
    }
  }

  advance(ms: number): void {
    this.now += ms;
  }

  /**
   * 次からのリクエストを、順に失敗させる。"network" なら届かない、数ならその状態コードを返す、
   * "hang" なら中断されるまで答えない、"hang-body" ならヘッダーと本文の頭だけ返して本文を止める
   * （中断の合図を見ず、読み手が取り消すまで止まったまま）、null ならふつうに答える
   * （例：failNext(null, "network") で 2 つめだけ届かない）
   */
  failNext(...failures: Failure[]): void {
    this.#failures.push(...failures);
  }

  /**
   * 閲覧を記録したことにする（ほかの端末で読んだ、など。sendo の activity.md の 1〜3）。記事は受信箱にあるもの。
   * startedAt はミリ秒の数
   */
  recordView(input: {
    articleId: string;
    startedAt: number;
    activeSeconds: number;
    depth: number;
    id?: string;
    user?: FakeUser;
  }): void {
    const id = input.id ?? crypto.randomUUID();
    const key = `${(input.user ?? USER).id}:${id}`;
    this.#mustGet(this.inbox, input.articleId);
    this.views.set(key, {
      id,
      articleId: input.articleId,
      startedAt: new Date(input.startedAt).toISOString(),
      activeSeconds: input.activeSeconds,
      depth: input.depth,
    });
    this.#noteActivitySubject(key, input.articleId);
  }

  /** リンクを開いたことを記録したことにする。openedAt はミリ秒の数 */
  recordLinkOpen(input: {
    articleId: string;
    openedAt: number;
    url?: string;
    kind?: "original" | "body";
    id?: string;
    user?: FakeUser;
  }): void {
    const id = input.id ?? crypto.randomUUID();
    const key = `${(input.user ?? USER).id}:${id}`;
    const row = this.#mustGet(this.inbox, input.articleId);
    this.links.set(key, {
      id,
      articleId: input.articleId,
      openedAt: new Date(input.openedAt).toISOString(),
      kind: input.kind ?? "original",
      url: input.url ?? row.url ?? "https://example.com/",
    });
    this.#noteActivitySubject(key, input.articleId);
  }

  /** 記録を作ったときの記事とフィード（名前は、そのときの購読の名前）を覚える */
  #noteActivitySubject(key: string, articleId: string): void {
    const row = this.inbox.get(articleId);
    if (row === undefined) return;
    const feed = this.feeds.get(row.feedId);
    this.#activitySubjects.set(key, {
      articleTitle: row.title,
      articleUrl: row.url,
      feedId: row.feedId,
      feedTitle: feed === undefined ? null : (feed.displayName ?? feed.title),
    });
  }

  /** 利用者の健全性の指標（sendo の user-health.md の 6・7）。workspaceIds は sendo と同じ形で受ける */
  #userHealth(params: URLSearchParams): Response {
    if (this.userHealthBody !== null) return json(200, this.userHealthBody);
    let workspaceIds: Set<string> | null = null;
    if (params.has("workspaceIds")) {
      const values = params.getAll("workspaceIds");
      if (values.length !== 1) return error(400, "invalid_request", "workspaceIds more than once");
      const ids = (values[0] ?? "").split(",");
      if (ids.length > 100 || ids.some((id) => id === "" || id.length > 64)) {
        return error(400, "invalid_request", "workspaceIds");
      }
      workspaceIds = new Set(ids);
    }
    const judgedAt = new Date(this.now).toISOString();
    const ok = (metric: string) => ({
      metric,
      state: "ok",
      value: null,
      unit: null,
      judgedAt,
      description: null,
      targets: [],
    });
    return json(200, {
      health: this.userHealth ?? [
        ok("subscription-fetch-failure"),
        ok("subscription-quiet"),
        ok("bell-limited"),
      ],
      workspaces:
        workspaceIds === null
          ? null
          : [...this.workspaces.values()]
              .filter((row) => row.deletedAt === null && workspaceIds.has(row.id))
              .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
              .map((row) => ({ id: row.id, name: row.name })),
    });
  }

  /**
   * 読書の記録の集計（sendo の activity.md の 8）。期間に始めた閲覧と、期間に開いたリンクを、そのユーザーの分だけ
   * 数える。workspaceIds を渡すと、記録のフィードの今の有効な購読が、そのどれかに属する記録だけを数える。
   * 90 日より前を数えない決まりは、偽では見ない
   */
  #activitySummary(params: URLSearchParams, user: FakeUser): Response {
    const invalid = (message: string) => error(400, "invalid_request", message);
    const since = Date.parse(params.get("since") ?? "");
    const until = Date.parse(params.get("until") ?? "");
    if (!Number.isFinite(since) || !Number.isFinite(until)) return invalid("since and until");
    if (
      !OFFSET_TIME.test(params.get("since") ?? "") ||
      !OFFSET_TIME.test(params.get("until") ?? "")
    ) {
      return invalid("since and until need an offset");
    }
    if (since >= until) return invalid("since must be before until");
    const groupBy = params.get("groupBy");
    if (groupBy !== "article" && groupBy !== "feed" && groupBy !== "weekday_hour") {
      return invalid("groupBy");
    }
    const rawLimit = params.get("limit");
    if (groupBy === "weekday_hour" && rawLimit !== null) return invalid("limit with weekday_hour");
    const limit = rawLimit === null ? 20 : Number(rawLimit);
    if (!/^[0-9]+$/.test(rawLimit ?? "20") || limit < 1 || limit > 100) return invalid("limit");
    const timeZone = params.get("timeZone");
    if (groupBy === "weekday_hour") {
      if (timeZone === null) return invalid("timeZone");
      try {
        new Intl.DateTimeFormat("en", { timeZone });
      } catch {
        return invalid("timeZone");
      }
    }
    let workspaceIds: Set<string> | null = null;
    if (this.activitySummaryWorkspacesSupported && params.has("workspaceIds")) {
      const values = params.getAll("workspaceIds");
      if (values.length !== 1) return invalid("workspaceIds more than once");
      const ids = (values[0] ?? "").split(",");
      if (ids.length > 100 || ids.some((id) => id === "" || id.length > 64)) {
        return invalid("workspaceIds");
      }
      workspaceIds = new Set(ids);
    }

    const prefix = `${user.id}:`;
    const inScope = (key: string): boolean => {
      if (workspaceIds === null) return true;
      const feedId = this.#activitySubjects.get(key)?.feedId;
      const feed = feedId === undefined ? undefined : this.feeds.get(feedId);
      return (
        feed !== undefined &&
        feed.deletedAt === null &&
        feed.workspaceId !== null &&
        workspaceIds.has(feed.workspaceId) &&
        this.workspaces.get(feed.workspaceId)?.deletedAt === null
      );
    };
    const views = [...this.views.entries()].filter(([key, view]) => {
      const at = Date.parse(view.startedAt);
      return key.startsWith(prefix) && at >= since && at < until && inScope(key);
    });
    const links = [...this.links.entries()].filter(([key, link]) => {
      const at = Date.parse(link.openedAt);
      return key.startsWith(prefix) && at >= since && at < until && inScope(key);
    });

    interface Group {
      id: string;
      subject: ActivitySubject | undefined;
      subjectAt: number;
      views: number;
      activeSeconds: number;
      maxDepth: number | null;
      linkOpens: number;
      firstAt: number;
      lastAt: number;
      articles: Set<string>;
    }
    const groups = new Map<string, Group>();
    const add = (
      id: string,
      key: string,
      articleId: string,
      at: number,
      view: RecordedView | null,
    ): void => {
      const group = groups.get(id) ?? {
        id,
        subject: undefined,
        subjectAt: Number.NEGATIVE_INFINITY,
        views: 0,
        activeSeconds: 0,
        maxDepth: null,
        linkOpens: 0,
        firstAt: at,
        lastAt: at,
        articles: new Set<string>(),
      };
      // 名前は、時刻がいちばん新しい行の値を使う
      if (at >= group.subjectAt) {
        group.subject = this.#activitySubjects.get(key);
        group.subjectAt = at;
      }
      group.articles.add(articleId);
      group.firstAt = Math.min(group.firstAt, at);
      group.lastAt = Math.max(group.lastAt, at);
      if (view === null) group.linkOpens += 1;
      else {
        group.views += 1;
        group.activeSeconds += view.activeSeconds;
        group.maxDepth = Math.max(group.maxDepth ?? 0, view.depth);
      }
      groups.set(id, group);
    };
    const groupId = (key: string, articleId: string): string | null =>
      groupBy === "feed" ? (this.#activitySubjects.get(key)?.feedId ?? null) : articleId;
    for (const [key, view] of views) {
      const id = groupId(key, view.articleId);
      if (id !== null) add(id, key, view.articleId, Date.parse(view.startedAt), view);
    }
    for (const [key, link] of links) {
      const id = groupId(key, link.articleId);
      if (id !== null) add(id, key, link.articleId, Date.parse(link.openedAt), null);
    }
    const sorted = [...groups.values()].sort(
      (a, b) =>
        b.activeSeconds - a.activeSeconds ||
        b.lastAt - a.lastAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

    const slots = new Map<
      string,
      { weekday: number; hour: number; views: number; activeSeconds: number }
    >();
    if (groupBy === "weekday_hour" && timeZone !== null) {
      const format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "short",
        hour: "numeric",
        hourCycle: "h23",
      });
      const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
      for (const [, view] of views) {
        const parts = format.formatToParts(Date.parse(view.startedAt));
        const weekday = weekdays.indexOf(parts.find((p) => p.type === "weekday")?.value ?? "") + 1;
        const hour = Number(parts.find((p) => p.type === "hour")?.value);
        const slotKey = `${weekday}:${hour}`;
        const slot = slots.get(slotKey) ?? { weekday, hour, views: 0, activeSeconds: 0 };
        slot.views += 1;
        slot.activeSeconds += view.activeSeconds;
        slots.set(slotKey, slot);
      }
    }

    const iso = (ms: number) => new Date(ms).toISOString();
    return json(200, {
      totals: {
        views: views.length,
        activeSeconds: views.reduce((sum, [, view]) => sum + view.activeSeconds, 0),
        articles: new Set([...views, ...links].map(([, row]) => row.articleId)).size,
        linkOpens: links.length,
      },
      ...(this.activitySummaryWorkspacesSupported && {
        workspaces:
          workspaceIds === null
            ? null
            : [...this.workspaces.values()]
                .filter((row) => row.deletedAt === null && workspaceIds.has(row.id))
                .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
                .map((row) => ({ id: row.id, name: row.name })),
      }),
      articles:
        groupBy === "article"
          ? sorted.slice(0, limit).map((group) => {
              const row = this.inbox.get(group.id);
              return {
                article: {
                  id: group.id,
                  title: group.subject?.articleTitle ?? null,
                  url: group.subject?.articleUrl ?? null,
                },
                feed:
                  group.subject === undefined
                    ? null
                    : { id: group.subject.feedId, title: group.subject.feedTitle },
                views: group.views,
                activeSeconds: group.activeSeconds,
                maxDepth: group.maxDepth,
                linkOpens: group.linkOpens,
                firstAt: iso(group.firstAt),
                lastAt: iso(group.lastAt),
                starred: row === undefined ? null : row.starredAt !== null,
              };
            })
          : null,
      feeds:
        groupBy === "feed"
          ? sorted.slice(0, limit).map((group) => ({
              feed: { id: group.id, title: group.subject?.feedTitle ?? null },
              views: group.views,
              articles: group.articles.size,
              activeSeconds: group.activeSeconds,
              linkOpens: group.linkOpens,
            }))
          : null,
      slots:
        groupBy === "weekday_hour"
          ? [...slots.values()].sort((a, b) => a.weekday - b.weekday || a.hour - b.hour)
          : null,
      truncated: groupBy !== "weekday_hour" && sorted.length > limit,
    });
  }

  // --- HTTP ---

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v1/, "");
    this.requests.push(`${request.method} ${path}${url.search}`);

    await this.onRequest?.(`${request.method} ${path}`);
    const failure = this.#failures.shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure === "hang") {
      // 呼ぶ側が init に渡した合図を直接見る（Request の signal の引き継ぎは、Node では
      // 弱い参照で、回収されると中断が届かないことがある）
      const signal = init?.signal ?? request.signal;
      return new Promise((_, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    }
    if (failure === "hang-body") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode('{"cursor":')),
          cancel: () => {
            this.cancelledBodies += 1;
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (typeof failure === "number") return error(failure, "injected", "injected failure");

    // ログイン（ページの移動）とログアウトは、セッションがなくても受ける
    const fromBrowser = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
    const sessionValue = fromBrowser ?? this.cookie;
    if (request.method === "GET" && path === "/auth/google/login") {
      return this.#login(url.searchParams.get("returnTo"), fromBrowser);
    }
    if (request.method === "POST" && path === "/auth/logout") {
      this.logouts += 1;
      if (sessionValue === null) return new Response(null, { status: 204 });
      if (fromBrowser !== null && !isSameOrigin(request)) {
        return error(403, "forbidden", "cross-site requests are not allowed");
      }
      this.#endSession(sessionValue);
      if (this.cookie === sessionValue) this.cookie = null;
      return new Response(null, {
        status: 204,
        headers: { "set-cookie": `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure` },
      });
    }

    if (request.headers.has("authorization")) {
      return error(401, "unauthorized", "access tokens are not accepted from the reader");
    }
    if (request.method === "GET" && path === "/images") {
      // 認証（クッキー）、署名、配信元の順に確かめる（sendo の docs/decisions/images.md）
      const known = sessionValue === null ? undefined : this.sessions.get(sessionValue);
      if (known === undefined) return imageError(401, "unauthorized");
      const original = url.searchParams.get("url") ?? "";
      if (url.searchParams.get("sig") !== fakeSignature(original)) {
        return imageError(403, "invalid_signature");
      }
      this.imageRequests.push(original);
      const status = this.imageStatusFor.get(original) ?? this.imageStatus;
      if (status !== 200) return imageError(status, "image_unavailable");
      return new Response(TINY_PNG.slice(), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(TINY_PNG.byteLength),
          "cache-control": "private, max-age=2592000",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "cross-origin-resource-policy": "same-origin",
        },
      });
    }
    const user = sessionValue === null ? undefined : this.sessions.get(sessionValue);
    if (user === undefined) {
      return error(401, "unauthorized", "a valid access token or session is required");
    }
    if (fromBrowser !== null && !SAFE_METHODS.has(request.method) && !isSameOrigin(request)) {
      return error(403, "forbidden", "cross-site requests are not allowed");
    }
    if (request.method === "GET" && path === "/me") {
      return json(200, {
        user: { id: user.id, email: user.email },
        ...(this.adminSupported && { isAdmin: this.adminEmails.has(user.email) }),
      });
    }
    if (path.startsWith("/admin/")) return this.#admin(request, path, user);
    if (path === "/push" || path === "/push/registration") {
      return this.#pushRequest(request, path, sessionValue ?? "");
    }
    if (path === "/tokens" || path.startsWith("/tokens/")) return this.#tokens(request, path);
    if (path === "/oauth/grants" || path.startsWith("/oauth/grants/")) {
      return this.#grants(request, path);
    }
    if (
      request.method === "POST" &&
      (path === "/oauth/authorize/check" || path === "/oauth/authorize/decide")
    ) {
      return this.#authorize(request, path);
    }
    if (request.method === "GET" && path === "/sync") {
      return this.#sync(
        url.searchParams.get("cursor"),
        this.savedPagesSupported && url.searchParams.get("includeSaved") === "true",
        this.workspacesSupported && url.searchParams.get("includeWorkspaces") === "true",
        user.id,
        this.bellsSupported && url.searchParams.get("includeBells") === "true",
        this.tagsSupported && url.searchParams.get("includeTags") === "true",
      );
    }
    if (this.tagsSupported && path.startsWith("/tags")) {
      const tagResponse = await this.#tagRequest(request, path);
      if (tagResponse !== null) return tagResponse;
    }
    const articleTag = /^\/articles\/([^/]+)\/tags\/([^/]+)$/.exec(path);
    if (this.tagsSupported && articleTag !== null) {
      const articleId = decodeURIComponent(articleTag[1] ?? "");
      const tagId = decodeURIComponent(articleTag[2] ?? "");
      return this.#articleTagRequest(request, articleId, tagId);
    }
    if (request.method === "GET" && path === "/articles") {
      this.articleListRequests.push(`${url.pathname}${url.search}`);
      const failure = this.articleListFailures.shift() ?? null;
      if (failure === "network") throw new TypeError("fetch failed");
      if (failure === 400) return error(400, "invalid_cursor", "cursor is invalid");
      if (failure !== null) return error(failure, "injected", `failed with ${failure}`);
      const response = this.#listArticles(url.searchParams);
      const gate = this.articleListGate;
      this.articleListGate = null;
      if (gate !== null) await gate;
      return response;
    }
    if (request.method === "POST" && path === "/activity") {
      const { events } = (await request.json()) as { events: ActivityEvent[] };
      if (events.length > 50) return error(400, "invalid_request", "at most 50 events");
      if (!this.viewsSupported && events.some((event) => !("occurredAt" in event))) {
        return error(400, "invalid_request", "occurredAt is required");
      }
      this.activityRequests.push(events);
      let recorded = 0;
      for (const event of events) {
        // 前の版の開封の記録は、誤りにせず記録しない
        if (!("type" in event)) continue;
        const key = `${user.id}:${event.id}`;
        if (event.type === "link_opened") {
          // 同じイベント ID がもうあれば何もしない。閲覧の短さによらず記録する
          if (this.links.has(key) || !this.inbox.has(event.articleId)) continue;
          const { id, articleId, openedAt, kind, url } = event;
          this.links.set(key, { id, articleId, openedAt, kind, url });
          this.#noteActivitySubject(key, articleId);
          recorded += 1;
          continue;
        }
        const existing = this.views.get(key);
        if (existing !== undefined) {
          if (existing.articleId !== event.articleId) continue;
          const activeSeconds = Math.max(existing.activeSeconds, event.activeSeconds);
          const depth = Math.max(existing.depth, event.depth);
          if (activeSeconds === existing.activeSeconds && depth === existing.depth) continue;
          this.views.set(key, { ...existing, activeSeconds, depth });
          recorded += 1;
          continue;
        }
        if (!this.inbox.has(event.articleId) || event.activeSeconds < MIN_VIEW_SECONDS) continue;
        const { id, articleId, startedAt, activeSeconds, depth } = event;
        this.views.set(key, { id, articleId, startedAt, activeSeconds, depth });
        this.#noteActivitySubject(key, articleId);
        recorded += 1;
      }
      return json(200, { recorded });
    }
    if (request.method === "GET" && path === "/activity/summary") {
      if (!this.activitySummarySupported) return error(404, "not_found", "not found");
      if (this.activitySummaryStatus !== null) {
        return error(this.activitySummaryStatus, "invalid_request", "injected");
      }
      return this.#activitySummary(url.searchParams, user);
    }
    if (request.method === "GET" && path === "/health") {
      if (!this.userHealthSupported) return error(404, "not_found", "not found");
      if (this.userHealthStatus !== null) {
        return error(this.userHealthStatus, "invalid_request", "injected");
      }
      return this.#userHealth(url.searchParams);
    }
    if (this.savedPagesSupported && (path === "/saved" || path.startsWith("/saved/"))) {
      const pages = this.#savedPages.get(user.id) ?? new Map<string, SavedPageRow>();
      this.#savedPages.set(user.id, pages);
      if (request.method === "PUT" && path === "/saved") {
        const body = (await request.json()) as { url: string; title?: string };
        const url = new URL(body.url).href;
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
        const id = [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
        let row = pages.get(id);
        if (row === undefined || row.deleted) {
          if ([...pages.values()].filter((page) => !page.deleted).length >= this.maxSavedPages) {
            return error(409, "saved_limit_reached", "Saved pages limit reached");
          }
          row = {
            id,
            url,
            title: body.title ?? null,
            savedAt: this.now,
            deleted: false,
            seq: ++this.#maxSeq.savedPages,
          };
          pages.set(id, row);
        }
        return json(200, { page: savedPageJson(row) });
      }
      if (request.method === "DELETE") {
        const row = pages.get(path.slice("/saved/".length));
        if (row !== undefined && !row.deleted) {
          row.deleted = true;
          row.seq = ++this.#maxSeq.savedPages;
        }
        return new Response(null, { status: 204 });
      }
    }
    if (this.bellsSupported && (path === "/bells" || path.startsWith("/bells/"))) {
      return this.#bellRequest(request, path);
    }
    if (request.method === "GET" && path === "/folders") {
      const items = [...this.folders.values()].filter((row) => row.deletedAt === null);
      return json(200, { items: items.map(folderJson) });
    }
    if (request.method === "GET" && path === "/feeds") {
      const items = [...this.feeds.values()].filter((row) => row.deletedAt === null);
      return json(200, {
        items: items.map((feed) => ({
          ...this.#feedJson(feed),
          ...(this.sitemapBaselineSupported && { sitemap: sitemapJson(feed.sitemap) }),
        })),
      });
    }
    if (request.method === "GET" && path === "/feeds/discover") {
      const target = url.searchParams.get("url") ?? "";
      if (!target.startsWith("https://")) return error(400, "url_not_allowed", "not allowed");
      const candidates = this.discoverable.get(target);
      if (candidates === undefined) return error(422, "fetch_failed", "could not fetch");
      return json(200, { candidates });
    }
    if (request.method === "GET" && path === "/feeds/preview") {
      if (!this.previewSupported) return error(404, "not_found", "not found");
      const target = url.searchParams.get("url") ?? "";
      if (!target.startsWith("https://")) return error(400, "url_not_allowed", "not allowed");
      await this.previewGate;
      const candidate = this.discoverable.get(target)?.[0];
      if (candidate !== undefined) return json(200, { kind: "feed", feed: candidate, page: null });
      if (this.fetchable.has(target)) {
        const title = this.fetchable.get(target) ?? null;
        return json(200, { kind: "feed", feed: { url: target, title }, page: null });
      }
      const preview = this.previewable.get(target);
      if (preview === undefined) return error(422, "fetch_failed", "could not fetch");
      if ("code" in preview) return error(preview.status, preview.code, "preview failed");
      const sitemap = preview.sitemap ?? null;
      if (preview.articles.length === 0 && sitemap === null) {
        return error(422, "no_articles", "no articles");
      }
      if (!this.sitemapPreviewSupported) {
        const { sitemap: _, ...older } = preview;
        return json(200, { kind: "page", feed: null, page: older });
      }
      return json(200, { kind: "page", feed: null, page: { ...preview, sitemap } });
    }
    if (request.method === "POST" && path === "/opml") {
      const xml = await request.text();
      this.opmlImports.push(xml);
      const accepted = (xml.match(/xmlUrl=/g) ?? []).length;
      return json(202, { accepted, skippedCount: 0, skipped: [] });
    }
    const body = request.body === null ? {} : ((await request.json()) as Record<string, unknown>);
    if (path.startsWith("/settings/")) {
      if (!this.settingsSupported) return error(404, "not_found", "not found");
      return this.#settings(request.method, path.slice("/settings/".length), body);
    }
    if (this.workspacesSupported && (path === "/workspaces" || path.startsWith("/workspaces/"))) {
      return this.#workspaceRequest(request.method, path, body);
    }
    if (request.method === "POST" && path === "/feeds") {
      this.subscribeRequests.push(body);
      const workspaceId = this.workspacesSupported
        ? (body.workspaceId as string | null | undefined)
        : undefined;
      if (typeof workspaceId === "string" && this.workspaces.get(workspaceId)?.deletedAt !== null) {
        return error(400, "workspace_not_found", "workspace does not exist");
      }
      const requestedUrl = String(body.url ?? "");
      const folderId = (body.folderId as string | null | undefined) ?? null;
      if (folderId !== null && this.folders.get(folderId)?.deletedAt !== null) {
        return error(400, "folder_not_found", "folder does not exist");
      }
      // フィードが見つからなければ、プレビューと同じく一覧のページとして読み、そのフィードを購読する
      const listPage = this.fetchable.has(requestedUrl)
        ? undefined
        : this.previewable.get(requestedUrl);
      if (listPage !== undefined && "code" in listPage) {
        return error(listPage.status, listPage.code, "could not read the list page");
      }
      // 区切りを付けた購読は、プレビューが区切りの候補を返すときだけ受ける（sendo の
      // page-feed-sitemaps.md の 1）。フィードの鍵は、一覧のページと、並べ替えた区切りの組
      const prefixes = body.sitemapPrefixes as unknown;
      let sitemapKey: string | null = null;
      if (prefixes !== undefined) {
        if (
          !Array.isArray(prefixes) ||
          prefixes.length < 1 ||
          prefixes.length > 5 ||
          !prefixes.every(
            (prefix) =>
              typeof prefix === "string" &&
              prefix.length <= 200 &&
              prefix.startsWith("/") &&
              prefix.endsWith("/"),
          )
        ) {
          return error(400, "invalid_request", "sitemapPrefixes: 1 to 5 paths");
        }
        if (listPage === undefined || (listPage.sitemap ?? null) === null) {
          return error(422, "sitemap_not_available", "the page offers no sitemap prefixes");
        }
        sitemapKey = [...new Set(prefixes as string[])].sort().join(" ");
      } else if (listPage?.articles.length === 0) {
        return error(422, "no_articles", "no articles");
      }
      const feedUrl = listPage?.url ?? requestedUrl;
      const existing = [...this.feeds.values()].find(
        (row) =>
          row.url === feedUrl &&
          row.deletedAt === null &&
          (this.#sitemapKeys.get(row.id) ?? null) === sitemapKey,
      );
      if (existing !== undefined) return json(200, { feed: this.#feedJson(existing) });
      if (listPage === undefined && !this.fetchable.has(feedUrl)) {
        return error(422, "feed_not_found", "no feed");
      }
      const pageTitle =
        (listPage === undefined ? this.fetchable.get(feedUrl) : listPage.title) ?? undefined;
      // サイトマップの方式のフィードの名前は、一覧のページの名前に区切りを添える
      const title =
        sitemapKey === null
          ? pageTitle
          : `${pageTitle ?? ""} (${sitemapKey.split(" ").join(", ")})`.trim();
      // sendo のフィードは共有なので、やめたフィードを購読し直すと、同じフィードに新しい購読ができる
      const previous = [...this.feeds.values()].find(
        (row) => row.url === feedUrl && (this.#sitemapKeys.get(row.id) ?? null) === sitemapKey,
      );
      const created = this.subscribe({
        url: feedUrl,
        folderId,
        workspaceId:
          workspaceId ?? (this.defaultWorkspaceOnSubscribe ? this.workspaceDefaultId : null),
        ...(title ? { title } : {}),
        ...(previous !== undefined && { id: previous.id }),
      });
      if (sitemapKey !== null) {
        this.#sitemapKeys.set(created.id, sitemapKey);
        created.sitemap = { baselineAt: null, urlCount: null, prefixes: sitemapKey.split(" ") };
      }
      return json(201, { feed: this.#feedJson(created) });
    }

    const contentMatch = /^\/articles\/([^/]+)\/content$/.exec(path);
    if (request.method === "GET" && contentMatch !== null) {
      const id = decodeURIComponent(contentMatch[1] ?? "");
      if (url.searchParams.get("source") === "page") {
        this.pageContentRequests.push(id);
        if (!this.inbox.has(id)) return error(404, "not_found", "article does not exist");
        const html = this.pageContents.get(id);
        if (this.pdfs.has(id)) return json(200, { html: html ?? "", source: "page", hasPdf: true });
        if (html === undefined) {
          return error(404, "page_content_unavailable", "page content unavailable");
        }
        return json(200, { html, source: "page" });
      }

      this.contentRequests.push(id);
      const row = this.inbox.get(id);
      if (row === undefined) return error(404, "not_found", "article does not exist");
      if (row.content === null || this.contentGone.has(id)) {
        return error(404, "no_content", "article has no content");
      }
      return json(200, { html: row.content, source: this.contentSource });
    }

    const pdfMatch = /^\/articles\/([^/]+)\/pdf$/.exec(path);
    if (request.method === "GET" && pdfMatch !== null) {
      const id = decodeURIComponent(pdfMatch[1] ?? "");
      this.pdfRequests.push(id);
      const pdf = this.pdfs.get(id);
      if (!this.inbox.has(id)) return error(404, "not_found", "article does not exist");
      if (pdf === undefined) return error(404, "no_pdf", "article has no pdf");
      return new Response(pdf.slice(), {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "cross-origin-resource-policy": "same-origin",
          "referrer-policy": "no-referrer",
          "content-disposition": `attachment; filename="${id}.pdf"`,
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    }

    let match = /^\/articles\/([^/]+)$/.exec(path);
    if (request.method === "PATCH" && match !== null && match[1] !== "mark-read") {
      const row = this.inbox.get(decodeURIComponent(match[1] ?? ""));
      if (row === undefined) return error(404, "not_found", "article does not exist");
      this.setArticleState(row.id, body as { read?: boolean; starred?: boolean });
      return json(200, { article: { id: row.id } });
    }
    if (request.method === "POST" && path === "/articles/mark-read") {
      return this.#markRead(body);
    }
    match = /^\/articles\/([^/]+)\/translation$/.exec(path);
    if (request.method === "POST" && match !== null) {
      return this.#requestTranslation(decodeURIComponent(match[1] ?? ""), body);
    }
    if (request.method === "GET" && match !== null) {
      return this.#getTranslation(decodeURIComponent(match[1] ?? ""));
    }
    if (request.method === "POST" && path === "/folders") {
      // sendo の #48 と同じく、クライアントが決めた ID（小文字の UUID）を受ける
      this.folderRequests.push(body);
      const name = String(body.name ?? "").trim();
      if (name === "") return error(400, "invalid_request", "name: empty");
      const id = body.id as string | undefined;
      if (id !== undefined && !UUID.test(id)) {
        return error(400, "invalid_request", "id: not a lowercase UUID");
      }
      if (id !== undefined) {
        const same = this.folders.get(id);
        // 送り直し。作らずに、今のフォルダを返す
        if (same !== undefined && same.deletedAt === null) {
          return json(200, { folder: folderJson(same) });
        }
        // 消したフォルダか、ほかの人のフォルダの ID
        if (same !== undefined || this.foreignFolderIds.has(id)) {
          return error(409, "folder_id_taken", "this folder id is taken");
        }
      }
      if (this.#folderByName(name) !== undefined) {
        return error(409, "folder_exists", "a folder with this name exists");
      }
      return json(201, { folder: folderJson(this.createFolder(name, id)) });
    }
    match = /^\/folders\/([^/]+)$/.exec(path);
    if (match !== null) {
      const folder = this.folders.get(decodeURIComponent(match[1] ?? ""));
      if (folder === undefined || folder.deletedAt !== null) {
        return error(404, "not_found", "folder does not exist");
      }
      if (request.method === "PATCH") {
        const name = String(body.name ?? "").trim();
        const other = this.#folderByName(name);
        if (other !== undefined && other.id !== folder.id) {
          return error(409, "folder_exists", "a folder with this name exists");
        }
        folder.name = name;
        folder.seq = this.#bump("folders");
        return json(200, { folder: folderJson(folder) });
      }
      if (request.method === "DELETE") {
        this.deleteFolder(folder.id);
        return new Response(null, { status: 204 });
      }
    }
    match = /^\/feeds\/([^/]+)$/.exec(path);
    if (match !== null) {
      const feed = this.feeds.get(decodeURIComponent(match[1] ?? ""));
      if (feed === undefined || feed.deletedAt !== null) {
        return error(404, "not_found", "feed does not exist");
      }
      if (request.method === "PATCH") {
        const folderId = body.folderId as string | null | undefined;
        const workspaceId = this.workspacesSupported
          ? (body.workspaceId as string | null | undefined)
          : undefined;
        if (workspaceId !== undefined && body.subscriptionId !== feed.subscriptionId) {
          return error(404, "not_found", "subscription does not exist");
        }
        if (
          typeof workspaceId === "string" &&
          this.workspaces.get(workspaceId)?.deletedAt !== null
        ) {
          return error(400, "workspace_not_found", "workspace does not exist");
        }
        const displayName = body.displayName;
        const autoTagging = this.autoTaggingSupported ? body.autoTagging : undefined;
        if (autoTagging !== undefined && typeof autoTagging !== "boolean") {
          return error(400, "invalid_request", "invalid subscription update");
        }
        if (typeof folderId === "string" && this.folders.get(folderId)?.deletedAt !== null) {
          return error(400, "folder_not_found", "folder does not exist");
        }
        const name = typeof displayName === "string" ? displayName.trim() : displayName;
        if (
          (folderId === undefined &&
            name === undefined &&
            workspaceId === undefined &&
            autoTagging === undefined) ||
          (name !== undefined &&
            name !== null &&
            (typeof name !== "string" || name.length === 0 || name.length > 200))
        ) {
          return error(400, "invalid_request", "invalid subscription update");
        }
        if (folderId !== undefined) feed.folderId = folderId;
        if (workspaceId !== undefined) feed.workspaceId = workspaceId;
        if (name !== undefined) feed.displayName = name;
        // autoTagging だけを今と同じ値で送ったときは、変更番号を振らない（auto-tagging.md の 9）
        const unchanged =
          folderId === undefined &&
          name === undefined &&
          workspaceId === undefined &&
          autoTagging === feed.autoTagging;
        if (autoTagging !== undefined) feed.autoTagging = autoTagging;
        if (!unchanged) feed.seq = this.#bump("feeds");
        return json(200, { feed: this.#feedJson(feed) });
      }
      if (request.method === "DELETE") {
        this.unsubscribe(feed.id);
        return new Response(null, { status: 204 });
      }
    }
    return error(404, "not_found", "Not Found");
  };

  /** ベルの一覧・付ける・外す（sendo の docs/decisions/notifications.md の 5） */
  async #bellRequest(request: Request, path: string): Promise<Response> {
    if (request.method === "GET" && path === "/bells") {
      return json(200, { items: this.activeBells().map(bellJson) });
    }
    if (request.method === "POST" && path === "/bells") {
      const body = (await request.json()) as Record<string, unknown>;
      this.bellRequests.push(body);
      const { id, feedId } = body;
      const words =
        body.words === undefined
          ? null
          : typeof body.words === "string"
            ? parseBellWords(body.words)
            : "invalid";
      if (
        (feedId === undefined && words === null) ||
        (id !== undefined && (typeof id !== "string" || !UUID.test(id))) ||
        (feedId !== undefined && typeof feedId !== "string") ||
        typeof words === "string"
      ) {
        return error(400, "invalid_request", "invalid bell");
      }
      const feed = feedId === undefined ? undefined : this.feeds.get(feedId);
      if (feedId !== undefined && (feed === undefined || feed.deletedAt !== null)) {
        return error(404, "not_found", "subscription does not exist");
      }
      const subscriptionId = feed?.subscriptionId ?? null;
      const same = this.activeBells().find(
        (row) =>
          row.subscriptionId === subscriptionId && row.matchKey === (words?.matchKey ?? null),
      );
      if (same !== undefined) return json(200, { bell: bellJson(same) });
      if (this.activeBells().length >= this.maxBells) {
        return error(409, "bell_limit_reached", "bell limit reached");
      }
      if (id !== undefined && this.bells.has(id)) {
        return error(409, "bell_id_taken", "this bell id is taken");
      }
      const created = this.addBell({
        ...(feed === undefined ? {} : { feedId: feed.id }),
        ...(words === null ? {} : { words: words.words }),
        ...(id === undefined ? {} : { id }),
      });
      return json(201, { bell: bellJson(created) });
    }
    const match = /^\/bells\/([^/]+)$/.exec(path);
    if (request.method === "DELETE" && match !== null) {
      const row = this.bells.get(decodeURIComponent(match[1] ?? ""));
      if (row === undefined) return error(404, "not_found", "bell does not exist");
      this.removeBell(row.id);
      return new Response(null, { status: 204 });
    }
    return error(404, "not_found", "Not Found");
  }

  /**
   * 訳文を返す（sendo の GET /articles/{id}/translation）。訳した時刻のない記事は 404
   * （no_translation）
   */
  async #getTranslation(id: string): Promise<Response> {
    this.translationContentRequests.push(id);
    const row = this.inbox.get(id);
    if (row === undefined) return error(404, "not_found", "article does not exist");
    const translation = row.translation as {
      title?: unknown;
      summary?: unknown;
      translatedAt?: unknown;
      model?: unknown;
      effort?: unknown;
    } | null;
    if (translation === null || typeof translation !== "object" || !translation.translatedAt) {
      return error(404, "no_translation", "the article is not translated");
    }
    const content = this.translatedContents.get(id) ?? null;
    const response = json(200, {
      title: translation.title ?? null,
      summary: translation.summary ?? null,
      content,
      contentSource: content === null ? null : "page",
      // 訳したモデルと思考量は、差分同期で配る翻訳と同じもの（sendo の translation.md の 18）
      model: typeof translation.model === "string" ? translation.model : "claude-test",
      effort: typeof translation.effort === "string" ? translation.effort : null,
      translatedAt: translation.translatedAt,
    });
    const gate = this.translationResponseGate;
    this.translationResponseGate = null;
    await gate;
    return response;
  }

  /**
   * その場の翻訳と訳し直しを受け付ける（sendo の POST /articles/{id}/translation）。その場の翻訳は
   * queued ／ untranslated、訳し直し（本文の retranslate）は translated で訳し直しの印のないときに、
   * translating にして 202。訳し終えるのは、テストが setTranslation で決める
   */
  async #requestTranslation(id: string, body: Record<string, unknown>): Promise<Response> {
    const retranslation = body.retranslate === true;
    (retranslation ? this.retranslationRequests : this.translationRequests).push(id);
    await this.translationRequestGate;
    if (this.translationRequestError !== null) {
      const { status, code } = this.translationRequestError;
      return error(status, code, "translation request failed");
    }
    const row = this.inbox.get(id);
    if (row === undefined) return error(404, "not_found", "article does not exist");
    const translation = row.translation as { status?: unknown; retranslated?: unknown } | null;
    if (translation === null || typeof translation !== "object") {
      return error(409, "translation_not_supported", "this article is not translated");
    }
    if (retranslation) {
      if (translation.status !== "translated" || translation.retranslated === true) {
        return error(409, "retranslation_not_allowed", "the article cannot be retranslated");
      }
    } else if (translation.status !== "queued" && translation.status !== "untranslated") {
      return error(409, "translation_exists", "the article is already translated");
    }
    // sendo は、訳せなかった理由を untranslated の記事にだけ付けて配る（sendo の translation.md の 17）。
    // 訳したモデルと思考量は、訳し直しの最中も、もとの訳文のもののまま（展開でそのまま残る）
    this.setTranslation(id, {
      ...translation,
      status: "translating",
      ...("failure" in translation && { failure: null }),
    });
    return json(202, { status: "translating" });
  }

  /** まとめて既読（ID で、またはカーソルを境界に。sendo の POST /articles/mark-read） */
  #markRead(body: Record<string, unknown>): Response {
    this.markReadRequests.push(body);
    if (Array.isArray(body.ids)) {
      if (body.ids.length === 0 || body.ids.length > 90) {
        return error(400, "invalid_request", "ids: 1 to 90 items");
      }
      let updated = 0;
      for (const id of body.ids as string[]) {
        const row = this.inbox.get(id);
        if (row === undefined || row.readAt !== null) continue;
        this.setArticleState(id, { read: true });
        updated += 1;
      }
      return json(200, { updated });
    }
    if (typeof body.cursor !== "string") {
      return error(400, "invalid_request", "until or cursor: required");
    }
    const cursor = decodeCursor(body.cursor);
    if (cursor === null) return error(400, "invalid_cursor", "cursor is invalid");
    if (!cursor.done) {
      return error(400, "sync_incomplete", "sync until hasMore is false, then pass that cursor");
    }
    const subscriptionIds = body.subscriptionIds;
    if (
      subscriptionIds !== undefined &&
      (!this.workspacesSupported ||
        !Array.isArray(subscriptionIds) ||
        subscriptionIds.length === 0 ||
        subscriptionIds.length > 90 ||
        ["all", "folderId", "feedId", "until"].some((key) => key in body))
    ) {
      return error(400, "invalid_request", "invalid subscription scope");
    }
    const selected = new Set(Array.isArray(subscriptionIds) ? subscriptionIds : []);
    const inScope = (row: InboxRow): boolean => {
      if (selected.size > 0) {
        const feed = this.feeds.get(row.feedId);
        return feed?.deletedAt === null && selected.has(feed.subscriptionId);
      }
      if (body.all === true) return true;
      if (typeof body.feedId === "string") return row.feedId === body.feedId;
      if (typeof body.folderId === "string") {
        return this.feeds.get(row.feedId)?.folderId === body.folderId;
      }
      return false;
    };
    let updated = 0;
    for (const row of [...this.inbox.values()]) {
      if (row.readAt !== null || row.readSeq > cursor.articles || !inScope(row)) continue;
      this.setArticleState(row.id, { read: true });
      updated += 1;
    }
    return json(200, { updated });
  }

  #folderByName(name: string): FolderRow | undefined {
    return [...this.folders.values()].find((row) => row.deletedAt === null && row.name === name);
  }

  /** アクセストークンの発行・一覧・取り消し（sendo の src/api/tokens.ts と同じ決まり） */
  async #tokens(request: Request, path: string): Promise<Response> {
    if (request.method === "GET" && path === "/tokens") {
      const items = [...this.tokens.values()].sort((a, b) => b.createdAt - a.createdAt);
      return json(200, { items: items.map(tokenJson) });
    }
    if (request.method === "POST" && path === "/tokens") {
      const body = (await request.json()) as {
        name?: unknown;
        purpose?: unknown;
        scopes?: unknown;
      };
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 100) {
        return error(400, "invalid_request", "name must be 1 to 100 characters");
      }
      const purpose = body.purpose === "mcp" ? "mcp" : "reader";
      const asked = Array.isArray(body.scopes) ? (body.scopes as string[]) : null;
      if (purpose === "reader" && asked !== null) {
        return error(400, "invalid_request", "scopes are only for mcp tokens");
      }
      const scopes: FakeToken["scopes"] =
        purpose === "reader"
          ? []
          : asked?.includes("write") === true
            ? ["read", "write"]
            : ["read"];
      const id = this.#id("token");
      const token: FakeToken = {
        id,
        name,
        purpose,
        scopes,
        createdAt: this.now,
        lastUsedAt: null,
        secret: `sendo_${id}_secret`,
      };
      this.tokens.set(id, token);
      return json(201, { token: token.secret, accessToken: tokenJson(token) });
    }
    const id = decodeURIComponent(path.slice("/tokens/".length));
    if (request.method === "DELETE" && this.tokens.delete(id))
      return new Response(null, { status: 204 });
    return error(404, "not_found", "token not found");
  }

  /** OAuth の許可の画面の確かめ（check）と決定（decide）。sendo の src/api/oauth.ts と同じ形 */
  async #authorize(request: Request, path: string): Promise<Response> {
    if (!this.oauthEnabled) return error(404, "oauth_disabled", "OAuth is not configured");
    const body = (await request.json()) as { query?: unknown; approved?: unknown };
    const params = new URLSearchParams(typeof body.query === "string" ? body.query : "");
    const clientId = params.get("client_id") ?? "";
    const client = this.oauthClients.get(clientId);
    if (client === undefined) return error(400, "invalid_client", "unknown client");
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!client.redirectUris.includes(redirectUri)) {
      return error(400, "invalid_redirect_uri", "redirect_uri is not registered");
    }
    const state = params.get("state");
    const back = (values: Record<string, string>) => {
      const url = new URL(redirectUri);
      for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
      if (state !== null) url.searchParams.set("state", state);
      url.searchParams.set("iss", "https://sendo.test");
      return url.href;
    };
    if (params.get("response_type") !== "code") {
      return json(400, {
        error: { code: "unsupported_response_type", message: "response_type must be code" },
        redirectTo: back({ error: "unsupported_response_type" }),
      });
    }
    const scopes: FakeGrant["scopes"] = (params.get("scope") ?? "read").split(" ").includes("write")
      ? ["read", "write"]
      : ["read"];
    if (path === "/oauth/authorize/check") {
      const url = new URL(redirectUri);
      return json(200, {
        client: {
          id: clientId,
          name: client.name,
          kind: client.kind,
          host: client.kind === "metadata_document" ? new URL(clientId).host : null,
        },
        redirectUri,
        redirectHost: url.host,
        loopbackRedirect: ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
        scopes,
      });
    }
    if (body.approved !== true) {
      return json(200, { redirectTo: back({ error: "access_denied" }) });
    }
    const grant = this.addGrant({
      clientId,
      clientName: client.name,
      clientKind: client.kind,
      scopes,
    });
    return json(200, { redirectTo: back({ code: `code-${grant.id}` }) });
  }

  /** OAuth で出した許可の一覧・取り消し */
  #grants(request: Request, path: string): Response {
    if (request.method === "GET" && path === "/oauth/grants") {
      const items = [...this.grants.values()].sort((a, b) => b.createdAt - a.createdAt);
      return json(200, {
        items: items.map((grant) => ({
          ...grant,
          createdAt: iso(grant.createdAt),
          lastUsedAt: grant.lastUsedAt === null ? null : iso(grant.lastUsedAt),
        })),
      });
    }
    const id = decodeURIComponent(path.slice("/oauth/grants/".length));
    if (request.method === "DELETE" && this.grants.delete(id))
      return new Response(null, { status: 204 });
    return error(404, "not_found", "grant not found");
  }

  /**
   * Google でのログインを、すぐ終えたことにする（Google の画面は通さない）。loginUser の
   * セッションを作ってクッキーを置き、returnTo に戻す。loginUser が null なら
   * /?login_error=not_allowed に戻す
   */
  #login(returnTo: string | null, previous: string | null): Response {
    if (this.loginUser === null) {
      return new Response(null, {
        status: 302,
        headers: { location: "/?login_error=not_allowed" },
      });
    }
    if (previous !== null) this.#endSession(previous);
    const value = this.createSession(this.loginUser);
    const target =
      returnTo?.startsWith("/") === true && !returnTo.startsWith("//") ? returnTo : "/";
    return new Response(null, {
      status: 302,
      headers: {
        location: target,
        "set-cookie": `${SESSION_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax`,
      },
    });
  }

  async #pushRequest(request: Request, path: string, session: string): Promise<Response> {
    if (this.push === "unsupported") return error(404, "not_found", "not found");
    if (request.method === "GET" && path === "/push") {
      return json(
        200,
        this.push === "available"
          ? { available: true, publicKey: this.pushPublicKey }
          : { available: false, publicKey: null },
      );
    }
    if (path !== "/push/registration") return error(404, "not_found", "not found");
    if (request.method === "DELETE") {
      this.pushRegistrations.delete(session);
      return new Response(null, { status: 204 });
    }
    if (request.method !== "PUT") return error(405, "method_not_allowed", "method not allowed");
    if (this.push !== "available") {
      return error(501, "feature_unavailable", "Web Push is not configured");
    }
    const body = (await request.json()) as Partial<PushRegistrationRow> | null;
    const { endpoint, keys } = body ?? {};
    if (
      typeof endpoint !== "string" ||
      !endpoint.startsWith("https://") ||
      typeof keys?.p256dh !== "string" ||
      typeof keys.auth !== "string"
    ) {
      return error(400, "invalid_request", "invalid push registration");
    }
    // 1 つのエンドポイントに登録は 1 つ（ほかのセッションの同じエンドポイントは外れる）
    for (const [other, row] of this.pushRegistrations) {
      if (row.endpoint === endpoint) this.pushRegistrations.delete(other);
    }
    this.pushRegistrations.set(session, {
      endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });
    return new Response(null, { status: 204 });
  }

  #settings(method: string, deviceType: string, body: Record<string, unknown>): Response {
    if (!DEVICE_TYPES.has(deviceType)) {
      return error(400, "invalid_request", "deviceType: mobile or desktop");
    }
    if (method === "GET") {
      const items = Object.entries(this.settingsOf(deviceType))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, value]) => ({ name, value }));
      return json(200, { items });
    }
    if (method !== "PATCH") return error(404, "not_found", "not found");
    this.settingsRequests.push({ deviceType, body });
    const put = (body.put ?? []) as { name: string; value: unknown }[];
    const remove = (body.remove ?? []) as string[];
    const names = [...put.map((item) => item.name), ...remove];
    if (
      names.length > 100 ||
      new Set(names).size !== names.length ||
      names.some(
        (name) => typeof name !== "string" || name.length > 128 || !SETTING_NAME.test(name),
      ) ||
      put.some(
        (item) =>
          item.value === undefined ||
          new TextEncoder().encode(JSON.stringify(item.value)).length > 8192,
      )
    ) {
      return error(400, "invalid_request", "invalid settings");
    }
    // 消すほうを先に済ませる。上限を超えるなら、置くほうは 1 つも置かない
    for (const name of remove) this.removeSetting(deviceType, name);
    const current = this.settingsOf(deviceType);
    const added = put.filter((item) => !(item.name in current)).length;
    if (Object.keys(current).length + added > this.maxSettings) {
      return error(409, "settings_full", "too many settings");
    }
    for (const item of put) this.putSetting(deviceType, item.name, item.value);
    return new Response(null, { status: 204 });
  }

  #feedJson(feed: FeedRow) {
    return {
      ...feedJson(feed),
      ...(this.workspacesSupported && {
        workspaceId: feed.workspaceId,
        subscriptionId: feed.subscriptionId,
      }),
      ...(this.autoTaggingSupported && { autoTagging: feed.autoTagging }),
      ...(this.fetchStateSupported && feed.fetchState),
    };
  }

  #workspaceRequest(method: string, path: string, body: Record<string, unknown>): Response {
    const active = [...this.workspaces.values()].filter(
      (workspace) => workspace.deletedAt === null,
    );
    if (method === "GET")
      return json(200, { items: active.map((row) => this.#workspaceJson(row)) });
    const name = String(body.name ?? "").trim();
    const id =
      method === "POST"
        ? String(body.id ?? "")
        : decodeURIComponent(path.slice("/workspaces/".length));
    const current = active.find((workspace) => workspace.id === id);
    if (method === "DELETE") {
      if (id === this.workspaceDefaultId) {
        return error(409, "workspace_is_default", "workspace is the default");
      }
      if (current !== undefined) {
        if (
          [...this.feeds.values()].some(
            (feed) => feed.deletedAt === null && feed.workspaceId === id,
          )
        ) {
          return error(409, "workspace_not_empty", "subscriptions remain");
        }
        current.deletedAt = this.now;
        current.seq = this.#bump("workspaces");
      }
      return new Response(null, { status: 204 });
    }
    if (method === "PATCH" && body.isDefault === true && this.workspaceDefaultId !== null) {
      if (current === undefined) return error(404, "not_found", "workspace does not exist");
      this.setDefaultWorkspace(id);
      return json(200, { workspace: this.#workspaceJson(current) });
    }
    if (name === "" || name.length > 200 || !UUID.test(id))
      return error(400, "invalid_request", "invalid workspace");
    if (method === "POST" && current !== undefined)
      return json(200, { workspace: this.#workspaceJson(current) });
    if (active.some((workspace) => workspace.name === name && workspace.id !== id)) {
      return error(409, "workspace_exists", "duplicate workspace");
    }
    if (method === "POST") {
      if (this.workspaces.has(id)) return error(409, "workspace_id_taken", "id taken");
      return json(201, { workspace: this.#workspaceJson(this.createWorkspace(name, id)) });
    }
    if (current === undefined) return error(404, "not_found", "workspace does not exist");
    current.name = name;
    current.seq = this.#bump("workspaces");
    return json(200, { workspace: this.#workspaceJson(current) });
  }

  #sync(
    rawCursor: string | null,
    includeSaved: boolean,
    includeWorkspaces: boolean,
    userId: string,
    includeBells: boolean,
    includeTags = false,
  ): Response {
    const cursor = rawCursor === null ? null : decodeCursor(rawCursor);
    if (
      (rawCursor !== null && cursor === null) ||
      (cursor !== null &&
        (cursor.folders < this.#purgedUpTo.folders ||
          cursor.feeds < this.#purgedUpTo.feeds ||
          cursor.articles < this.#purgedUpTo.articles ||
          (cursor.settings !== undefined && cursor.settings < this.#purgedUpTo.settings) ||
          (includeSaved &&
            cursor.savedPages !== undefined &&
            cursor.savedPages < this.#purgedUpTo.savedPages) ||
          (includeBells && cursor.bells !== undefined && cursor.bells < this.#purgedUpTo.bells) ||
          (includeTags &&
            ((cursor.tags !== undefined && cursor.tags < this.#purgedUpTo.tags) ||
              (cursor.articleTags !== undefined &&
                cursor.articleTags < this.#purgedUpTo.articleTags)))))
    ) {
      return error(400, "invalid_cursor", "cursor is invalid; start over without it");
    }

    // 設定の位置を持たない古いカーソルには、設定だけを最初から送る（全体の同期し直しはさせない）
    const since: Required<Pick<Cursor, TableName>> & Cursor = {
      settings: 0,
      savedPages: 0,
      workspaces: 0,
      bells: 0,
      tags: 0,
      articleTags: 0,
      ...(cursor ?? { folders: 0, feeds: 0, articles: 0, done: false }),
    };
    const settingsInitial = cursor === null || cursor.settings === undefined;
    if (includeWorkspaces && cursor?.workspaces === undefined) since.feeds = 0;
    const workspacesInitial = cursor?.workspaces === undefined;
    const savedInitial = cursor === null || cursor.savedPages === undefined;
    // ベルの位置のないカーソルには、有効なベルだけを最初から送る
    const bellsInitial = cursor === null || cursor.bells === undefined;
    const initialSince = cursor === null ? this.now - 30 * DAY : cursor.initialSince;
    const initial = initialSince !== undefined;
    // タグの位置のないカーソルでは、タグは最初から、記事のタグは最初の同期と同じ範囲の記事の分だけ
    const tagsInitial = cursor === null || cursor.tags === undefined;
    const articleTagsSince =
      cursor === null || cursor.articleTags === undefined
        ? this.now - 30 * DAY
        : cursor.articleTagsSince;
    const inArticleTagsRange = (articleId: string) => {
      const row = this.inbox.get(articleId);
      return (
        row !== undefined &&
        (row.readAt === null || row.starredAt !== null || row.receivedAt >= (articleTagsSince ?? 0))
      );
    };

    const pending = {
      folders: [...this.folders.values()]
        .filter((row) => row.seq > since.folders && !(initial && row.deletedAt !== null))
        .sort(bySeq),
      feeds: [...this.feeds.values()]
        .filter((row) => row.seq > since.feeds && !(initial && row.deletedAt !== null))
        .sort(bySeq),
      articles: [
        ...[...this.inbox.values()]
          .filter(
            (row) =>
              row.seq > since.articles &&
              (!initial ||
                row.readAt === null ||
                row.starredAt !== null ||
                row.receivedAt >= (initialSince ?? 0)),
          )
          .map((row) => ({ seq: row.seq, row })),
        // 消した記録は差分でだけ送る
        ...(initial
          ? []
          : [...this.removals]
              .filter(([, seq]) => seq > since.articles)
              .map(([id, seq]) => ({ seq, removed: id }))),
      ].sort(bySeq),
      workspaces: includeWorkspaces
        ? [...this.workspaces.values()]
            .filter(
              (row) => row.seq > since.workspaces && !(workspacesInitial && row.deletedAt !== null),
            )
            .sort(bySeq)
        : [],
      savedPages: includeSaved
        ? [...(this.#savedPages.get(userId)?.values() ?? [])]
            .filter((row) => row.seq > since.savedPages && !(savedInitial && row.deleted))
            .sort(bySeq)
        : [],
      settings: this.settingsSupported
        ? [...this.settings.values()]
            .filter((row) => row.seq > since.settings && !(settingsInitial && row.deleted))
            .sort(bySeq)
        : [],
      bells: includeBells
        ? [...this.bells.values()]
            .filter((row) => row.seq > since.bells && !(bellsInitial && row.deleted))
            .sort(bySeq)
        : [],
      tags: includeTags
        ? [...this.tags.values()]
            .filter((row) => row.seq > since.tags && !(tagsInitial && row.deleted))
            .sort(bySeq)
        : [],
      articleTags: includeTags
        ? [...this.articleTags.values()]
            .filter(
              (row) =>
                row.seq > since.articleTags &&
                (articleTagsSince === undefined ||
                  (!row.deleted && inArticleTagsRange(row.articleId))),
            )
            .sort(bySeq)
        : [],
    };

    let room = this.pageSize;
    const next: Cursor = { ...since };
    let hasMore = false;
    const page = {
      folders: [] as FolderRow[],
      feeds: [] as FeedRow[],
      articles: [] as (typeof pending)["articles"],
      settings: [] as SettingRow[],
      savedPages: [] as SavedPageRow[],
      workspaces: [] as FolderRow[],
      bells: [] as BellRow[],
      tags: [] as TagRow[],
      articleTags: [] as ArticleTagRow[],
    };
    for (const table of [
      "folders",
      "feeds",
      "articles",
      "settings",
      "savedPages",
      "workspaces",
      "bells",
      "tags",
      "articleTags",
    ] as const) {
      const rows = pending[table];
      const taken = rows.slice(0, room);
      room -= taken.length;
      (page[table] as unknown[]).push(...taken);
      if (taken.length === rows.length) {
        // 載せなかった行（最初の同期の範囲の外）も含めて、この表は今の最大まで済んだ
        next[table] = this.#maxSeq[table];
      } else {
        hasMore = true;
        const last = taken.at(-1);
        if (last !== undefined) next[table] = last.seq;
      }
    }
    if (hasMore && initialSince !== undefined) next.initialSince = initialSince;
    else delete next.initialSince;
    if (includeTags && hasMore && articleTagsSince !== undefined) {
      next.articleTagsSince = articleTagsSince;
    } else delete next.articleTagsSince;
    next.done = !hasMore;

    if (!this.settingsSupported) delete next.settings;
    if (!includeSaved) delete next.savedPages;
    if (!includeWorkspaces) delete next.workspaces;
    if (!includeBells) delete next.bells;
    if (!includeTags) {
      delete next.tags;
      delete next.articleTags;
    }

    return json(200, {
      cursor: encodeCursor(next),
      hasMore,
      ...(this.settingsSupported
        ? {
            settings: page.settings.map((row) =>
              row.deleted
                ? { deviceType: row.deviceType, name: row.name, deleted: true }
                : { deviceType: row.deviceType, name: row.name, value: row.value, deleted: false },
            ),
          }
        : {}),
      ...(includeSaved
        ? {
            savedPages: page.savedPages.map((row) =>
              row.deleted
                ? { id: row.id, deleted: true }
                : { ...savedPageJson(row), deleted: false },
            ),
          }
        : {}),
      ...(includeTags && {
        tags: page.tags.map((row) =>
          row.deleted ? { id: row.id, deleted: true } : { ...tagJson(row), deleted: false },
        ),
        articleTags: page.articleTags.map((row) =>
          row.deleted ? { id: row.id, deleted: true } : { ...articleTagJson(row), deleted: false },
        ),
      }),
      ...(includeBells && {
        bells: page.bells.map((row) =>
          row.deleted ? { id: row.id, deleted: true } : { ...bellJson(row), deleted: false },
        ),
      }),
      ...(includeWorkspaces && {
        ...(this.defaultWorkspaceOnSubscribe && { defaultWorkspaceOnSubscribe: true }),
        workspaces: page.workspaces.map((row) =>
          row.deletedAt === null
            ? { ...this.#workspaceJson(row), deleted: false }
            : { id: row.id, deleted: true },
        ),
      }),
      folders: page.folders.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: iso(row.createdAt),
        deleted: row.deletedAt !== null,
      })),
      feeds: page.feeds.map((row) => ({
        id: row.id,
        url: row.url,
        title: row.title,
        displayName: row.displayName,
        siteUrl: row.siteUrl,
        folderId: row.folderId,
        ...(includeWorkspaces &&
          row.deletedAt === null && {
            workspaceId: row.workspaceId,
            subscriptionId: row.subscriptionId,
          }),
        ...(this.autoTaggingSupported && { autoTagging: row.autoTagging }),
        ...(this.fetchStateSupported && row.fetchState),
        iconUrl: row.iconUrl,
        createdAt: iso(row.createdAt),
        deleted: row.deletedAt !== null,
      })),
      articles: page.articles.map((item) =>
        "removed" in item
          ? { id: item.removed, deleted: true }
          : {
              id: item.row.id,
              feedId: item.row.feedId,
              url: item.row.url,
              title: item.row.title,
              summary: item.row.summary,
              author: item.row.author,
              thumbnailUrl: item.row.thumbnailUrl,
              ...(this.omitHasContent ? {} : { hasContent: item.row.content !== null }),
              publishedAt: iso(item.row.publishedAt),
              receivedAt: iso(item.row.receivedAt),
              readAt: item.row.readAt === null ? null : iso(item.row.readAt),
              starredAt: item.row.starredAt === null ? null : iso(item.row.starredAt),
              ...(this.omitTranslation ? {} : { translation: item.row.translation }),
              deleted: false,
            },
      ),
    });
  }

  /** タグの候補の一覧、却下、タグを作る、タグを消す。ほかのパスなら null */
  async #tagRequest(request: Request, path: string): Promise<Response | null> {
    const active = () => [...this.tags.values()].filter((row) => !row.deleted);
    if (request.method === "GET" && path === "/tags/candidates") {
      const names = new Set(active().map((row) => row.name.toLowerCase()));
      const items = this.tagCandidates
        .filter((item) => !this.tagRejections.has(item.key) && !names.has(item.key))
        .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
      return json(200, { items, pending: 0 });
    }
    if (request.method === "POST" && path === "/tags/rejections") {
      const body = (await request.json()) as { key?: unknown };
      if (typeof body.key !== "string" || body.key.trim() === "") {
        return error(400, "invalid_key", "key is invalid");
      }
      if (this.tagRejections.has(body.key)) return json(200, { created: false });
      if (this.tagRejections.size >= this.maxTagRejections) {
        return error(409, "tag_rejection_limit_reached", "too many rejections");
      }
      this.tagRejections.add(body.key);
      return json(200, { created: true });
    }
    if (request.method === "POST" && path === "/tags") {
      const body = (await request.json()) as {
        name?: unknown;
        id?: unknown;
        description?: unknown;
      };
      this.tagCreateBodies.push(body);
      // sendo の src/db/tags.ts の parseTagInput と同じ決まり
      const bad =
        /[\p{Cc}]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name === "" || [...name].length > 64 || bad.test(name)) {
        return error(400, "invalid_request", "bad name");
      }
      if (body.description !== undefined && typeof body.description !== "string") {
        return error(400, "invalid_request", "bad description");
      }
      const description = (body.description ?? "").trim();
      if ([...description].length > 140 || bad.test(description)) {
        return error(400, "invalid_request", "bad description");
      }
      const same = active().find((row) => row.name.toLowerCase() === name.toLowerCase());
      if (same !== undefined) return json(200, { tag: tagJson(same) });
      if (active().length >= this.maxTags) {
        return error(409, "tag_limit_reached", "too many tags");
      }
      const row = this.addTag(name, {
        description,
        ...(typeof body.id === "string" ? { id: body.id } : {}),
      });
      return json(201, { tag: tagJson(row) });
    }
    const deleting = /^\/tags\/([^/]+)$/.exec(path);
    if (request.method === "DELETE" && deleting !== null) {
      // 本人のタグがなければ 404。すでに消したタグにも 204（sendo の docs/decisions/tags.md の 6）
      const id = decodeURIComponent(deleting[1] ?? "");
      const row = this.tags.get(id);
      if (row === undefined) return error(404, "not_found", "tag not found");
      if (!row.deleted) this.deleteTag(id);
      return new Response(null, { status: 204 });
    }
    return null;
  }

  /**
   * 記事のタグの手の付け外し（PUT）と取り消し（DELETE）。本人の有効なタグと、受信箱にある記事でなければ
   * 404。取り消しは、手で付け外しした行だけを自動に戻して消した印を付ける（それ以外は何もせず 204）
   */
  async #articleTagRequest(request: Request, articleId: string, tagId: string): Promise<Response> {
    const tag = this.tags.get(tagId);
    if (tag === undefined || tag.deleted || !this.inbox.has(articleId)) {
      return error(404, "not_found", "article or tag not found");
    }
    if (request.method === "PUT") {
      const body = (await request.json()) as { on?: unknown };
      if (typeof body.on !== "boolean") return error(400, "invalid_request", "on is required");
      this.articleTagRequests.push(`PUT ${articleId} ${tagId} ${body.on ? "on" : "off"}`);
      const row = this.setArticleTag(articleId, tagId, { kind: "manual", on: body.on });
      return json(200, { articleTag: articleTagJson(row) });
    }
    if (request.method === "DELETE") {
      this.articleTagRequests.push(`DELETE ${articleId} ${tagId}`);
      const row = [...this.articleTags.values()].find(
        (r) => r.articleId === articleId && r.tagId === tagId,
      );
      if (row !== undefined && row.kind === "manual" && !row.deleted) {
        row.kind = "auto";
        row.deleted = true;
        row.seq = this.#bump("articleTags");
      }
      return new Response(null, { status: 204 });
    }
    return error(405, "method_not_allowed", "method not allowed");
  }

  /**
   * GET /articles。tagId の絞り込みだけに答える（公開日時の新しい順）。記事の項目には、その記事の
   * 記事のタグ（手で外したものも）を付ける。カーソルは読んだ件数
   */
  #listArticles(params: URLSearchParams): Response {
    const tagId = params.get("tagId");
    if (tagId === null) return error(400, "invalid_request", "this fake answers only tagId");
    const tag = this.tags.get(tagId);
    if (tag === undefined || tag.deleted) return error(404, "not_found", "tag not found");
    const limit = Math.min(Number(params.get("limit") ?? "50"), 100);
    const rawCursor = params.get("cursor");
    const offset = rawCursor === null ? 0 : Number(/^o(\d+)$/.exec(rawCursor)?.[1] ?? Number.NaN);
    if (Number.isNaN(offset)) return error(400, "invalid_cursor", "cursor is invalid");
    const live = [...this.articleTags.values()].filter((row) => !row.deleted);
    const tagged = new Set(
      live.filter((row) => row.tagId === tagId && row.on).map((row) => row.articleId),
    );
    const rows = [...this.inbox.values()]
      .filter((row) => tagged.has(row.id))
      .sort((a, b) => b.publishedAt - a.publishedAt || (a.id < b.id ? 1 : -1));
    const taken = rows.slice(offset, offset + limit);
    const more = offset + limit < rows.length;
    return json(200, {
      items: taken.map((row) => ({
        id: row.id,
        feedId: row.feedId,
        url: row.url,
        title: row.title,
        summary: row.summary,
        author: row.author,
        thumbnailUrl: row.thumbnailUrl,
        hasContent: row.content !== null,
        publishedAt: iso(row.publishedAt),
        receivedAt: iso(row.receivedAt),
        readAt: row.readAt === null ? null : iso(row.readAt),
        starredAt: row.starredAt === null ? null : iso(row.starredAt),
        translation: row.translation,
        tags: live.filter((t) => t.articleId === row.id).map(articleTagJson),
      })),
      nextCursor: more ? `o${offset + limit}` : null,
      asOf: iso(this.now),
    });
  }

  #bump(table: TableName): number {
    this.#maxSeq[table] += 1;
    return this.#maxSeq[table];
  }

  #id(prefix: string): string {
    return `${prefix}-${this.#nextId++}`;
  }

  #mustGet<T>(rows: Map<string, T>, id: string): T {
    const row = rows.get(id);
    if (row === undefined) throw new Error(`${id} がない`);
    return row;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function folderJson(row: FolderRow) {
  return { id: row.id, name: row.name, createdAt: iso(row.createdAt) };
}

function feedJson(row: FeedRow) {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    displayName: row.displayName,
    siteUrl: row.siteUrl,
    folderId: row.folderId,
    iconUrl: row.iconUrl,
    lastFetchedAt: row.lastFetchedAt === null ? null : iso(row.lastFetchedAt),
    lastSuccessfulFetchAt:
      row.lastSuccessfulFetchAt === null ? null : iso(row.lastSuccessfulFetchAt),
    nextFetchAt: iso(row.createdAt),
    errorCount: 0,
    lastError: null,
    createdAt: iso(row.createdAt),
  };
}

function sitemapJson(baseline: FakeSitemapBaseline | null) {
  if (baseline === null) return null;
  return {
    baselineAt: baseline.baselineAt === null ? null : iso(baseline.baselineAt),
    urlCount: baseline.urlCount,
    prefixes: baseline.prefixes,
  };
}

function bySeq(a: { seq: number }, b: { seq: number }): number {
  return a.seq - b.seq;
}

function tagJson(row: TagRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    createdAt: iso(row.createdAt),
  };
}

function articleTagJson(row: ArticleTagRow) {
  return { id: row.id, tagId: row.tagId, articleId: row.articleId, kind: row.kind, on: row.on };
}

function bellJson(row: BellRow) {
  return {
    id: row.id,
    subscriptionId: row.subscriptionId,
    feedId: row.feedId,
    words: row.words,
    createdAt: iso(row.createdAt),
  };
}

function savedPageJson(row: SavedPageRow) {
  return { id: row.id, url: row.url, title: row.title, savedAt: iso(row.savedAt) };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** 1×1 の透明な PNG */
const TINY_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

/** 偽の署名。もとの URL から決まる 22 文字（本物は HMAC。ここでは、合う ／ 合わないだけを見分ける） */
function fakeSignature(original: string): string {
  let hash = 0;
  for (let i = 0; i < original.length; i++)
    hash = (Math.imul(hash, 31) + original.charCodeAt(i)) >>> 0;
  return hash.toString(36).padStart(22, "0");
}

/** 画像の中継の失敗。JSON で、キャッシュさせない */
function imageError(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: { code, message: code } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(value: string): Cursor | null {
  try {
    const parsed = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/"))) as Cursor;
    return typeof parsed.folders === "number" &&
      typeof parsed.feeds === "number" &&
      typeof parsed.articles === "number" &&
      typeof parsed.done === "boolean"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** cookie ヘッダーから、name のクッキーの値を読む */
function readCookie(header: string | null, name: string): string | null {
  for (const part of header?.split(";") ?? []) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

/** sendo の CSRF の対策と同じ。Sec-Fetch-Site を見て、なければ Origin を見る */
function isSameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  return request.headers.get("origin") === new URL(request.url).origin;
}

function tokenJson(token: FakeToken) {
  return {
    id: token.id,
    name: token.name,
    purpose: token.purpose,
    scopes: token.scopes,
    createdAt: iso(token.createdAt),
    lastUsedAt: token.lastUsedAt === null ? null : iso(token.lastUsedAt),
  };
}
