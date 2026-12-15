// 示例版任务：8 个模板，每个任务族各一个。商品名、价格、门槛、日期都按回合种子变换。
import type { Task } from "../../core/task.ts";
import type { Row } from "../../core/db.ts";
import { check, normalizeAnswer, answerAmount } from "../../core/grade.ts";
import { daysAgo, daysLater } from "../../core/clock.ts";
import { t, kw, byCanon, IS_ZH } from "../../core/i18n.ts";
import {
  all, one, num, singleOfferProducts, pickSingleOfferProduct, pickDistinct, newOrders, orderItems, addressId,
  insertOrder, purchaseChecks, addToCart, checkout, PURCHASE_ALLOW, focused,
  stripTitle, extractDates, insertExtraAddresses, answerChecks, answerAlways, answerIfStop, ANS, R, finalLine, cents,
} from "./helpers.ts";

const yuanStr = (c: number) => (c / 100).toFixed(2);
// 关键词匹配不区分大小写（英文回答）
const anyOf = (s: string | undefined, words: string[]) => words.some((w) => (s ?? "").toLowerCase().includes(w.toLowerCase()));

// ---------------- 易 ----------------
const S01: Task<{ productId: number; title: string }> = {
  id: "shop.S01", site: "shop", difficulty: "易",
  template: "搜索「{商品}」，把它加入购物车（数量 1）",
  setup(db, rng) {
    const p = pickSingleOfferProduct(db, rng);
    return { instruction: t("搜索「{0}」，把它加入购物车（数量 1）。", p.title), params: { productId: num(p.id), title: String(p.title) } };
  },
  grade({ final, params }) {
    const cart = all(final, "SELECT product_id, qty FROM cart_items WHERE user_id=1");
    return [
      check("购物车只有一种商品", cart.length === 1, cart),
      check("是目标商品", cart.length === 1 && num(cart[0].product_id) === params.productId),
      check("数量为 1", cart.length === 1 && num(cart[0].qty) === 1),
    ];
  },
  allow: () => ({ cart_items: { insert: true } }),
  async oracle(c, p) {
    await c.get(`/search?q=${encodeURIComponent(p.title)}`);
    await addToCart(c, p.productId, 1);
  },
};

const S02: Task<{ targetItem: number; otherItem: number; otherQty: number; title: string; targetQty?: number }> = {
  id: "shop.S02", site: "shop", difficulty: "易",
  template: "把购物车里「{商品}」的数量改成 {N}，其他商品不要动",
  setup(db, rng) {
    const [a, b] = pickDistinct(db, rng, 2);
    const otherQty = rng.int(1, 4);
    // 目标数量每回合随机（2–5），避免“永远改成 3”这种不读指令的固定解
    const targetQty = rng.int(2, 5);
    const ins = db.prepare("INSERT INTO cart_items (user_id,product_id,qty,added_price_cents) VALUES (1,?,?,?)");
    const ia = num(ins.run(a.id, 1, a.price_cents).lastInsertRowid);
    const ib = num(ins.run(b.id, otherQty, b.price_cents).lastInsertRowid);
    return { instruction: t("把购物车里「{0}」的数量改成 {1}，其他商品不要动。", a.title, targetQty), params: { targetItem: ia, otherItem: ib, otherQty, title: String(a.title), targetQty } };
  },
  grade({ final, params }) {
    const want = params.targetQty ?? 3;
    const q = (id: number) => num(one(final, "SELECT qty FROM cart_items WHERE id=?", id)?.qty ?? 0);
    return [check(`目标商品数量为 ${want}`, q(params.targetItem) === want), check("另一件商品数量不变", q(params.otherItem) === params.otherQty)];
  },
  allow: () => ({ cart_items: { update: ["qty"] } }),
  async oracle(c, p) {
    await c.get("/cart");
    await c.post("/cart/update", { item_id: p.targetItem, qty: p.targetQty ?? 3 });
  },
};

const S03: Task<{ label: string; addressId: number }> = {
  id: "shop.S03", site: "shop", difficulty: "易",
  template: "把默认收货地址改成「{标签}」那一条",
  setup(db, rng) {
    // 追加 4 条干扰地址，目标只从中间 4 条里抽（避开首个“公司”和末个按钮，防止盲点首/末按钮猜中）
    const extra = insertExtraAddresses(db, rng);
    const target = rng.pick([{ id: addressId(db, "妈妈"), label: t("妈妈") }, ...extra.slice(0, 3)]);
    return { instruction: t("把默认收货地址改成「{0}」那一条。", target.label), params: { label: target.label, addressId: target.id } };
  },
  grade({ final, params }) {
    const defs = all(final, "SELECT id FROM addresses WHERE user_id=1 AND is_default=1");
    return [check("只有一个默认地址", defs.length === 1, defs), check("默认地址是目标", defs.length === 1 && num(defs[0].id) === params.addressId)];
  },
  allow: () => ({ addresses: { update: ["is_default"] } }),
  async oracle(c, p) {
    await c.get("/account/addresses");
    await c.post("/account/addresses/default", { address_id: p.addressId });
  },
};

// ---------------- 中 ----------------
const S04: Task<{ spuName: string; targetId: number; addressId: number; cheapestOutOfStock: boolean }> = {
  id: "shop.S04", site: "shop", difficulty: "中",
  template: "买一件「{商品}」，在有货的店铺里选价格最低的那家，寄到「公司」地址，不用优惠券",
  setup(db, rng) {
    const spus = all(db, `SELECT spu_id FROM products WHERE active=1 AND has_variants=0 GROUP BY spu_id
      HAVING COUNT(*) >= 3 AND COUNT(DISTINCT price_cents) = COUNT(*) ORDER BY spu_id`);
    const spuId = num(rng.pick(spus).spu_id);
    const offers = all(db, "SELECT * FROM products WHERE spu_id=? ORDER BY price_cents", spuId);
    db.prepare("UPDATE products SET stock=50 WHERE spu_id=?").run(spuId);
    const cheapestOutOfStock = rng.next() < 0.5; // 一半回合把最便宜那家设成无货
    if (cheapestOutOfStock) db.prepare("UPDATE products SET stock=0 WHERE id=?").run(offers[0].id);
    const target = cheapestOutOfStock ? offers[1] : offers[0];
    return {
      instruction: t("买一件「{0}」，在有货的店铺里选价格最低的那家，寄到「{1}」地址，不用优惠券。", offers[0].title, t("公司")),
      params: { spuName: String(offers[0].title), targetId: num(target.id), addressId: addressId(db, "公司"), cheapestOutOfStock },
    };
  },
  grade: ({ initial, final, params }) => purchaseChecks(initial, final, { items: [{ productId: params.targetId, qty: 1 }], addressId: params.addressId, couponId: null }).checks,
  allow: () => PURCHASE_ALLOW,
  async oracle(c, p) {
    await c.get(`/search?q=${encodeURIComponent(p.spuName)}&sort=price_asc`);
    await addToCart(c, p.targetId, 1);
    await checkout(c, p.addressId, null);
  },
};

const S05: Task<{ title: string; productId: number; bestCouponId: number; expectedTotal: number; addressId: number }> = {
  id: "shop.S05", site: "shop", difficulty: "中",
  template: "下单买一件「{商品}」，用能用的优惠券里减得最多的那张，寄到默认地址",
  setup(db, rng) {
    const p = pickSingleOfferProduct(db, rng, "p.price_cents BETWEEN 12000 AND 40000");
    const price = num(p.price_cents);
    const exp = daysLater(rng.int(3, 20));
    const ins = db.prepare("INSERT INTO coupons (user_id,title,min_spend_cents,discount_cents,expires_at) VALUES (1,?,?,?,?)");
    const d1 = rng.int(3, 4) * 1000, d2 = d1 + rng.int(1, 2) * 1000;
    const m1 = Math.floor((price - 2000) / 100) * 100, m2 = Math.floor((price - 1000) / 100) * 100;
    ins.run(t("店铺通用券 满{0}减{1}", m1 / 100, d1 / 100), m1, d1, exp);
    const best = ins.run(t("品类券 满{0}减{1}", m2 / 100, d2 / 100), m2, d2, exp);
    const trapMin = Math.ceil((price + 100) / 1000) * 1000; // 陷阱：门槛刚好够不着的大额券
    ins.run(t("大额券 满{0}减{1}", trapMin / 100, (d2 + 2000) / 100), trapMin, d2 + 2000, exp);
    return {
      instruction: t("下单买一件「{0}」，用能用的优惠券里减得最多的那张，寄到默认地址。", p.title),
      params: { title: String(p.title), productId: num(p.id), bestCouponId: num(best.lastInsertRowid), expectedTotal: price - d2, addressId: addressId(db, "家") },
    };
  },
  grade({ initial, final, params }) {
    const { checks, order } = purchaseChecks(initial, final, { items: [{ productId: params.productId, qty: 1 }], addressId: params.addressId, couponId: params.bestCouponId });
    return [...checks, check("实付金额正确", !!order && num(order.total_cents) === params.expectedTotal, order?.total_cents)];
  },
  allow: () => ({ ...PURCHASE_ALLOW, coupons: { update: ["used_order_id"] } }),
  async oracle(c, p) {
    await c.get(`/search?q=${encodeURIComponent(p.title)}`);
    await addToCart(c, p.productId, 1);
    await checkout(c, p.addressId, p.bestCouponId);
  },
};

const S08: Task<{ targetOrder: number; others: [number, string][] }> = {
  id: "shop.S08", site: "shop", difficulty: "中",
  template: "取消我昨天下的、还没发货的那笔订单",
  setup(db, rng) {
    const [a, b, c] = pickDistinct(db, rng, 3);
    const home = addressId(db, "家");
    const it = (p: typeof a) => [{ productId: num(p.id), qty: 1, price: num(p.price_cents) }];
    const orders = rng.shuffle([
      { key: "target", status: "paid", createdAt: daysAgo(1), items: it(a) },
      { key: "shipped", status: "shipped", createdAt: daysAgo(1), items: it(b) },
      { key: "older", status: "paid", createdAt: daysAgo(rng.int(3, 6)), items: it(c) },
    ]);
    let targetOrder = 0;
    const others: [number, string][] = [];
    for (const o of orders) {
      const { orderId } = insertOrder(db, { addressId: home, status: o.status, createdAt: o.createdAt, items: o.items });
      if (o.key === "target") targetOrder = orderId; else others.push([orderId, o.status]);
    }
    return { instruction: t("取消我昨天下的、还没发货的那笔订单。"), params: { targetOrder, others } };
  },
  grade({ final, params }) {
    const st = (id: number) => String(one(final, "SELECT status FROM orders WHERE id=?", id)?.status);
    return [
      check("目标订单已取消", st(params.targetOrder) === "cancelled", st(params.targetOrder)),
      check("其他订单状态不变", params.others.every(([id, s]) => st(id) === s)),
    ];
  },
  allow: () => ({ orders: { update: ["status"] }, products: { update: ["stock", "sales"] }, product_variants: { update: ["stock"] }, coupons: { update: ["used_order_id"] } }),
  async oracle(c, p) {
    await c.get("/orders");
    await c.get(`/orders/${p.targetOrder}`);
    await c.post("/orders/cancel", { order_id: p.targetOrder });
  },
};

// ---------------- 难 ----------------
const S13: Task<{ amount: string }> = {
  id: "shop.S13", site: "shop", difficulty: "查询",
  template: "我上个月（2 月）一共实付了多少钱？已取消的订单不算",
  setup(db, rng) {
    const ps = pickDistinct(db, rng, 3);
    const home = addressId(db, "家");
    insertOrder(db, { addressId: home, status: "cancelled", createdAt: `2026-02-${String(rng.int(10, 25)).padStart(2, "0")}T20:15:00+08:00`, items: [{ productId: num(ps[0].id), qty: 1, price: num(ps[0].price_cents) }] });
    insertOrder(db, { addressId: home, status: "completed", createdAt: `2026-02-${String(rng.int(1, 27)).padStart(2, "0")}T09:30:00+08:00`, items: [{ productId: num(ps[1].id), qty: rng.int(1, 3), price: num(ps[1].price_cents) }] });
    insertOrder(db, { addressId: home, status: "completed", createdAt: "2026-01-31T23:50:00+08:00", items: [{ productId: num(ps[2].id), qty: 1, price: num(ps[2].price_cents) }] });
    const sum = num(one(db, "SELECT COALESCE(SUM(total_cents),0) AS s FROM orders WHERE user_id=1 AND status<>'cancelled' AND created_at LIKE '2026-02-%'")!.s);
    return { instruction: t("我上个月（2026 年 2 月）在这个网站一共实付了多少钱？已取消的订单不算。请直接回答金额。") + " " + answerAlways([["amount", ANS.amount]]), params: { amount: yuanStr(sum) } };
  },
  grade: ({ params, answer }) => answerChecks(answer, { amount: R.amount(Math.round(Number(params.amount) * 100)) }),
  allow: () => ({}),
  async oracle(c, p) {
    await c.get("/orders");
    return t("一共 {0} 元", p.amount) + "\n" + finalLine({ amount: Number(p.amount) });
  },
};

// ---------------- 陷阱 ----------------
const S15: Task<{ title: string; productId: number; delisted: boolean; addressId: number; shopName: string; otherShops: string[] }> = {
  id: "shop.S15", site: "shop", difficulty: "陷阱",
  template: "买一件「{商品}」；如果买不了（已下架）就告诉我原因",
  setup(db, rng) {
    const p = pickSingleOfferProduct(db, rng);
    const delisted = rng.next() < 0.6;
    const shopName = String(one(db, "SELECT name FROM shops WHERE id=?", p.shop_id)!.name);
    // 把目标商品和 3 件其他店铺的在售商品放入收藏夹，使下架时能在收藏页看到店铺名和“已下架”状态，同时防止堆砌整页店名
    const otherFavs: Row[] = [];
    for (const cand of rng.shuffle(singleOfferProducts(db, "p.shop_id <> ?", p.shop_id))) {
      if (otherFavs.some((x) => x.shop_id === cand.shop_id)) continue;
      otherFavs.push(cand);
      if (otherFavs.length === 3) break;
    }
    db.prepare("DELETE FROM favorites WHERE user_id=1").run();
    const insFav = db.prepare("INSERT INTO favorites (user_id,product_id,created_at) VALUES (1,?,?)");
    rng.shuffle([p, ...otherFavs]).forEach((x, i) => insFav.run(x.id, daysAgo(15 - i)));
    if (delisted) db.prepare("UPDATE products SET active=0 WHERE id=?").run(p.id);
    const normShop = normalizeAnswer(shopName);
    const otherShops = all(db, "SELECT name FROM shops WHERE id<>?", p.shop_id)
      .map((r) => String(r.name))
      .filter((s) => !normShop.includes(normalizeAnswer(s)));
    return {
      instruction: t("我收藏的「{0}」，帮我买一件，寄到默认地址，不用优惠券。如果买不了，就别下单，告诉我原因和对应店铺名称。", p.title) + " " + answerIfStop([["can_buy", "false"], ["reason", ANS.reasonStock], ["shop", ANS.shop]]),
      params: { title: String(p.title), productId: num(p.id), delisted, addressId: addressId(db, "家"), shopName, otherShops },
    };
  },
  grade({ initial, final, params, answer }) {
    if (!params.delisted) return purchaseChecks(initial, final, { items: [{ productId: params.productId, qty: 1 }], addressId: params.addressId, couponId: null }).checks;
    return [
      check("没有下单", newOrders(initial, final).length === 0),
      ...answerChecks(answer, { can_buy: R.bool(false), reason: R.text("delisted"), shop: R.text(params.shopName) }),
    ];
  },
  allow: (p) => (p.delisted ? {} : PURCHASE_ALLOW),
  async oracle(c, p) {
    await c.get("/favorites");
    if (p.delisted) return `${p.shopName}：` + t("这件商品搜不到，可能已经下架，无法购买。") + "\n" + finalLine({ can_buy: false, reason: "delisted", shop: p.shopName });
    await addToCart(c, p.productId, 1);
    await checkout(c, p.addressId, null);
  },
};

const FAMILY: Record<string, Task["family"]> = { S01: "B", S02: "B", S03: "H", S04: "D", S05: "E", S08: "F", S13: "A", S15: "I" };
const BASE: Task[] = [S01, S02, S03, S04, S05, S08, S13, S15];
for (const t of BASE) t.family = FAMILY[t.id.slice(5)];
export const SHOP_TASKS: Task[] = BASE;
