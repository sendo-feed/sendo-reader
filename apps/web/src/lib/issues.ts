import type {
  ActivityWorkspace,
  Bell,
  Feed,
  UserHealthMetric,
  UserHealthTarget,
} from "@sendo-reader/core";
import { feedName } from "@sendo-reader/core";
import { formatDuration, truncate } from "./format";
import { formatWorst } from "./health-events";

/**
 * Dashboard の Issues のタブ（docs/decisions/dashboard-issues.md）の書き方。sendo が決めた利用者の指標ごとの
 * 今の判定を、数えて書くだけにし、判定し直さない（全体の結論とカードの状態のバッジは、System の Health の
 * health-summary.ts を使う）。指標の名前、状態、単位、対象は sendo から来た文字なので、知らない値はそのままの
 * 文字で出す（64 文字で切る）。画面は開いたときに読み込むので、これも最初の画面の JS には入らない
 */

/** Dashboard のタブ（dashboard.md の 1）。URL のクエリの値（Reading は付けない） */
export type DashboardTab = "reading" | "issues";

/** URL のクエリの tab を読む。知らない値とないときは Reading */
export function parseTab(value: string | null): DashboardTab {
  return value === "issues" ? "issues" : "reading";
}

/** URL のクエリに書く値。Reading は付けない（null） */
export function tabParam(tab: DashboardTab): string | null {
  return tab === "issues" ? "issues" : null;
}

/** 区画（4）の見出しを持つ、知っている指標 */
export type IssueSection = "subscriptions" | "bells";

const METRICS: Record<string, { label: string; section: IssueSection }> = {
  "subscription-fetch-failure": { label: "Fetch failures", section: "subscriptions" },
  "subscription-quiet": { label: "Quiet subscriptions", section: "subscriptions" },
  "bell-limited": { label: "Limited bells", section: "bells" },
};

/** 指標の呼び名（2）。知らない名前は、値をそのまま文字で出す（64 文字で切る） */
export function issueMetricLabel(metric: string): string {
  // Object.prototype の名前（constructor など）を引かないよう、自分の項目だけを見る
  return Object.hasOwn(METRICS, metric)
    ? (METRICS[metric] as { label: string }).label
    : truncate(metric, 64);
}

/** 指標の区画。知らない指標は区画に出さない（カードにだけ出す）ので null */
export function issueSection(metric: string): IssueSection | null {
  return Object.hasOwn(METRICS, metric)
    ? (METRICS[metric] as { section: IssueSection }).section
    : null;
}

/** 区画の見出しの要素の id（カードを押したときの移り先。2） */
export function issueHeadingId(metric: string): string | null {
  return issueSection(metric) === null ? null : `dashboard-issue-${metric}`;
}

/**
 * タブの名前に添える数（1）。危険と注意の指標の数の和。unknown と知らない状態は数えない。tone は、危険があれば
 * danger、注意だけなら warning。危険も注意もなければ null（数を出さない）
 */
export function issueCount(
  health: readonly UserHealthMetric[],
): { count: number; tone: "danger" | "warning" } | null {
  let critical = 0;
  let warning = 0;
  for (const item of health) {
    if (item.state === "critical") critical++;
    else if (item.state === "warning") warning++;
  }
  if (critical + warning === 0) return null;
  return { count: critical + warning, tone: critical > 0 ? "danger" : "warning" };
}

/**
 * 今の値（2）。単位 minutes は Health と同じ長さの書き方、notifications は数と単位で 1 なら単数。ほかの単位と
 * null は Health と同じ
 */
export function formatIssueValue(value: number | null, unit: string | null): string {
  if (value !== null && unit === "notifications") {
    return `${value.toLocaleString()} ${value === 1 ? "notification" : "notifications"}`;
  }
  return formatWorst(value, unit);
}

/**
 * 結論の行の下に出す、判定した時刻（2）。null を除いていちばん古いもの。すべて null（か、指標がない）なら null
 */
export function issuesJudgedAt(health: readonly UserHealthMetric[]): number | null {
  let oldest: number | null = null;
  for (const item of health) {
    if (item.judgedAt !== null && (oldest === null || item.judgedAt < oldest)) {
      oldest = item.judgedAt;
    }
  }
  return oldest;
}

/** 見出しの下の、sendo の説明の文（4）。対象の説明の文を、同じ文を 1 つにまとめて、返した対象の順に並べる */
export function issueDescriptions(metric: UserHealthMetric): string[] {
  const texts: string[] = [];
  for (const target of metric.targets) {
    if (target.description !== null && !texts.includes(target.description)) {
      texts.push(target.description);
    }
  }
  return texts;
}

/** 区画の行（4）。ok でも unknown でもない対象を返した順に。unknown の対象は数だけ */
export function issueRows(metric: UserHealthMetric): {
  rows: UserHealthTarget[];
  unknown: number;
} {
  const rows = metric.targets.filter(
    (target) => target.state !== "ok" && target.state !== "unknown",
  );
  const unknown = metric.targets.filter((target) => target.state === "unknown").length;
  return { rows, unknown };
}

/** 名前を並べる対象の数。残りは「+2」のように数で出す（Health と同じ） */
const NAMED_TARGETS = 3;

/**
 * カードの補足（2）。Health と同じ決まりで、unknown 以外の対象の名前を 3 つまで並べ、残りは数、unknown の対象は
 * 数だけ添える。name が null（手元にない対象）なら Not synced。名前は 64 文字で切る。対象がなければ null
 */
export function issueTargets(
  targets: readonly UserHealthTarget[],
  name: (target: UserHealthTarget) => string | null,
): string | null {
  const named = targets.filter((target) => target.state !== "unknown");
  const unknown = targets.length - named.length;
  const parts: string[] = [];
  if (named.length > 0) {
    const names = named
      .slice(0, NAMED_TARGETS)
      .map((target) => truncate(name(target) ?? "Not synced", 64))
      .join(", ");
    const rest = named.length - NAMED_TARGETS;
    parts.push(rest > 0 ? `${names} +${rest}` : names);
  }
  if (unknown > 0) parts.push(`${unknown} unknown`);
  return parts.length === 0 ? null : parts.join(" · ");
}

/**
 * ベルの中身（4。Settings の Bells と同じ書き方）。購読のベルは購読の名前、購読と言葉の組は「名前 · 言葉」、
 * 言葉だけのベルは言葉。購読のベルで、その購読が手元にないときは null
 */
export function bellContent(bell: Bell, feeds: readonly Feed[]): string | null {
  if (bell.feedId === null) return bell.words ?? "";
  const feed = feeds.find((item) => item.id === bell.feedId);
  if (feed === undefined) return null;
  return bell.words === null ? feedName(feed) : `${feedName(feed)} · ${bell.words}`;
}

/** 取得の失敗の理由の文（5 の表）。sendo の lastErrorCode ごと */
const FETCH_ERRORS: Record<string, string> = {
  blocked_url: "取得できない URL です。",
  http_status: "サイトがエラーを返しました。",
  too_large: "フィードが大きすぎます。",
  too_many_redirects: "転送が多すぎます。",
  timeout: "サイトが時間内に応答しませんでした。",
  network: "サイトにつながりませんでした。",
  dns: "サイトの名前が見つかりません。ドメインが切れたおそれがあります。",
  gone: "フィードは削除されました。",
  rate_limited: "サイトに取得の回数を制限されています。",
  invalid_feed: "フィードとして読めませんでした。",
  robots_disallowed: "サイトの robots.txt が取得を許していません。",
  no_articles: "ページに記事が見つかりません。",
  page_layout_changed: "ページの作りが変わったため、取り込みを保留しています。",
  sitemap_too_large: "サイトマップが大きすぎます。",
  sitemap_unreadable: "サイトマップを読めません。",
};

/**
 * 取得の失敗の理由の文（5）。知らないコードは「取得に失敗しました（<コード>）。」とし、コードを文字のまま出す
 * （64 文字で切る）。null なら出さない（null）
 */
export function fetchErrorText(code: string | null): string | null {
  if (code === null) return null;
  // Object.prototype の名前（constructor など）を引かないよう、自分の項目だけを見る
  if (Object.hasOwn(FETCH_ERRORS, code)) return FETCH_ERRORS[code] as string;
  return `取得に失敗しました（${truncate(code, 64)}）。`;
}

/**
 * 長く記事のない購読の行が、記事のない購読か（4）。値（分）が、手元の購読を作った時刻から判定した時刻までの
 * 長さ（分の切り捨て）と 1 分以内で同じで、手元にそのフィードの記事が 1 件もないときだけ
 */
export function isNoArticles(input: {
  value: number | null;
  unit: string | null;
  subscribedAt: number;
  judgedAt: number | null;
  hasArticles: boolean;
}): boolean {
  if (input.value === null || input.unit !== "minutes" || input.judgedAt === null) return false;
  if (input.hasArticles) return false;
  const since = Math.floor((input.judgedAt - input.subscribedAt) / 60_000);
  return Math.abs(input.value - since) <= 1;
}

/** 長さ（分）の書き方。Health の minutes と同じ */
export function formatMinutes(value: number): string {
  return formatDuration(value * 60_000);
}

/**
 * 範囲の表示（dashboard.md の 3。タブの上に 1 つだけ）。出しているタブの最後の答えの workspaces を先にし、なければ
 * もう片方のタブの答えから出す。どちらもなければ、読み込み中なら loading、そうでなければ null（出さない）。
 * workspaces が null は All、空は「選んだワークスペースがありません。」
 */
export type ScopeLine =
  | { kind: "all" }
  | { kind: "names"; names: string[] }
  | { kind: "empty" }
  | { kind: "loading" };

export function scopeLine(input: {
  shown: { workspaces: readonly ActivityWorkspace[] | null } | null;
  other: { workspaces: readonly ActivityWorkspace[] | null } | null;
  loading: boolean;
}): ScopeLine | null {
  const answer = input.shown ?? input.other;
  if (answer === null) return input.loading ? { kind: "loading" } : null;
  if (answer.workspaces === null) return { kind: "all" };
  if (answer.workspaces.length === 0) return { kind: "empty" };
  return { kind: "names", names: answer.workspaces.map((workspace) => workspace.name) };
}

/**
 * 外したベル（6）を除いた指標。ベルの指標（bell-limited）の対象だけを除き、状態と値は答えのままにする（カードの状態と
 * 値、結論の行、タブの数は、外す操作を送り終えたあとの読み直しまで答えのまま）。ほかの指標はそのまま
 */
export function withoutHiddenBells(
  metric: UserHealthMetric,
  hidden: ReadonlySet<string>,
): UserHealthMetric {
  if (issueSection(metric.metric) !== "bells" || hidden.size === 0) return metric;
  return { ...metric, targets: metric.targets.filter((target) => !hidden.has(target.target)) };
}

/**
 * 移転先の候補を、もう購読しているか（6）。候補の URL と同じフィードの URL（そのままの文字で比べる）の購読が手元に
 * あるか、この画面で足せた候補なら Subscribed と出す
 */
export function isCandidateSubscribed(
  url: string,
  feeds: readonly Feed[],
  subscribed: ReadonlySet<string>,
): boolean {
  return subscribed.has(url) || feeds.some((feed) => feed.url === url);
}
