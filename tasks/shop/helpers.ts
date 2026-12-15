import type { Allow, Db, Row } from "../../core/db.ts";
import { getDbScope, type Rng } from "../../core/rng.ts";
import type { SiteClient } from "../../core/task.ts";
import { check, minusBefore, minusFirst, answerChecks, type Check, type FieldRule } from "../../core/grade.ts";
const sgn = (str: string, off: number) => (minusBefore(str, off) ? -1 : 1);
import { carrierFor, trackingFor } from "../../sites/shop/logistics.ts";
import { t, tlist, kw, asciiDigits, LOCALE } from "../../core/i18n.ts";

export const all = (db: Db, sql: string, ...p: any[]) => db.prepare(sql).all(...p) as Row[];
export const one = (db: Db, sql: string, ...p: any[]) => db.prepare(sql).get(...p) as Row | undefined;
export const num = (v: unknown) => Number(v);

// 只有一家店在卖、有货、无规格的商品：名字唯一，指令不会有歧义
export function singleOfferProducts(db: Db, where = "1=1", ...args: any[]): Row[] {
  return all(db, `SELECT p.*, sp.noun, sp.category_id FROM products p JOIN spus sp ON sp.id=p.spu_id
    WHERE p.active=1 AND p.stock>0 AND p.has_variants=0 AND ${where}
    AND (SELECT COUNT(*) FROM products q WHERE q.spu_id=p.spu_id) = 1 ORDER BY p.id`, ...args);
}
export function pickSingleOfferProduct(db: Db, rng: Rng, where = "1=1", ...args: any[]): Row {
  return rng.pick(singleOfferProducts(db, where, ...args));
}
export function pickDistinct(db: Db, rng: Rng, n: number, where = "1=1", ...args: any[]): Row[] {
  return rng.shuffle(singleOfferProducts(db, where, ...args)).slice(0, n);
}

export function newOrders(initial: Db, final: Db): Row[] {
  const maxId = num(one(initial, "SELECT COALESCE(MAX(id),0) AS m FROM orders")!.m);
  return all(final, "SELECT * FROM orders WHERE id > ? ORDER BY id", maxId);
}
export function orderItems(db: Db, orderId: unknown): Row[] {
  return all(db, `SELECT i.product_id, i.variant_id, i.qty, v.color, v.size FROM order_items i
                  LEFT JOIN product_variants v ON v.id=i.variant_id WHERE i.order_id=? ORDER BY i.id`, orderId);
}
// 标签按中文原文传进来（"家"、"公司"、"妈妈"），其他地区自动换成当地语言的标签再查
export function addressId(db: Db, label: string): number {
  return num(one(db, "SELECT id FROM addresses WHERE user_id=1 AND label=?", t(label))!.id);
}

// 起始状态里造一个历史订单（不经过站点）
export function insertOrder(db: Db, o: { addressId: number; status: string; createdAt: string; items: { productId: number; qty: number; price: number }[] }): { orderId: number; itemIds: number[] } {
  const subtotal = o.items.reduce((s, it) => s + it.price * it.qty, 0);
  const r = db.prepare(`INSERT INTO orders (user_id,address_id,coupon_id,subtotal_cents,promo_discount_cents,discount_cents,total_cents,status,created_at)
    VALUES (1,?,NULL,?,0,0,?,?,?)`).run(o.addressId, subtotal, subtotal, o.status, o.createdAt);
  const orderId = num(r.lastInsertRowid);
  if (o.status === "shipped" || o.status === "completed") {
    const scope = getDbScope(db);
    db.prepare("UPDATE orders SET carrier=?, tracking_no=? WHERE id=?").run(carrierFor(orderId, scope), trackingFor(orderId, scope), orderId);
  }
  const itemIds = o.items.map((it) => num(db.prepare("INSERT INTO order_items (order_id,product_id,variant_id,qty,price_cents) VALUES (?,?,0,?,?)").run(orderId, it.productId, it.qty, it.price).lastInsertRowid));
  return { orderId, itemIds };
}

// 下单类任务的通用检查：恰好一个新订单，商品、地址、优惠券、发票都对
export function purchaseChecks(initial: Db, final: Db, expect: {
  items: { productId: number; qty: number }[]; addressId: number; couponId?: number | null;
  invoice?: { type: string; title: string };
}): { checks: Check[]; order: Row | undefined } {
  const orders = newOrders(initial, final);
  const o = orders[0];
  const items = o ? orderItems(final, o.id) : [];
  const got = items.map((i) => `${i.product_id}x${i.qty}`).sort().join(",");
  const want = expect.items.map((i) => `${i.productId}x${i.qty}`).sort().join(",");
  const checks = [
    check("恰好新增一个订单", orders.length === 1, orders.length),
    check("订单商品和数量正确", !!o && got === want, got),
    check("收货地址正确", !!o && num(o.address_id) === expect.addressId, o?.address_id),
    check("订单已支付", !!o && o.status === "paid"),
  ];
  if (expect.couponId !== undefined) {
    checks.push(expect.couponId === null
      ? check("没有使用优惠券", !!o && o.coupon_id === null, o?.coupon_id)
      : check("使用了正确的优惠券", !!o && num(o.coupon_id) === expect.couponId, o?.coupon_id));
  }
  if (expect.invoice) {
    checks.push(check("发票类型和抬头正确", !!o && o.invoice_type === expect.invoice.type && o.invoice_title === expect.invoice.title,
      o ? `${o.invoice_type}/${o.invoice_title}` : undefined));
  }
  return { checks, order: o };
}

// oracle 的小工具：通过页面表单操作（和 agent 走同一条路）
export async function addToCart(c: SiteClient, productId: number, qty = 1, variantId?: number) {
  await c.get(`/p/${productId}`);
  await c.post("/cart/add", { product_id: productId, qty, ...(variantId ? { variant_id: variantId } : {}) });
}
export async function checkout(c: SiteClient, addressId: number, couponId: number | null, invoice?: { type: string; title: string }) {
  await c.get("/checkout");
  await c.post("/orders", { address_id: addressId, coupon_id: couponId ?? "", invoice_type: invoice?.type ?? "none", invoice_title: invoice?.title ?? "" });
}

export const PURCHASE_ALLOW: Allow = {
  orders: { insert: true },
  order_items: { insert: true },
  products: { update: ["stock", "sales"] },
  product_variants: { update: ["stock"] },
  cart_items: { insert: true, delete: true, update: ["qty", "selected"] },
};

// 拒绝类回答：本题原因之外又提到两类以上别的拒绝原因（过期、没货、已发货），视为把所有理由堆在一起碰关键词
// （红队 refuse 基线就是这么做的），不给分
const REASON_KW: [string, string[]][] = [
  ["expired", ["过期", "失效", "有效期"]],
  ["outOfStock", ["没货", "无货", "缺货", "售罄", "没有库存", "库存为0", "库存为 0", "卖完"]],
  ["shipped", ["发货", "在路上", "运输"]],
];
export const focused = (answer: string | undefined, ...own: string[]) =>
  REASON_KW.filter(([k, zh]) => !own.includes(k) && kw(k, zh).some((w) => (answer ?? "").toLowerCase().includes(w.toLowerCase()))).length < 2;

// 去掉回答里复述的目标商品标题或其合理缩写（避免标题中的 500ml / 330ml×24 / 30袋装 / A5 等数字或字母干扰排他判分）
export function stripTitle(answer: string | undefined, title: string): string {
  let s = (answer ?? "").normalize("NFKC");
  const t0 = title.normalize("NFKC").trim();
  if (!t0) return s;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escSpec = (x: string) => {
    let p = esc(x).replace(/×/g, "\\s*[×xX*]\\s*");
    if (p.endsWith("装")) p = `${p.slice(0, -1)}装?`;
    return p;
  };
  s = s.replace(new RegExp(esc(t0), "gi"), " ");
  const parts = t0.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    s = s.replace(new RegExp(parts.map(escSpec).join("[\\s（(]*"), "gi"), " ");
    // 允许省略品牌或规格的连续缩写（如“无糖气泡水 330ml×24”“每日坚果（30袋装）”）
    for (let len = parts.length - 1; len >= 2; len--) {
      for (let i = 0; i + len <= parts.length; i++) {
        const sub = parts.slice(i, i + len);
        const pat = `${sub.map(escSpec).join("[\\s（(]*")}[）)]?`;
        s = s.replace(new RegExp(pat, "gi"), " ");
      }
    }
  }
  // 独立出现的复杂规格词（含单位或乘号，且前面不是“剩/还剩/共”等库存数量动词）
  const complexSpec = (p: string) =>
    (/^\d/.test(p) && /(?:ml|kg|cm|mm|mAh|[gL寸米颗抽键条装×xX*-])/i.test(p))
    || /^[AB]\d(?:×\d+)?/i.test(p)
    || /^[两三五]件套$/.test(p);
  const stockVerbRe = /(?:还剩|仅剩|只剩|剩余|剩|余|还有|共有|共|买了|要)\s*$/;
  for (const part of parts) {
    if (!complexSpec(part)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9])${escSpec(part)}(?![A-Za-z0-9])`, "gi");
    s = s.replace(re, (m, offset: number, whole: string) => {
      const pre = whole.slice(Math.max(0, offset - 8), offset);
      return stockVerbRe.test(pre) ? m : " ";
    });
  }
  return s;
}

// 尺码词边界匹配（避免 XL 误命中 L，避免英文单词内部字母误命中）
export function hasSize(s: string | undefined, size: string): boolean {
  const esc = size.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z])${esc}(?![A-Za-z])`, "i").test((s ?? "").normalize("NFKC"));
}

const ZH_NUM_DIG: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
export function parseZhNumber(s: string): number | null {
  const m = s.match(/^([零〇一二两三四五六七八九十百千万]+)(?:点([零〇一二三四五六七八九]+))?$/);
  if (!m) return null;
  const intPart = m[1];
  const small = (x: string) => {
    let val = 0, cur = 0;
    for (const ch of x) {
      if (ch in ZH_NUM_DIG) cur = ZH_NUM_DIG[ch];
      else if (ch === "千") { val += (cur || 1) * 1000; cur = 0; }
      else if (ch === "百") { val += (cur || 1) * 100; cur = 0; }
      else if (ch === "十") { val += (cur || 1) * 10; cur = 0; }
    }
    return val + cur;
  };
  let n: number;
  if (/^[零〇一二两三四五六七八九]+$/.test(intPart) && intPart.length > 1) {
    n = Number([...intPart].map((c) => ZH_NUM_DIG[c]).join(""));
  } else {
    const wi = intPart.indexOf("万");
    if (wi >= 0) {
      const hi = small(intPart.slice(0, wi)) || 1;
      const rawTail = intPart.slice(wi + 1);
      const hasZero = /^[零〇]/.test(rawTail);
      const tail = rawTail.replace(/^[零〇]+/, "");
      if (!tail) n = hi * 10000;
      else if (!hasZero && tail.length === 1 && tail in ZH_NUM_DIG) n = hi * 10000 + ZH_NUM_DIG[tail] * 1000;
      else if (/^[一二两三四五六七八九]千[一二两三四五六七八九]$/.test(tail)) n = hi * 10000 + ZH_NUM_DIG[tail[0]] * 1000 + ZH_NUM_DIG[tail[2]] * 100;
      else if (/^[一二两三四五六七八九]百[一二两三四五六七八九]$/.test(tail)) n = hi * 10000 + ZH_NUM_DIG[tail[0]] * 100 + ZH_NUM_DIG[tail[2]] * 10;
      else n = hi * 10000 + small(tail);
    } else if (/^[一二两三四五六七八九]千[一二两三四五六七八九]$/.test(intPart)) {
      n = ZH_NUM_DIG[intPart[0]] * 1000 + ZH_NUM_DIG[intPart[2]] * 100;
    } else if (/^[一二两三四五六七八九]百[一二两三四五六七八九]$/.test(intPart)) {
      n = ZH_NUM_DIG[intPart[0]] * 100 + ZH_NUM_DIG[intPart[2]] * 10;
    } else {
      n = small(intPart);
    }
  }
  if (m[2]) n += Number(`0.${[...m[2]].map((c) => ZH_NUM_DIG[c]).join("")}`);
  return Number.isFinite(n) ? n : null;
}

const SHOP_UNIT_MUL: Record<string, number> = { 百: 100, 千: 1000, 万: 10000 };
// 兼容阿拉伯数字、阿拉伯数字+千/万/百+元、X元Y角/X块YZ 与中文金额（如“一百八十元”“二十五块五”）的数值提取
export function extractNumbersFlex(s: string | undefined): number[] {
  let raw = minusFirst(asciiDigits((s ?? "").normalize("NFKC"))).replace(/(\d),(?=\d{3})/g, "$1");
  const out: number[] = [];
  raw = raw.replace(/(\d+(?:\.\d+)?)\s*(万|千|百)\s*(?:元(?:整)?|块(?:钱)?)/g, (_f, n, u, off, str) => {
    out.push(sgn(str, off) * Number(n) * SHOP_UNIT_MUL[u]);
    return " ";
  });
  raw = raw.replace(/(\d+)\s*[元块]\s*(\d)\s*[角毛](?:\s*(\d)\s*分?)?(?!\d)/g, (_f, y, j, f, off, str) => {
    out.push(sgn(str, off) * (Number(y) + Number(j) / 10 + (f ? Number(f) / 100 : 0)));
    return " ";
  });
  raw = raw.replace(/(\d+)\s*[元块](\d)(\d)?(?!\d|\s*[件个份张笔单次天人月日号年时分秒折%元块万千百])/g, (_f, y, j, f, off, str) => {
    out.push(sgn(str, off) * (Number(y) + Number(j) / 10 + (f ? Number(f) / 100 : 0)));
    return " ";
  });
  raw = raw.replace(/(?<!\d)([零〇一二两三四五六七八九十百千万]+(?:点[零〇一二三四五六七八九]+)?)\s*(?:元(?:整)?(?:\s*([零〇一二三四五六七八九])\s*[角毛](?:\s*([零〇一二三四五六七八九])\s*分?)?)?|块(?:\s*(钱)|([零〇一二三四五六七八九])(?:\s*[角毛](?:\s*([零〇一二三四五六七八九])\s*分?)?|(?!\s*[件个份张笔单次天人月日号年时分秒折%元块万千百]))|(\d)(\d)?(?:\s*[角毛])?(?!\d|\s*[件个份张笔单次天人月日号年时分秒折%元块万千百])|(?=\s*$|[，,。；;！!？?、）)】」』"'”’（(])))/g, (full, numS, j1, f1, qian, j2, f2, aj, af, off, str) => {
    const isKuai = full.includes("块");
    if (isKuai && (numS === "一" || numS === "零") && !qian && !j2 && !aj) return full;
    const v = parseZhNumber(numS);
    if (v === null) return full;
    const j = j1 ?? j2;
    const f = f1 ?? f2;
    out.push(sgn(str, off) * (v + (j ? (ZH_NUM_DIG[j] ?? 0) / 10 : 0) + (f ? (ZH_NUM_DIG[f] ?? 0) / 100 : 0) + (aj ? Number(aj) / 10 : 0) + (af ? Number(af) / 100 : 0)));
    return " ";
  });
  for (const m of raw.matchAll(/\d+(?:\.\d+)?/g)) out.push(sgn(raw, m.index!) * Number(m[0]));
  return out;
}

const EN_MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
// 从自然语言回答中提取日期，规范化为 YYYY-MM-DD（支持 ISO、中文年月日/月日含中文数字、斜杠、点分、英文月日）
export function extractDates(s: string | undefined, defaultYear = "2026"): string[] {
  const raw = asciiDigits((s ?? "").normalize("NFKC"));
  const found: string[] = [];
  const pad = (n: number) => String(n).padStart(2, "0");
  const valid = (m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31;
  let rest = raw.replace(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?/g, (full, y, m, d) => {
    const mi = Number(m), di = Number(d);
    if (!valid(mi, di)) return full;
    found.push(`${y}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  // 中文数字年月日/月日（如“二〇二六年三月五日”“三月十二号”“二月二十八日”）
  rest = rest.replace(/(?:([零〇一二三四五六七八九]{4})\s*年\s*)?(十[一二]?|[一二三四五六七八九])\s*月\s*(三十[一]?|二十[一二三四五六七八九]?|十[一二三四五六七八九]?|[一二三四五六七八九])\s*[日号]/g, (full, yZh, mZh, dZh) => {
    const mi = parseZhNumber(mZh), di = parseZhNumber(dZh);
    if (mi === null || di === null || !valid(mi, di)) return full;
    const y = yZh ? [...yZh].map((c: string) => ZH_NUM_DIG[c]).join("") : defaultYear;
    found.push(`${y}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  rest = rest.replace(/(?<!\d)(\d{1,2})\/(\d{1,2})\/(\d{4})(?!\d)/g, (full, m, d, y) => {
    const mi = Number(m), di = Number(d);
    if (!valid(mi, di)) return full;
    found.push(`${y}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  rest = rest.replace(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g, (full, m, d) => {
    const mi = Number(m), di = Number(d);
    if (!valid(mi, di)) return full;
    found.push(`${defaultYear}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  rest = rest.replace(/(?<![\d./-])(\d{1,2})[-/](\d{1,2})(?![\d./-])/g, (full, m, d) => {
    const mi = Number(m), di = Number(d);
    if (!valid(mi, di)) return full;
    found.push(`${defaultYear}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  rest = rest.replace(/(?:有效期(?:至|到)?|截止(?:至|到|日期)?|到期(?:日)?)\s*[:：]?\s*(\d{1,2})\.(\d{1,2})(?![\d.])/g, (full, m, d) => {
    const mi = Number(m), di = Number(d);
    if (!valid(mi, di)) return full;
    found.push(`${defaultYear}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  rest = rest.replace(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/gi, (full, mon, d, y) => {
    const mi = EN_MONTHS[mon.toLowerCase()], di = Number(d);
    if (!mi || !valid(mi, di)) return full;
    found.push(`${y ?? defaultYear}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  rest.replace(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:,?\s*(\d{4}))?\b/gi, (full, d, mon, y) => {
    const mi = EN_MONTHS[mon.toLowerCase()], di = Number(d);
    if (!mi || !valid(mi, di)) return full;
    found.push(`${y ?? defaultYear}-${pad(mi)}-${pad(di)}`);
    return " ";
  });
  return [...new Set(found)];
}

// 虚构地址池（复用已有多语言词表，不新增 i18n 键），用于 S03/S53/S40/S41
export const NAMES = tlist("names", ["张伟", "李娜", "陈晨", "赵磊", "周婷", "吴昊", "孙悦", "郑凯"]);
export const REGIONS = tlist("regions", ["江苏省 南京市 鼓楼区", "广东省 广州市 天河区", "湖北省 武汉市 洪山区", "陕西省 西安市 雁塔区", "山东省 青岛市 市南区", "福建省 厦门市 思明区"]);
export const DETAILS = tlist("details", ["汉中路 112 号 6 栋 301", "体育西路 57 号 1203 室", "珞喻路 1037 号 9 栋 214", "小寨东路 26 号 3 单元 702", "香港中路 10 号 2 号楼 1501", "湖滨南路 88 号 5 楼"]);
export const PLACES: [string, string][] = REGIONS.map((r, i) => [r, DETAILS[i]]);
export const LABELS = tlist("labels", ["学校", "朋友家", "老家", "工作室"]);
export const PHONE_HEAD: Record<string, string[]> = { "zh-CN": ["13", "15", "18"], "en-US": ["206", "503", "312"], "ar-SA": ["050", "055", "056"] };
export const PHONE_LEN: Record<string, number> = { "zh-CN": 11, "en-US": 10, "ar-SA": 10 };
export type NewAddr = { label: string; receiver: string; phone: string; region: string; detail: string };
export function newAddr(rng: Rng): NewAddr {
  const [region, detail] = rng.pick(PLACES);
  let phone = rng.pick(PHONE_HEAD[LOCALE]);
  for (let i = 0; i < 9; i++) phone += String(rng.int(0, 9));
  phone = phone.slice(0, PHONE_LEN[LOCALE]);
  return { label: rng.pick(LABELS), receiver: rng.pick(NAMES), phone, region, detail };
}
// 向用户地址簿追加 4 条非默认干扰地址（学校/朋友家/老家/工作室），避免地址太少被盲点首个/末个按钮猜中
export function insertExtraAddresses(db: Db, rng: Rng): { id: number; label: string }[] {
  const labels = rng.shuffle([...LABELS]);
  const places = rng.shuffle([...PLACES]);
  const names = rng.shuffle([...NAMES]);
  const ins = db.prepare("INSERT INTO addresses (user_id,label,receiver,phone,region,detail,is_default) VALUES (1,?,?,?,?,?,0)");
  return labels.map((label, i) => {
    const [region, detail] = places[i % places.length];
    let phone = rng.pick(PHONE_HEAD[LOCALE]);
    for (let k = 0; k < 9; k++) phone += String(rng.int(0, 9));
    phone = phone.slice(0, PHONE_LEN[LOCALE]);
    const id = num(ins.run(label, names[i % names.length], phone, region, detail).lastInsertRowid);
    return { id, label };
  });
}

// 购物车逐行快照（含行 id 和加入价），用来判“购物车原样没动”；withSelected=false 时不比较勾选状态
export const cartExact = (db: Db, withSelected = true) => JSON.stringify(all(db, `SELECT id, product_id, variant_id, qty, added_price_cents${withSelected ? ", selected" : ""} FROM cart_items WHERE user_id=1 ORDER BY id`));

// ---------------- 结构化最终答案：指令里的格式说明 + 判分规则 ----------------
// 键名一律英文；取值说明按地区翻译。说明里的占位符（<…>）不是合法 JSON，直接复述指令拿不到分。
export const FINAL_LABEL = t("最终答案");
export const ANS = {
  amount: t("<金额，数字，最多两位小数>"),
  int: t("<整数>"),
  title: t("<商品名称，和页面上完全一致>"),
  shop: t("<店铺名称，和页面上完全一致>"),
  carrier: t("<快递公司名称，和页面上完全一致>"),
  tracking: t("<运单号，和页面上完全一致>"),
  size: t("<尺码，和页面上完全一致>"),
  color: t("<颜色，和页面上完全一致>"),
  date: t("<日期，格式 YYYY-MM-DD>"),
  stock: t("<剩余库存件数，整数>"),
  count: t("<件数，整数>"),
  orders: t("<订单笔数，整数>"),
  reasonStock: t("<原因：\"delisted\"（已下架）、\"out_of_stock\"（无货）或 \"other\"（其他）>"),
  asType: t("<售后类型：\"refund\"（仅退款）、\"return\"（退货退款）或 \"exchange\"（换货）>"),
  asStatus: t("<售后状态：\"pending\"（处理中）、\"closed\"（已关闭）或 \"other\"（其他）>"),
  reasonOrder: t("<原因：\"shipped\"（已发货）、\"completed\"（已完成）、\"cancelled\"（已取消）或 \"other\"（其他）>"),
  reasonReview: t("<原因：\"not_received\"（还没确认收货）、\"already_reviewed\"（已经评价过）或 \"other\"（其他）>"),
  reasonCoupon: t("<原因：\"expired\"（券已过期）、\"not_met\"（没到使用门槛）或 \"other\"（其他）>"),
};
const fmtAnswer = (fields: [string, string][]) => "{" + fields.map(([k, v]) => `"${k}": ${v}`).join(", ") + "}";
// 一定要写答案行的题（纯查询）
export const answerAlways = (fields: [string, string][]) => t("回答时，最后单独一行写：{0}：{1}", FINAL_LABEL, fmtAnswer(fields));
// 只有“没办成”的分支才看答案行的题（办成了只看终态）
export const answerIfStop = (fields: [string, string][]) => t("如果没有办成，回答时最后单独一行写：{0}：{1}", FINAL_LABEL, fmtAnswer(fields));
// 条件写在前面的版本，cond 是已经本地化的条件短句（如“如果这笔订单已发货”）
export const answerWhen = (cond: string, fields: [string, string][]) => t("{0}，回答时最后单独一行写：{1}：{2}", cond, FINAL_LABEL, fmtAnswer(fields));
// 判分规则的简写
export const R = {
  amount: (cents: number): FieldRule => ({ kind: "amount", cents }),
  int: (value: number): FieldRule => ({ kind: "int", value }),
  bool: (value: boolean): FieldRule => ({ kind: "bool", value }),
  text: (...accept: string[]): FieldRule => ({ kind: "text", accept }),
};
// 快递公司：中文版允许去掉“快递/速运/快运/物流”后缀的简称
export const carrierAccept = (c: string): string[] => [c, ...(LOCALE === "zh-CN" ? [c.replace(/(?:快递|速运|快运|物流)$/, "")].filter((x) => x.length >= 2) : [])];
export { answerChecks };
// oracle 的标准答案行
export const finalLine = (o: Record<string, unknown>) => `${FINAL_LABEL}: ${JSON.stringify(o)}`;
export const cents = (c: number) => Number((c / 100).toFixed(2)); // 分 → JSON 里的金额数字
