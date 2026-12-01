import type { ActivitySlot } from "@sendo-reader/core";
import { formatDuration } from "./format";

/**
 * Dashboard の画面（docs/decisions/dashboard.md）の、期間の求め方、範囲の決め方、数と時間の書き方、When の
 * マスの濃さ。画面は開いたときに読み込むので、これも最初の画面の JS には入らない（Dashboard.svelte からだけ使う）
 */

/** 期間（4）。URL のクエリの値（Today は付けない） */
export type DashboardPeriod = "today" | "7d" | "30d" | "90d";

export const PERIODS: readonly { period: DashboardPeriod; label: string }[] = [
  { period: "today", label: "Today" },
  { period: "7d", label: "7d" },
  { period: "30d", label: "30d" },
  { period: "90d", label: "90d" },
];

/** 期間の日数（今日を含む） */
const PERIOD_DAYS: Record<DashboardPeriod, number> = { today: 1, "7d": 7, "30d": 30, "90d": 90 };

/** URL のクエリの period を読む。ないか知らない値なら Today */
export function parsePeriod(value: string | null): DashboardPeriod {
  return (
    PERIODS.find((item) => item.period !== "today" && item.period === value)?.period ?? "today"
  );
}

/** URL のクエリの period が、そのまま使える値か（ないか、7d・30d・90d）。そうでなければ Today の形に置き換える */
export function isKnownPeriodParam(value: string | null): boolean {
  return value === null || PERIODS.some((item) => item.period !== "today" && item.period === value);
}

/** URL のクエリに書く値。Today は付けない（null） */
export function periodParam(period: DashboardPeriod): string | null {
  return period === "today" ? null : period;
}

/** 端末のタイムゾーン（IANA の名前） */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** sendo に渡す期間の端（[since, until)）。どちらも、その時点の UTC からのずれを付けた ISO 8601 */
export interface PeriodRange {
  since: string;
  until: string;
}

/**
 * 期間の端を、端末のタイムゾーンの暦の日で求める（4）。Today は今日の始まりから明日の始まりまで、7d・30d・90d は
 * 今日を含む 7・30・90 日。日の始まりは、その日付の 0 時（0 時がない日は、その日の最初の時刻）で、24 時間を
 * 引いては求めない。2 つの端には、それぞれの時点の UTC からのずれを付ける（夏時間の切り替わりをまたぐと違う）
 */
export function periodRange(period: DashboardPeriod, now: number, timeZone: string): PeriodRange {
  const today = zonedParts(now, timeZone);
  const first = addDays(today, -(PERIOD_DAYS[period] - 1));
  const tomorrow = addDays(today, 1);
  return {
    since: formatZoned(startOfDay(first, timeZone), timeZone),
    until: formatZoned(startOfDay(tomorrow, timeZone), timeZone),
  };
}

interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

interface ZonedParts extends CalendarDate {
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** その時刻の、タイムゾーンでの日付と時刻 */
function zonedParts(ms: number, timeZone: string): ZonedParts {
  const values: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(ms)) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return {
    year: values.year ?? 0,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour: values.hour ?? 0,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  };
}

function addDays(date: CalendarDate, days: number): CalendarDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function dateKey(date: CalendarDate): number {
  return date.year * 10_000 + date.month * 100 + date.day;
}

/**
 * その日付の始まり（タイムゾーンでその日付になる最初の時刻）。タイムゾーンのずれは ±14 時間に収まるので、
 * UTC のその日付の 0 時の前後 36 時間の中を、秒の単位で二分して探す。0 時がない日（夏時間の始まりが 0 時）は、
 * その日の最初の時刻になり、0 時が 2 回ある日は、最初の 0 時になる
 */
function startOfDay(date: CalendarDate, timeZone: string): number {
  const target = dateKey(date);
  const middle = Date.UTC(date.year, date.month - 1, date.day) / 1000;
  let before = middle - 36 * 3600;
  let after = middle + 36 * 3600;
  while (after - before > 1) {
    const probe = Math.floor((before + after) / 2);
    if (dateKey(zonedParts(probe * 1000, timeZone)) >= target) after = probe;
    else before = probe;
  }
  return after * 1000;
}

/** 時刻を、タイムゾーンでの日付と時刻に、その時点の UTC からのずれを付けた ISO 8601 にする */
function formatZoned(ms: number, timeZone: string): string {
  const parts = zonedParts(ms, timeZone);
  const local = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const offsetMinutes = Math.round((local - Math.floor(ms / 1000) * 1000) / 60_000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return (
    `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}` +
    `T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** 範囲（3）。読まない範囲（none・missing・tooMany）は、文だけを出す */
export type DashboardScope =
  | { kind: "all" }
  | { kind: "ids"; ids: readonly string[] }
  /** 0 件選択 */
  | { kind: "none" }
  /** 選んだワークスペースがすべて手元の一覧から消えた */
  | { kind: "missing" }
  /** 送る ID が多すぎる */
  | { kind: "tooMany" };

/** 1 回で渡せるワークスペースの数（sendo の activity.md の 8） */
export const MAX_SCOPE_WORKSPACES = 100;

/**
 * タブの選択を、手元のワークスペースの一覧で絞って、範囲にする（3）。範囲がまだ決まっていない（引き継いだ選択を
 * 照らす前）なら null、同期で手元の一覧を読み直している間の一時の状態なら keep（前の範囲のまま）
 */
export function resolveScope(input: {
  /** タブの選択（undefined は All） */
  selected: readonly string[] | undefined;
  /** 引き継いだ選択を、まだ照らしていない */
  inherited: boolean;
  /** 手元のワークスペースの一覧を読み終えている */
  ready: boolean;
  workspaces: readonly { id: string }[];
}): DashboardScope | "keep" | null {
  if (input.selected === undefined) return { kind: "all" };
  if (input.inherited) return null;
  if (!input.ready) return "keep";
  if (input.selected.length === 0) return { kind: "none" };
  const known = new Set(input.workspaces.map((workspace) => workspace.id));
  const ids = [...new Set(input.selected.filter((id) => known.has(id)))].sort();
  if (ids.length === 0) return { kind: "missing" };
  if (ids.length > MAX_SCOPE_WORKSPACES) return { kind: "tooMany" };
  return { kind: "ids", ids };
}

/** 読まない範囲のときに、Reading の区画に出す文（3）。読む範囲（と、まだ決まらない範囲）では null */
export function scopeMessage(scope: DashboardScope | null): string | null {
  switch (scope?.kind) {
    case "none":
      return "ワークスペースを選んでいません。";
    case "missing":
      return "選んだワークスペースがありません。";
    case "tooMany":
      return `選んだワークスペースが多すぎるため、集計できません（${MAX_SCOPE_WORKSPACES} 個まで）。`;
    default:
      return null;
  }
}

/** 範囲を比べる鍵（中身が同じなら同じ） */
export function scopeKey(scope: DashboardScope | null): string {
  return JSON.stringify(scope);
}

/**
 * 読んでいた時間（7）。分に切り捨て、System と同じ書き方（45m、1h 20m、2d 3h）。1 分未満は <1m。0 は 0m
 * （リンクを開いただけの記事など。短く読んだものと分ける）
 */
export function formatReadingTime(seconds: number): string {
  return seconds === 0 ? "0m" : formatDuration(seconds * 1000);
}

/** どこまで読んだか（7）。値がない（リンクだけの記事）ときは — */
export function formatDepth(depth: number | null): string {
  return depth === null ? "—" : `${depth}%`;
}

/** 数（7）。3 桁ごとに区切る */
export function formatCount(value: number): string {
  return value.toLocaleString();
}

/** 曜日（月曜 1〜日曜 7）の短い呼び名 */
export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/**
 * When のマスの濃さ（6）。記録のない枠は 0 段、ある枠は、いちばん長い枠との比で 1〜4 段（いちばん長い枠が 0
 * なら、記録のある枠はどれも 1 段）
 */
export function slotLevel(slot: ActivitySlot | undefined, maxSeconds: number): number {
  if (slot === undefined) return 0;
  if (maxSeconds === 0) return 1;
  return Math.min(4, Math.max(1, Math.ceil((slot.activeSeconds / maxSeconds) * 4)));
}

export interface WhenCell {
  weekday: number;
  hour: number;
  slot: ActivitySlot | undefined;
  level: number;
  /** 乗せたとき、押したとき、フォーカスしたとき（と読み上げ）に出す文 */
  label: string;
}

/** 7 × 24 のマス目（月曜から、0 時から）。sendo の枠（閲覧のある枠だけ）を置く */
export function whenGrid(slots: readonly ActivitySlot[]): WhenCell[][] {
  const byKey = new Map(slots.map((slot) => [`${slot.weekday}:${slot.hour}`, slot]));
  const max = slots.reduce((value, slot) => Math.max(value, slot.activeSeconds), 0);
  return WEEKDAYS.map((name, index) => {
    const weekday = index + 1;
    return Array.from({ length: 24 }, (_, hour) => {
      const slot = byKey.get(`${weekday}:${hour}`);
      return {
        weekday,
        hour,
        slot,
        level: slotLevel(slot, max),
        label: cellLabel(name, hour, slot),
      };
    });
  });
}

function cellLabel(weekday: string, hour: number, slot: ActivitySlot | undefined): string {
  const when = `${weekday} ${hour}:00–${hour}:59`;
  if (slot === undefined) return `${when}：記録なし`;
  return `${when}：${formatReadingTime(slot.activeSeconds)}、閲覧 ${formatCount(slot.views)} 回`;
}

/** Feeds の横棒の長さ（%）。1 位との比。1 位が 0 なら、どの棒も 0 */
export function barPercent(activeSeconds: number, topSeconds: number): number {
  return topSeconds === 0 ? 0 : Math.round((activeSeconds / topSeconds) * 1000) / 10;
}
