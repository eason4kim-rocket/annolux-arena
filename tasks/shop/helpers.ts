import type { Allow, Db, Row } from "../../core/db.ts";
import type { Rng } from "../../core/rng.ts";
import type { SiteClient } from "../../core/task.ts";
import { check, type Check } from "../../core/grade.ts";
import { carrierFor, trackingFor } from "../../sites/shop/logistics.ts";
import { t, kw } from "../../core/i18n.ts";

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
  if (o.status === "shipped" || o.status === "completed")
    db.prepare("UPDATE orders SET carrier=?, tracking_no=? WHERE id=?").run(carrierFor(orderId), trackingFor(orderId), orderId);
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
