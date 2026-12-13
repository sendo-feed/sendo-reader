// 購読の管理の画面（開いたときに読み込む）の Feeds だけが使う日付の書き方。lib/format.ts（最初の画面の JS に
// 入る）から分けて置く（docs/decisions/performance.md の 1）

const longDate = new Intl.DateTimeFormat("ja", { dateStyle: "medium" });
const startOfDay = (time: number) => new Date(time).setHours(0, 0, 0, 0);

export function formatDate(ms: number): string {
  return longDate.format(ms);
}

/** 公開日から過ぎた日数、月数、年数。未来の公開日には経過期間を出さない */
export function formatArticleAge(ms: number, now = Date.now()): string | null {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / 86_400_000);
  if (days < 0) return null;
  if (days === 0) return "今日";
  const today = new Date(now);
  const published = new Date(ms);
  const months =
    (today.getFullYear() - published.getFullYear()) * 12 +
    today.getMonth() -
    published.getMonth() -
    (today.getDate() < published.getDate() ? 1 : 0);
  if (months >= 12) return `${Math.floor(months / 12)}年以上前`;
  if (months > 0) return `${months}か月前`;
  return `${days}日前`;
}
