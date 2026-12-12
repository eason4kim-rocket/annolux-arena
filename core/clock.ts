// 冻结时钟：站点里所有“现在”都从这里取。由环境变量 SIM_NOW 或 reset 时的任务决定。
const DEFAULT_NOW = "2026-03-15T10:00:00+08:00";
let current = Date.parse(process.env.SIM_NOW ?? DEFAULT_NOW);

export function now(): Date {
  return new Date(current);
}
export function nowIso(): string {
  return fmt(current);
}
export function setNow(iso: string): void {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`bad SIM_NOW: ${iso}`);
  current = t;
}
// 每次写库都推进 1 秒，保证同一回合内时间单调且确定
export function tick(seconds = 1): string {
  current += seconds * 1000;
  return fmt(current);
}
export function daysAgo(n: number): string {
  return fmt(current - n * 86400_000);
}
export function daysLater(n: number): string {
  return fmt(current + n * 86400_000);
}
// 固定用东八区格式，不受机器时区影响
function fmt(t: number): string {
  const d = new Date(t + 8 * 3600_000);
  return d.toISOString().replace("Z", "+08:00").replace(/\.\d{3}/, "");
}
