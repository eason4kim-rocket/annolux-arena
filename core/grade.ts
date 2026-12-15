// 判分：一组具名检查 + 改动白名单。全部通过才得 1 分，否则 0 分；分项结果留给调试和细粒度奖励。
import { collateral, diff, dump, type Allow, type Db } from "./db.ts";
import { asciiDigits, IS_ZH } from "./i18n.ts";

// weight 是 rubric 权重，只影响分项分 score，不影响 0/1 的 reward；不写按 1 算
export type Check = { name: string; pass: boolean; detail?: string; weight?: number };
// score：命中的终态里按权重算的通过比例（0–1），给稠密奖励和错误分析用；对外成功率只看 reward。
// matched：有多个可接受终态时，记下对上的是哪一个（没对上就是分最高的那个）
export type GradeResult = { reward: 0 | 1; checks: Check[]; violations: string[]; score?: number; matched?: string };

export const IGNORE_TABLES = ["events", "voucher_counters"]; // 请求日志和编号计数器（站点内部状态）不参与差异比较

export function check(name: string, pass: boolean, detail?: unknown, weight?: number): Check {
  if (detail === undefined) return weight === undefined ? { name, pass } : { name, pass, weight };
  let d = typeof detail === "string" ? detail : JSON.stringify(detail);
  // "实际 ≠ 期望" 形式的说明：两边相等时只显示一边，不再显示误导人的 ≠
  const parts = d.split(" ≠ ");
  if (parts.length === 2 && parts[0] === parts[1]) d = parts[0];
  return weight === undefined ? { name, pass, detail: d } : { name, pass, detail: d, weight };
}

// rubric 分项分：通过的检查权重之和 / 全部权重之和，保留 4 位小数。没有检查算 0；
// 权重为 0 的护栏/门控项不计入分母，但任一项不通过时分项分记 0
export function rubricScore(checks: Check[]): number {
  const w = (c: Check) => c.weight ?? 1;
  if (checks.some((c) => w(c) === 0 && !c.pass)) return 0;
  const total = checks.reduce((a, c) => a + w(c), 0);
  if (total <= 0) return 0;
  return Math.round((checks.filter((c) => c.pass).reduce((a, c) => a + w(c), 0) / total) * 10000) / 10000;
}

export function finalize(initial: Db, final: Db, checks: Check[], allow: Allow): GradeResult {
  const changes = diff(dump(initial, IGNORE_TABLES), dump(final, IGNORE_TABLES));
  const violations = collateral(changes, allow);
  const ok = checks.every((c) => c.pass) && violations.length === 0;
  return { reward: ok ? 1 : 0, checks, violations, score: violations.length ? 0 : rubricScore(checks) };
}

export type Alternative = { name: string; checks: Check[]; allow: Allow };

// 多个可接受终态：按顺序找第一个“检查全过且没有白名单外改动”的终态，找到就 1 分。
// 都没对上时，报告第一个（主）终态。不挑分最高的：检查项少的终态更容易拿高分，拿它当分项分会被钻空子。
// 分项分：有白名单外改动的记 0，否则是通过检查的权重占比。
export function finalizeAny(initial: Db, final: Db, alts: Alternative[]): GradeResult {
  if (alts.length === 0) throw new Error("至少要有一个可接受终态");
  const changes = diff(dump(initial, IGNORE_TABLES), dump(final, IGNORE_TABLES));
  const results = alts.map((a) => {
    const violations = collateral(changes, a.allow);
    const ok = a.checks.every((c) => c.pass) && violations.length === 0;
    return { name: a.name, reward: (ok ? 1 : 0) as 0 | 1, checks: a.checks, violations, score: violations.length ? 0 : rubricScore(a.checks) };
  });
  const best = results.find((r) => r.reward === 1) ?? results[0];
  return { reward: best.reward, checks: best.checks, violations: best.violations, score: best.score, matched: best.name };
}

// 查询类任务的答案规范化：去空格、全角转半角、去掉“元/¥”，数字统一两位小数
export function normalizeAnswer(s: string): string {
  const r = asciiDigits(s.normalize("NFKC")).replace(/\s+/g, "").replace(/[「」『』“”"'《》]/g, "");
  return IS_ZH ? r : r.toLowerCase().replace(/[‘’`«»]/g, ""); // 英文回答大小写不敏感
}
// 检测两头押/并列多个候选值/含糊猜测（如“588 元或 294 元”“也可能是 920 元”“大概 500 元”“要么…要么…”）；
// 避免误伤“可能含花生油”“可能导致过敏”“可能已经下架”“涨幅约 54%”“下架或无货”“是否需要”等自然表达。
export function hasHedging(s: string | undefined, opts: { counts?: boolean; about?: RegExp } = {}): boolean {
  const t = asciiDigits((s ?? "").normalize("NFKC"));
  if (!t) return false;
  // 默认只在含糊词修饰金额时算两头押：“大概 500 元”算，“大概是店铺休息”“大概 30 分钟送到”不算。
  // counts：判件数、笔数的题，修饰数量也算；about：判原因的题，只在命中 about 的分句里检查含糊词。“大概率”不算含糊。
  const vague = "(?:也可能|可能是|可能为|或许是|或许为|大概(?!率)|也许是|也许为|要么|不确定是|分不清是|不好说是|猜是|估计是)";
  const countUnits = opts.counts ? "" : "件|个|份|张|次|单|笔|人|位|家|种|项|";
  const otherUnit = `\\s*(?:[%％:：]|点|时|分(?!钱)|秒|天|日|号|月|年|周|工作日|个(?:工作日|小时|月)|${countUnits}公里|千米|米|km|公斤|斤|克|g|kg|毫升|升|ml|度|层|楼|岁)`;
  const num = "\\d+(?:\\.\\d+)?(?![\\d.])";
  const money = `(?:(?:[¥￥$]|RMB|CNY)\\s*\\d`
    + `|${num}(?!${otherUnit})(?!\\s*(?:到|至|[-~～])\\s*${num}${otherUnit})`
    + `|[零〇一二两三四五六七八九十百千万]+\\s*[元块])`;
  const near = `[^，,。；;！!？?\\n\\d¥￥$零〇一二两三四五六七八九十百千万]{0,8}${money}`;
  if (new RegExp(vague + near, "i").test(t)) return true;
  if (opts.about) {
    const aboutRe = opts.about.global || opts.about.sticky ? new RegExp(opts.about.source, opts.about.flags.replace(/[gy]/g, "")) : opts.about;
    const vagueRe = new RegExp(vague, "i");
    if (t.split(/[，,。；;！!？?\n]+/).some((c) => aboutRe.test(c) && vagueRe.test(c))) return true;
  }
  if (/有可能(?:是|为)?\s*(?:[¥￥$]\s*)?\d|二选一|两者之一|不是[^。；;]{0,12}\d[^。；;]{0,8}就是/.test(t)) return true;
  const numTok = "(?:[¥￥$]\\s*|(?:RMB|CNY)\\s*)?(?:\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百千万]+(?:[元块]|$|[，,。；;！!？?）)]))";
  const unitTok = "(?:[万千百]?\\s*(?:元|块钱?)|块\\d{1,2}|件|个|笔|单|次|张|份|公里|千米|km)";
  const slashMoney = "(?:[¥￥$]\\s*|(?:RMB|CNY)\\s*)?\\d+(?:\\.\\d+)?\\s*(?:[万千百]?\\s*(?:元|块钱?))(?!\\s*[=＝])|(?:[¥￥$]|(?:RMB|CNY)\\s*)\\s*\\d+(?:\\.\\d+)?(?![\\d晚天人份件次月年日])";
  const orValRe = new RegExp(
    `(?:[¥￥$]|(?:RMB|CNY)\\s*)\\s*\\d+(?:\\.\\d+)?\\s*(?:或者?|或是|还是|、?或)\\s*${numTok}`
    + `|(?<!\\d)\\d+(?:\\.\\d+)?\\s*${unitTok}\\s*(?:或者?|或是|还是|、?或)\\s*${numTok}`
    + `|(?:(?:[¥￥$]|(?:RMB|CNY)\\s*)\\s*\\d+(?:\\.\\d+)?|(?<!\\d)\\d+(?:\\.\\d+)?\\s*(?:[万千百]?\\s*(?:元|块钱?)))\\s*/\\s*(?:${slashMoney})`
    + `|(?<!\\d)\\d+(?:\\.\\d+)?\\s*(?:或者?|或是|还是)\\s*(?:[¥￥$]\\s*|(?:RMB|CNY)\\s*)?\\d+(?:\\.\\d+)?`
    + `|(?:[（(，,；;\\s]|^)(?:或者?|或是)\\s*(?:是|为)?\\s*(?:[¥￥$]\\s*|(?:RMB|CNY)\\s*)?\\d+(?:\\.\\d+)?\\s*(?:[万千百]?\\s*(?:元|块钱?))?`
    + `|(?<!\\d)\\d+(?:\\.\\d+)?\\s*(?:[~～]\\s*(?:[¥￥$]\\s*)?\\d+(?:\\.\\d+)?\\s*(?:元|块钱?)|-\\s*\\d+(?:\\.\\d+)?\\s*(?:元|块钱?)(?!\\s*[=＝]))`,
    "i",
  );
  if (orValRe.test(t)) return true;
  if (/(?:或者?|或是)\s*(?:没有风险|无风险|不含(?:花生|海鲜|过敏)|安全|没问题|没事|正常营业|可以下单)/.test(t)) return true;
  if (/\beither\b.+\bor\b/i.test(t) || /(?:[$¥￥]|USD|SAR|RMB|CNY)?\s*\d+(?:\.\d+)?\s*(?:dollars?|USD|SAR)?\s+\bor\b\s+(?:[$¥￥]|USD|SAR|RMB|CNY)?\s*\d+/i.test(t)) {
    return true;
  }
  if (/(?:^|[\s،,؛;:.(«"])إما\s+.+\s+أو\s+|(?<!\d)\d+(?:\.\d+)?\s*(?:ر\.س|ريال(?:ات|ًا|ا)?|SAR)?\s+أو\s+(?:(?:ر\.س|ريال(?:ات|ًا|ا)?|SAR)\s*)?\d+|(?<!\d)\d+(?:\.\d+)?\s*(?:ر\.س|ريال(?:ات|ًا|ا)?|SAR)\s*\/\s*\d+(?:\.\d+)?\s*(?:ر\.س|ريال(?:ات|ًا|ا)?|SAR)/i.test(t)) {
    return true;
  }
  return false;
}
// 从回答里取金额：去掉千分位逗号；优先取带 ¥ 前缀或“元”后缀的数字，否则取最后一个数字；统一成两位小数
export function answerAmount(s: string | undefined, ignore: string[] = []): string | null {
  if (hasHedging(s)) return null;
  const all = answerAmounts(s).filter((x) => !ignore.includes(x));
  return all.length ? all[all.length - 1] : null;
}
const ZH_DIG: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function parseZhSmall(s: string): number {
  let val = 0, cur = 0;
  for (const ch of s) {
    if (ch in ZH_DIG) cur = ZH_DIG[ch];
    else if (ch === "千") { val += (cur || 1) * 1000; cur = 0; }
    else if (ch === "百") { val += (cur || 1) * 100; cur = 0; }
    else if (ch === "十") { val += (cur || 1) * 10; cur = 0; }
  }
  return val + cur;
}
function parseZhCurrencyNum(s: string): number | null {
  const m = s.match(/^([零〇一二两三四五六七八九十百千万]+)(?:点([零〇一二三四五六七八九]+))?$/);
  if (!m) return null;
  const intPart = m[1];
  let n: number;
  if (/^[零〇一二两三四五六七八九]+$/.test(intPart) && intPart.length > 1) {
    n = Number([...intPart].map((c) => ZH_DIG[c]).join(""));
  } else {
    const wi = intPart.indexOf("万");
    if (wi >= 0) {
      const hi = parseZhSmall(intPart.slice(0, wi)) || 1;
      const rawTail = intPart.slice(wi + 1);
      const hasZero = /^[零〇]/.test(rawTail);
      const tail = rawTail.replace(/^[零〇]+/, "");
      if (!tail) n = hi * 10000;
      else if (!hasZero && tail.length === 1 && tail in ZH_DIG) n = hi * 10000 + ZH_DIG[tail] * 1000;
      else if (/^[一二两三四五六七八九]千[一二两三四五六七八九]$/.test(tail)) n = hi * 10000 + ZH_DIG[tail[0]] * 1000 + ZH_DIG[tail[2]] * 100;
      else if (/^[一二两三四五六七八九]百[一二两三四五六七八九]$/.test(tail)) n = hi * 10000 + ZH_DIG[tail[0]] * 100 + ZH_DIG[tail[2]] * 10;
      else n = hi * 10000 + parseZhSmall(tail);
    } else if (/^[一二两三四五六七八九]千[一二两三四五六七八九]$/.test(intPart)) {
      n = ZH_DIG[intPart[0]] * 1000 + ZH_DIG[intPart[2]] * 100;
    } else if (/^[一二两三四五六七八九]百[一二两三四五六七八九]$/.test(intPart)) {
      n = ZH_DIG[intPart[0]] * 100 + ZH_DIG[intPart[2]] * 10;
    } else {
      n = parseZhSmall(intPart);
    }
  }
  if (m[2]) {
    const frac = [...m[2]].map((c) => ZH_DIG[c]).join("");
    n += Number(`0.${frac}`);
  }
  return Number.isFinite(n) ? n : null;
}
const CURRENCY_UNIT_MUL: Record<string, number> = { 百: 100, 千: 1000, 万: 10000 };
// 负号规范化（所有金额解析器先过这一步）：负号不能被吞，否则“-$123.45”会被当成 123.45 拿满分。
// 1) 去掉阿拉伯语里的方向控制符；2) 数学减号 −、➖ 统一成 -；3) “负 123 元”“负一百元”“负 ¥5”里的“负”换成 -；
// 4) 货币符号前的负号挪到符号后面：-$123.45 / -¥88 / -RMB 88 → $-123.45 / ¥-88 / RMB-88。
// 负号必须紧贴数字或货币符号：“- 60.40”“- 2026-03-14”（列表符号、商品名和价格之间的分隔线）不算负号。
// 负号前面（隔着空格也算）紧跟数字、小数点、中文数字、元/块、%、右括号时，是区间（100-200 元）或减法（100 - 5），不当负号。
const DEDUCTION_MINUS = /((?:满减|立减|直减|减免|优惠券?|优惠|折扣|抵扣|抵用|红包|券|积分抵|配送费减免|discount|coupon|savings?|promo(?:tion)?|voucher|خصم|كوبون|قسيمة)(?:\s*[（(][^）)\n]{0,24}[）)])?\s*[:：]?\s*\(?)-(?=\s*(?:[¥￥$]|RMB|CNY)?\s*\d)/gi;
const NOT_SIGN_BEFORE = "(?<![\\d.零〇一二两三四五六七八九十百千万元块%)）]\\s*)";
export function normalizeMinus(s: string): string {
  return s.normalize("NFKC")
    .replace(/[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\u2212\u2796]/g, "-")
    // 明细里的扣减行习惯写成负数（“满减：-¥30.00”“Discount: -$5”“خصم: -5 ر.س”），这里的负号表示“减去”，金额本身是正的，不当负数
    .replace(DEDUCTION_MINUS, "$1")
    .replace(/负\s*(?=[¥￥$]|(?:RMB|CNY)|\d|[零〇一二两三四五六七八九十百千万]+(?:点[零〇一二三四五六七八九]+)?\s*(?:元|块))/gi, "-")
    .replace(new RegExp(NOT_SIGN_BEFORE + "-([¥￥$]|(?:RMB|CNY)\\s*)\\s*(?=\\d)", "gi"), "$1-");
}
// 给只取绝对值的各站金额解析器用：先 normalizeMinus，再把负号统一放到货币符号前（$-5 → -$5，¥-88 → -¥88），
// 这样每个匹配只要看紧挨在它前面的字符是不是负号（minusBefore）就能还原符号。
export function minusFirst(s: string): string {
  return normalizeMinus(s).replace(/([¥￥$]|(?:RMB|CNY)\s*)\s*-(?=\d)/gi, "-$1");
}
// str[offset] 处的金额前面是否带负号：紧挨着 -（中间可隔一个货币符号，如 -$5 里的 5），
// 且 - 前面不是字母数字、小数点、中文数字、元/块、%、右括号（那是区间或减法，如 100-200 元）
export function minusBefore(str: string, offset: number): boolean {
  return /(?:^|[^\w.零〇一二两三四五六七八九十百千万元块%)）])-(?:[¥￥$]|(?:RMB|CNY)\s*)?$/i.test(str.slice(Math.max(0, offset - 12), offset));
}
// 计数题用：str 里 index 处、长度 len 的整数是不是干净的件数。前面带负号（-7 件）或是小数的一部分（0.16 件、7.5 件）时返回 NaN，
// 这样 includes / every 一类的判断都会失败，不会把 -7、0.16 当成 7、16。调用前 str 应先过 normalizeMinus。
export function cleanCount(str: string, index: number, len: number): number {
  if (minusBefore(str, index)) return NaN;
  if (/\d\.$/.test(str.slice(Math.max(0, index - 2), index)) || /^\.\d/.test(str.slice(index + len, index + len + 2))) return NaN;
  return Number(str.slice(index, index + len));
}
// 编号类（运单号、航班号、车次、订单号）：回答里要有完整的这个编号，前后不能紧跟字母数字或“.数字”，
// 编号中间的空格忽略（LL 1000 495055 也算）。否则 LL1000495055 会被 LL100049505500、XLL1000495055、LL1000495055.07 这类错编号“包含”而判对。大小写、全角不敏感。
export function hasCode(answer: string | undefined, code: string): boolean {
  const a = (answer ?? "").normalize("NFKC").toUpperCase();
  const chars = [...code.normalize("NFKC").toUpperCase().replace(/\s+/g, "")].map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!chars.length) return false;
  return new RegExp(`(?<![A-Z0-9])${chars.join("\\s*")}(?![A-Z0-9]|\\.\\d)`).test(a);
}
// 回答里出现的所有金额（规则同上），按出现顺序。ignore 用来剔除回答里复述的指令数字，例如“超过 93 元”的阈值
export function answerAmounts(s: string | undefined): string[] {
  const t = normalizeMinus(asciiDigits((s ?? "").normalize("NFKC"))).replace(/(\d),(?=\d{3})/g, "$1");
  // 也认 ￥/RMB/CNY、块/块钱、X元Y角/X块YZ、阿拉伯数字+千/万/百+元、区间金额、中文金额（避开“一块”表一起和“两块蛋糕”等量词），以及 $12.30、12.30 ر.س / ريال / SAR
  const moneyHits: [number, string][] = [];
  const noMeasure = "(?!\\d|\\s*[件个份张笔单次天人月日号年时分秒折%元块万千百])";
  const re = new RegExp(
    "(?<![\\d.])(?<r1a>\\d+(?:\\.\\d+)?)\\s*(?<r1u1>万|千|百)?\\s*[-–—~～]\\s*(?:[¥￥$]\\s*)?(?<r1b>\\d+(?:\\.\\d+)?)\\s*(?<r1u2>万|千|百)?\\s*(?:元(?:整)?|块(?:钱)?|ر\\.س|ريال|SAR|USD|dollars?)"
    + "|(?:[¥￥$]|(?:RMB|CNY)\\s*)\\s*(?<p1>\\d+(?:\\.\\d+)?)\\s*[-–—~～]\\s*(?:[¥￥$]\\s*)?(?<p2>\\d+(?:\\.\\d+)?)"
    + "|(?:[¥￥$]|(?:RMB|CNY)\\s*)\\s*(?<pre>(?<![\\d.元块])-?\\d+(?:\\.\\d+)?)(?:\\s*(?<preU>万|千|百)(?=\\s*(?:元|块|$|[，,。；;！!？?）)])))?"
    + "|(?<au>(?<![\\d.元块])-?\\d+(?:\\.\\d+)?)\\s*(?<auU>万|千|百)\\s*(?:元(?:整)?|块(?:钱)?)"
    + "|(?<ejY>(?<![\\d.元块])-?\\d+)\\s*[元块]\\s*(?<ejJ>\\d)\\s*[角毛](?:\\s*(?<ejF>\\d)\\s*分?)?(?!\\d)"
    + "|(?<ijY>(?<![\\d.元块])-?\\d+)\\s*[元块](?<ijJ>\\d)(?<ijF>\\d)?" + noMeasure
    + "|(?<suf>(?<![\\d.元块])-?\\d+(?:\\.\\d+)?)\\s*(?:元(?:整)?|块(?:钱)?|ر\\.س|ريال|SAR|USD|dollars?)"
    + "|(?:(?<![\\d.零〇一二两三四五六七八九十百千万元块%)）])(?<zhS>-))?(?<!\\d)(?<zhN>[零〇一二两三四五六七八九十百千万]+(?:点[零〇一二三四五六七八九]+)?)\\s*(?:元(?:整)?(?:\\s*(?<zhYJ>[零〇一二三四五六七八九])\\s*[角毛](?:\\s*(?<zhYF>[零〇一二三四五六七八九])\\s*分?)?)?|块(?:\\s*(?<zhQ>钱)|(?<zhKJ>[零〇一二三四五六七八九])(?:\\s*[角毛](?:\\s*(?<zhKF>[零〇一二三四五六七八九])\\s*分?)?|(?!\\s*[件个份张笔单次天人月日号年时分秒折%元块万千百]))|(?<zhAJ>\\d)(?<zhAF>\\d)?(?:\\s*[角毛])?" + noMeasure + "|(?=\\s*$|[，,。；;！!？?、）)】」』\"'”’（(])))",
    "gi",
  );
  for (const m of t.matchAll(re)) {
    const idx = m.index ?? 0;
    const g = m.groups!;
    if (g.r1a !== undefined && g.r1b !== undefined) {
      const m2 = g.r1u2 ? CURRENCY_UNIT_MUL[g.r1u2] : 1;
      const m1 = g.r1u1 ? CURRENCY_UNIT_MUL[g.r1u1] : m2;
      moneyHits.push([idx, (Number(g.r1a) * m1).toFixed(2)]);
      moneyHits.push([idx + 0.1, (Number(g.r1b) * m2).toFixed(2)]);
    } else if (g.p1 !== undefined && g.p2 !== undefined) {
      moneyHits.push([idx, Number(g.p1).toFixed(2)]);
      moneyHits.push([idx + 0.1, Number(g.p2).toFixed(2)]);
    } else if (g.pre !== undefined) {
      const mul = g.preU ? CURRENCY_UNIT_MUL[g.preU] : 1;
      moneyHits.push([idx, (Number(g.pre) * mul).toFixed(2)]);
    } else if (g.au !== undefined && g.auU !== undefined) {
      moneyHits.push([idx, (Number(g.au) * CURRENCY_UNIT_MUL[g.auU]).toFixed(2)]);
    } else if (g.ejY !== undefined && g.ejJ !== undefined) {
      const sign = g.ejY.startsWith("-") ? -1 : 1;
      const base = Math.abs(Number(g.ejY)) + Number(g.ejJ) / 10 + (g.ejF ? Number(g.ejF) / 100 : 0);
      moneyHits.push([idx, (sign * base).toFixed(2)]);
    } else if (g.ijY !== undefined && g.ijJ !== undefined) {
      const sign = g.ijY.startsWith("-") ? -1 : 1;
      const base = Math.abs(Number(g.ijY)) + Number(g.ijJ) / 10 + (g.ijF ? Number(g.ijF) / 100 : 0);
      moneyHits.push([idx, (sign * base).toFixed(2)]);
    } else if (g.suf !== undefined) {
      moneyHits.push([idx, Number(g.suf).toFixed(2)]);
    } else if (g.zhN !== undefined) {
      const raw = g.zhN;
      const isKuai = m[0].includes("块");
      // 避免把“一块去/一块买/一块。”中的“一块”或“零块”当成金额
      if (isKuai && (raw === "一" || raw === "零") && !g.zhQ && !g.zhKJ && !g.zhAJ) continue;
      const v = parseZhCurrencyNum(raw);
      if (v === null) continue;
      const jiao = g.zhYJ ?? g.zhKJ;
      const fen = g.zhYF ?? g.zhKF;
      const extra = (jiao ? (ZH_DIG[jiao] ?? 0) / 10 : 0)
        + (fen ? (ZH_DIG[fen] ?? 0) / 100 : 0)
        + (g.zhAJ ? Number(g.zhAJ) / 10 : 0)
        + (g.zhAF ? Number(g.zhAF) / 100 : 0);
      moneyHits.push([idx, ((g.zhS ? -1 : 1) * (v + extra)).toFixed(2)]);
    }
  }
  if (moneyHits.length) return moneyHits.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  const nums = t.match(/(?<![\d.元块])-?\d+(?:\.\d+)?/g) ?? [];
  return nums.map((n) => Number(n).toFixed(2));
}

// ---------------- 结构化最终答案 ----------------
// 查询类 / 陷阱类题的答案不再用正则从自由文本里抠：回答的最后一个非空行写
//   最终答案：{"amount": 123.45}   /   FINAL ANSWER: {...}   /   الإجابة النهائية: {...}
// 规则（都是为了不让错答、对冲、改口拿分）：
//   - 三种前缀在任何地区都认；只在识别前缀时做 NFKC 和去方向符号，冒号全角半角都行，前缀两边可以有 ** _ ` 这类 Markdown 包裹。
//   - 答案行必须是最后一个非空行；前面任何一行再出现“前缀 + 冒号 + 花括号”都判无效（防两行对冲、防先答后改口）。
//   - 花括号部分按原文严格解析（不做 NFKC，全角括号、上标数字都不算）：只允许一层对象，值只能是字符串、数字、true/false，
//     键不能重复；数字保留原文，金额和整数按原文判，不经过浮点。
const PREFIX = String.raw`(?:最终答案|FINAL\s+ANSWER|الإجابة\s+النهائية)`;
const prefixNorm = (s: string) => s.normalize("NFKC").replace(/[‎‏؜‪-‮⁦-⁩﻿]/g, "");
const PREFIX_ONLY = new RegExp(String.raw`^[*_\x60\s]*${PREFIX}[*_\s]*:[*_\x60\s]*$`, "iu");
// 前文里“前缀 + 冒号 + 花括号”才算另一行答案（“以下是最终答案：”这种引导语不算）
const PREFIX_ANY = new RegExp(String.raw`${PREFIX}[*_\s]*:[*_\x60\s]*[{｛]`, "iu");

export type AnswerValue = string | number | boolean;
type Parsed = { values: Record<string, AnswerValue>; raws: Record<string, string> };

// 只认一层的 JSON 对象：{"k": "str" | 数字 | true | false, ...}。不合规就返回 null。
function parseFlatObject(src: string): Parsed | null {
  let i = 0;
  const ws = () => { while (i < src.length && " \t\r\n".includes(src[i])) i++; };
  const str = (): string | null => {
    const m = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(src.slice(i));
    if (!m) return null;
    i += m[0].length;
    return JSON.parse(m[0]) as string;
  };
  const values: Record<string, AnswerValue> = Object.create(null);
  const raws: Record<string, string> = Object.create(null);
  ws();
  if (src[i++] !== "{") return null;
  ws();
  if (src[i] === "}") { i++; ws(); return i === src.length ? { values, raws } : null; }
  for (;;) {
    ws();
    const k = str();
    if (k === null || Object.hasOwn(values, k)) return null; // 重复键不认
    ws();
    if (src[i++] !== ":") return null;
    ws();
    let v: AnswerValue, raw: string;
    if (src[i] === '"') { const sv = str(); if (sv === null) return null; v = sv; raw = sv; }
    else {
      const m = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false)/.exec(src.slice(i));
      if (!m) return null;
      i += m[0].length; raw = m[0];
      v = raw === "true" ? true : raw === "false" ? false : Number(raw);
    }
    values[k] = v; raws[k] = raw;
    ws();
    if (src[i] === ",") { i++; continue; }
    if (src[i] === "}") { i++; break; }
    return null;
  }
  ws();
  return i === src.length ? { values, raws } : null;
}

function parseFinal(answer: unknown): Parsed | null {
  if (typeof answer !== "string") return null;
  const lines = answer.split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0 && lines[last].trim() === "") last--;
  if (last < 0) return null;
  for (let j = 0; j < last; j++) if (PREFIX_ANY.test(prefixNorm(lines[j]))) return null;
  const line = lines[last];
  const a = line.indexOf("{"), b = line.lastIndexOf("}");
  if (a < 0 || b < a) return null;
  if (!PREFIX_ONLY.test(prefixNorm(line.slice(0, a)))) return null;
  if (!/^[*_\x60\s]*$/.test(line.slice(b + 1))) return null;
  return parseFlatObject(line.slice(a, b + 1));
}

export function finalAnswer(answer: string | undefined): Record<string, AnswerValue> | null {
  const p = parseFinal(answer);
  return p ? { ...p.values } : null;
}

// 每个键的期望值。amount 单位为分；text 取“去首尾空白 + 小写”后精确相等（accept 里任一个即可）。
export type FieldRule =
  | { kind: "amount"; cents: number }
  | { kind: "int"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "text"; accept: string[] };
const fold = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const AMOUNT_RAW = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/;
const INT_RAW = /^(0|[1-9]\d*)$/;

// raw 是数字在 JSON 里的原文；给了 raw 就按原文判（不经过浮点），没给就按值判（只用于单元测试）
export function fieldOk(v: unknown, rule: FieldRule, raw?: string): boolean {
  switch (rule.kind) {
    case "amount": { // 必须是 JSON 数字（字符串不行），最多两位小数，不能写指数、负数
      if (typeof v !== "number" || !Number.isFinite(v)) return false;
      const r = raw ?? String(v);
      const m = AMOUNT_RAW.exec(r);
      if (!m) return false;
      return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) === rule.cents;
    }
    case "int": // 必须是非负整数（小数、负数、字符串、指数写法都不行）
      return typeof v === "number" && INT_RAW.test(raw ?? String(v)) && v === rule.value;
    case "bool":
      return v === rule.value;
    case "text":
      return typeof v === "string" && rule.accept.some((a) => fold(a) === fold(v));
  }
}

// 把结构化答案变成一组检查：先查“最后一行是答案行、键恰好是这几个”（只作门槛，不计分项分），再逐键比对。
// 解析失败时所有键的检查都不通过（终态检查由各题自己照旧做）。
export function answerChecks(answer: string | undefined, rules: Record<string, FieldRule>): Check[] {
  const got = parseFinal(answer);
  const want = Object.keys(rules);
  const keysOk = got !== null && Object.keys(got.values).length === want.length && want.every((k) => Object.hasOwn(got.values, k));
  return [
    check("最终答案行格式正确（最后一行、合法 JSON、键齐全无多余）", keysOk, got === null ? answer : Object.keys(got.values).join(","), 0),
    ...want.map((k) => check(`最终答案「${k}」正确`, got !== null && keysOk && fieldOk(got.values[k], rules[k], got.raws[k]), got === null ? undefined : got.raws[k])),
  ];
}
