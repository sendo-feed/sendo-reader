// System と Dashboard の画面（どちらも開いたときに読み込む）だけが使うので、lib/format.ts（最初の画面の JS に入る）
// から分けて置く（docs/decisions/performance.md の 1）

/**
 * 長さ（System の画面の Waited。docs/decisions/system.md の 3）。分に切り捨て、1 時間未満は「45m」（1 分未満と
 * 負は「<1m」）、1 日未満は「1h 20m」、それより長ければ「2d 3h」。0 の部分は書かない（「2h」「7d」）
 */
export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`;
}
