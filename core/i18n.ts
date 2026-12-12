// 多语言 / 多地区层。用环境变量 ANNOLUX_LOCALE 选地区：zh-CN（默认）、en-US、ar-SA。
// 原则：
//   1. 中文原文就是键。t("已加入购物车") 在 zh-CN 下原样返回，所以中文版的页面、指令、数据库逐字节不变。
//   2. 其他地区的译文放在 i18n/<地区>.json；占位符写成 {0} {1}，按参数顺序替换。
//   3. 只翻译显示给人看的文字。价格（以分为单位的整数）、商品编号、判分规则在所有地区完全一致，
//      所以同一任务、同一种子在不同语言下是“同一个世界”，可以直接比较模型掉了多少分。
//   4. t() 的第一个参数必须是字符串字面量，scripts/i18n_check.ts 靠扫描源码找出缺的译文。
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LOCALES = ["zh-CN", "en-US", "ar-SA"] as const;
export type Locale = (typeof LOCALES)[number];

const envLocale = process.env.ANNOLUX_LOCALE ?? "zh-CN";
if (!(LOCALES as readonly string[]).includes(envLocale)) throw new Error(`未知地区 ${envLocale}，可选 ${LOCALES.join(" / ")}`);
export const LOCALE = envLocale as Locale;
export const IS_ZH = LOCALE === "zh-CN";

type Meta = {
  lang: string; dir: "ltr" | "rtl"; font: string;
  currency: string; symbolBefore: boolean; // 货币符号在数字前还是后
  phone: RegExp; phoneHint: string;        // 手机号格式（新增地址、登录用）
};
const META: Record<Locale, Meta> = {
  "zh-CN": { lang: "zh-CN", dir: "ltr", font: `-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif`, currency: "¥", symbolBefore: true, phone: /^1\d{10}$/, phoneHint: "11" },
  "en-US": { lang: "en-US", dir: "ltr", font: `-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif`, currency: "$", symbolBefore: true, phone: /^\d{10}$/, phoneHint: "10" },
  "ar-SA": { lang: "ar-SA", dir: "rtl", font: `"Noto Sans Arabic","Noto Naskh Arabic","KacstOne","Segoe UI",Tahoma,sans-serif`, currency: "ر.س", symbolBefore: false, phone: /^05\d{8}$/, phoneHint: "10" },
};
export const LOC = META[LOCALE];

// 地区后缀：中文版沿用原来的文件名，其他地区加后缀，例如 shop.en-US.template.db
export const localeSuffix = (l: Locale = LOCALE) => (l === "zh-CN" ? "" : `.${l}`);

const here = dirname(fileURLToPath(import.meta.url));
type Dict = Record<string, string | string[]>;
const dicts = new Map<Locale, Dict>();
export function dict(l: Locale = LOCALE): Dict {
  if (l === "zh-CN") return {};
  let d = dicts.get(l);
  if (!d) {
    const f = join(here, "../i18n", `${l}.json`);
    d = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Dict) : {};
    dicts.set(l, d);
  }
  return d;
}

const fill = (s: string, args: unknown[]) => (args.length ? s.replace(/\{(\d+)\}/g, (m, i) => (Number(i) < args.length ? String(args[Number(i)]) : m)) : s);
export const missing = new Set<string>();

// 翻译。缺译文时返回中文原文并记下来（自检会报出来），不抛错，免得一处漏译把整个页面弄挂。
export function t(src: string, ...args: unknown[]): string {
  if (IS_ZH) return fill(src, args);
  const v = dict()[src];
  if (typeof v !== "string") { missing.add(src); return fill(src, args); }
  return fill(v, args);
}

// 按地区替换的一组词（品牌字、店名、判分关键词等）。中文表写在代码里，其他语言在词典里用 "@list:名字" 给出，长度必须相同。
export function tlist(name: string, zh: string[]): string[] {
  if (IS_ZH) return zh;
  const v = dict()[`@list:${name}`];
  if (!Array.isArray(v) || v.length !== zh.length) { missing.add(`@list:${name}`); return zh; }
  return v;
}

// 反查：当地语言的文字 → 中文原文键。任务里需要和中文版保持同样排序/抽样顺序时用（比如按品类名排序）。
let rev: Map<string, string> | null = null;
export function canon(s: string): string {
  if (IS_ZH) return s;
  if (!rev) { rev = new Map(); for (const [k, v] of Object.entries(dict())) if (typeof v === "string" && !rev.has(v)) rev.set(v, k); }
  return rev.get(s) ?? s;
}
// 和 SQLite 默认的 ORDER BY（按字节）一致的比较，用在中文原文键上
export const byCanon = (a: string, b: string) => { const x = canon(a), y = canon(b); return x < y ? -1 : x > y ? 1 : 0; };

// 判分用的关键词表（比如“告诉用户买不了”要出现的词）。中文表写在任务代码里，其他语言在词典里用 "@kw:名字" 给出。
export function kw(name: string, zh: string[]): string[] {
  if (IS_ZH) return zh;
  const v = dict()[`@kw:${name}`];
  if (!Array.isArray(v)) { missing.add(`@kw:${name}`); return zh; }
  return v;
}

// 金额：整数分 → 地区格式。中文版和原来的 yuan() 输出完全相同（¥12.90）。
export function money(cents: number): string {
  const s = (cents / 100).toFixed(2);
  if (LOCALE === "en-US") return cents < 0 ? `-$${s.slice(1)}` : `$${s}`;
  if (LOCALE === "ar-SA") return `${s} ${LOC.currency}`;
  return "¥" + s;
}
// 整数金额（门槛、面额，单位元/美元/里亚尔），用在“满 199 减 30”这类文案里
export const whole = (cents: number) => String(cents / 100);

// 回答里的阿拉伯-印度数字（٠١٢…）、波斯数字和阿拉伯小数点/千分位统一成 ASCII，判分前调用
export function asciiDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, ".").replace(/٬/g, ",");
}
