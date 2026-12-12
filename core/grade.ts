// 判分：一组具名检查 + 改动白名单。全部通过才得 1 分，否则 0 分；分项结果留给调试和细粒度奖励。
import { collateral, diff, dump, type Allow, type Db } from "./db.ts";
import { asciiDigits, IS_ZH } from "./i18n.ts";

export type Check = { name: string; pass: boolean; detail?: string };
export type GradeResult = { reward: 0 | 1; checks: Check[]; violations: string[] };

export const IGNORE_TABLES = ["events"]; // 请求日志不参与差异比较

export function check(name: string, pass: boolean, detail?: unknown): Check {
  if (detail === undefined) return { name, pass };
  let d = typeof detail === "string" ? detail : JSON.stringify(detail);
  // "实际 ≠ 期望" 形式的说明：两边相等时只显示一边，不再显示误导人的 ≠
  const parts = d.split(" ≠ ");
  if (parts.length === 2 && parts[0] === parts[1]) d = parts[0];
  return { name, pass, detail: d };
}

export function finalize(initial: Db, final: Db, checks: Check[], allow: Allow): GradeResult {
  const changes = diff(dump(initial, IGNORE_TABLES), dump(final, IGNORE_TABLES));
  const violations = collateral(changes, allow);
  const ok = checks.every((c) => c.pass) && violations.length === 0;
  return { reward: ok ? 1 : 0, checks, violations };
}

// 查询类任务的答案规范化：去空格、全角转半角、去掉“元/¥”，数字统一两位小数
export function normalizeAnswer(s: string): string {
  const r = asciiDigits(s.normalize("NFKC")).replace(/\s+/g, "").replace(/[「」『』“”"'《》]/g, "");
  return IS_ZH ? r : r.toLowerCase().replace(/[‘’`«»]/g, ""); // 英文回答大小写不敏感
}
// 从回答里取金额：去掉千分位逗号；优先取带 ¥ 前缀或“元”后缀的数字，否则取最后一个数字；统一成两位小数
export function answerAmount(s: string | undefined, ignore: string[] = []): string | null {
  const all = answerAmounts(s).filter((x) => !ignore.includes(x));
  return all.length ? all[all.length - 1] : null;
}
// 回答里出现的所有金额（规则同上），按出现顺序。ignore 用来剔除回答里复述的指令数字，例如“超过 93 元”的阈值
export function answerAmounts(s: string | undefined): string[] {
  const t = asciiDigits((s ?? "").normalize("NFKC")).replace(/(\d),(?=\d{3})/g, "$1");
  // 也认 $12.30、12.30 ر.س / ريال / SAR（英文、阿拉伯语回答）
  const money = [...t.matchAll(/[¥$]\s*(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?)\s*(?:元|ر\.س|ريال|SAR|USD|dollars?)/g)].map((m) => m[1] ?? m[2]);
  const nums = money.length ? money : t.match(/-?\d+(\.\d+)?/g) ?? [];
  return nums.map((n) => Number(n).toFixed(2));
}
