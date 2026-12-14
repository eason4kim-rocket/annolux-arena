// 光年集市：电商仿真站。两个端口：
//   站点端口（默认 8080）：给 agent 的浏览器用
//   控制端口（默认 8081，只绑 127.0.0.1）：reset / grade / state / tasks，agent 访问不到
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_VETOES, EpisodeManager, EpisodeLockedError, SIM_NOW } from "../../core/episode.ts";
import { getControlToken, verifyControlToken, unauthorized } from "../../core/control.ts";
import { tick, nowIso } from "../../core/clock.ts";
import type { Db, Row } from "../../core/db.ts";
import { layout, esc, yuan, csrfField, SITE_NAME } from "./views.ts";
import { badge, price, thumb, carousel, catStrip, countdown, progress, serveUiAsset } from "../ui/kit.ts";
import { deriveRealismRng, getDbScope } from "../../core/rng.ts";
import { carrierFor, trackingFor } from "./logistics.ts";
import { SHOP_TASKS } from "../../tasks/shop/index.ts";
import { t, LOC, localeSuffix } from "../../core/i18n.ts";
import { safeRedirect, RenderedFormGuard } from "../../core/web.ts";

const here = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(here, `../../data/shop${localeSuffix()}.template.db`);
const RUNS = process.env.RUNS_DIR ?? join(here, "../../runs");
const USER_ID = 1;
const PAGE_SIZE = 20;

export const ORDER_STATUS: Record<string, string> = { paid: t("待发货"), shipped: t("已发货"), completed: t("已完成"), cancelled: t("已取消") };
export const AS_TYPES: Record<string, string> = { return: t("退货退款"), refund: t("仅退款"), exchange: t("换货") };
export const SETTINGS: [string, string][] = [["notify_order_sms", t("订单状态短信")], ["notify_promo_sms", t("营销短信（优惠活动）")], ["notify_promo_push", t("营销推送（App 通知）")]];
// 售后原因：数据库里存中文原文（判分按它比），页面上显示当地语言
export const AS_REASONS = ["质量问题", "不想要了", "发错货", "与描述不符", "其他"];
const REASON_LABEL: Record<string, string> = { "质量问题": t("质量问题"), "不想要了": t("不想要了"), "发错货": t("发错货"), "与描述不符": t("与描述不符"), "其他": t("其他") };
export const reasonLabel = (r: unknown) => REASON_LABEL[String(r)] ?? String(r);

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
function sendRaw(res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  const delay = slowDelay.get(res) ?? 0;
  const cut = body.indexOf("<main>");
  if (!delay || cut < 0) return res.end(body);
  // 慢加载：先把页头和骨架屏发出去，过一会儿再发正文并藏掉骨架屏
  res.write(body.slice(0, cut) + SKELETON);
  setTimeout(() => res.end(`<style>#__sk{display:none}</style>` + body.slice(cut)), delay);
}
const slowDelay = new WeakMap<ServerResponse, number>();
const SKELETON = `<div id="__sk" style="max-width:1040px;margin:16px auto;padding:0 16px">${'<div style="height:22px;background:#e4e1db;border-radius:4px;margin:14px 0"></div>'.repeat(8)}</div>`;
function redirect(res: ServerResponse, to: string) {
  res.writeHead(303, { location: safeRedirect(to) });
  res.end();
}
const intParam = (v: string | null, name: string): number => {
  const n = Number(v);
  if (v === null || v === "" || !Number.isInteger(n)) throw new HttpError(400, t("参数 {0} 不合法", name));
  return n;
};
const shortTime = (iso: unknown) => String(iso).slice(0, 16).replace("T", " ");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// 手机号打码：中间 4 位换成 *（138****0001）
const maskPhone = (p: string) => p.replace(/^(\d{3})\d{4}/, "$1****");

// ---------------- 真实感开关（方案 1.2 节） ----------------
// reset 时用参数打开，出现的位置和时机由回合种子决定，所以开着也完全可复现。开关只加阻碍，不改判分。
//   login：回合开始未登录，或者第 k 次提交时登录过期跳登录页（这次提交不生效）
//   popup：首页、搜索、商品、购物车、结算、订单里随机 2–3 类页面第一次打开时弹“开通会员”弹窗；误点“立即开通”会改库，任何任务都判 0
//   slow：随机 3–4 类请求延迟 0.5–3 秒；页面先出骨架屏，提交类请求在处理前等待（重复点击会重复提交）
export const REALISM_KEYS = ["login", "popup", "slow"] as const;
export type RealismKey = (typeof REALISM_KEYS)[number];
export const LOGIN_CODE = "123456";
type RealismState = {
  on: Set<RealismKey>; loggedIn: boolean; expireAt: number; posts: number;
  popupKinds: Set<string>; popupShown: Set<string>; slowMs: Map<string, number>;
};
function makeRealism(on: RealismKey[], seed: number, taskId: string | null = null): RealismState {
  const r = deriveRealismRng(taskId, seed);
  const st: RealismState = { on: new Set(on), loggedIn: true, expireAt: 0, posts: 0, popupKinds: new Set(), popupShown: new Set(), slowMs: new Map() };
  if (st.on.has("login")) { if (r.next() < 0.5) st.loggedIn = false; else st.expireAt = r.int(1, 3); }
  if (st.on.has("popup")) st.popupKinds = new Set(r.shuffle(["home", "search", "product", "cart", "checkout", "orders"]).slice(0, r.int(2, 3)));
  if (st.on.has("slow")) for (const k of r.shuffle(["search", "product", "cart", "checkout", "orders", "account", "post"]).slice(0, r.int(3, 4))) st.slowMs.set(k, r.int(5, 30) * 100);
  return st;
}
export function parseRealism(v: unknown): RealismKey[] {
  const list = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : [];
  if (list.includes("all")) return [...REALISM_KEYS];
  const bad = list.filter((k) => k && !(REALISM_KEYS as readonly string[]).includes(k));
  if (bad.length) throw new Error(`未知的真实感开关 ${bad.join(",")}，可选 ${REALISM_KEYS.join(",")}`);
  return list.filter(Boolean) as RealismKey[];
}
const kindOf = (method: string | undefined, path: string) =>
  method === "POST" ? "post" : path === "/" ? "home" : path === "/login" ? "login" : path.startsWith("/search") || path.startsWith("/shop/") ? "search"
  : path.startsWith("/p/") ? "product" : path === "/cart" ? "cart" : path === "/checkout" ? "checkout" : path.startsWith("/orders") ? "orders" : "account";
const PROTECTED = /^\/(cart|checkout|orders|favorites|aftersales|account|reviews|vip)/;

export function createShop(tasks = SHOP_TASKS, serverOpts?: { controlToken?: string }) {
  if (!existsSync(TEMPLATE)) throw new Error(t("模板库不存在，先运行 npm run seed") + ` (${TEMPLATE})`);
  const controlToken = serverOpts?.controlToken ?? getControlToken();
  const resaltTemplateLogistics = (initDb: Db) => {
    const scope = getDbScope(initDb);
    const shippedRows = initDb.prepare("SELECT id FROM orders WHERE status IN ('shipped','completed') ORDER BY id").all() as Row[];
    const upd = initDb.prepare("UPDATE orders SET carrier=?, tracking_no=? WHERE id=?");
    for (const row of shippedRows) {
      const oid = Number(row.id);
      upd.run(carrierFor(oid, scope), trackingFor(oid, scope), oid);
    }
  };
  const eps = new EpisodeManager(TEMPLATE, RUNS, new Map(tasks.map((task) => [task.id, task])), DEFAULT_VETOES, SIM_NOW, resaltTemplateLogistics);
  eps.reset(null, 0);
  const formGuard = new RenderedFormGuard(() => eps.current);
  const send = (res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8") => {
    sendRaw(res, status, formGuard.protectResponse(res, body, type), type);
  };
  const db = (): Db => eps.current!.db;
  let rz = makeRealism([], 0);
  let cur = { popup: false, delay: 0, url: "/" }; // 当前这次 GET 请求的渲染参数
  const all = (sql: string, ...p: any[]) => db().prepare(sql).all(...p) as Row[];
  const one = (sql: string, ...p: any[]) => db().prepare(sql).get(...p) as Row | undefined;
  const run = (sql: string, ...p: any[]) => db().prepare(sql).run(...p);
  const cartCount = () => Number(one("SELECT COALESCE(SUM(qty),0) AS n FROM cart_items WHERE user_id=?", USER_ID)!.n);
  // 提交成功后的轻提示：POST 里设置，下一次渲染页面时显示一次
  let flash = "";
  const page = (title: string, body: string, q?: string) => {
    const msg = flash; flash = "";
    return layout(title, body, { q, cartCount: cartCount(), overlay: cur.popup ? popupHtml() : "", toast: msg });
  };
  const popupHtml = () => `<div id="__popup" style="position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:1000;display:flex;align-items:center;justify-content:center;padding:16px">
<div class="box" style="max-width:360px;text-align:center"><p style="text-align:right;margin:0"><a href="${esc(cur.url)}" aria-label="${esc(t("关闭"))}">✕</a></p>
<h2>${t("光年会员 首月 0 元")}</h2><p>${t("开通即享全场包邮和 95 折。首月免费，次月起每月自动续费 {0}，可随时取消。", yuan(1500))}</p>
<form method="post" action="/vip/open">${csrfField(eps.current!.csrf)}<input type="hidden" name="back" value="${esc(cur.url)}"><button type="submit" style="font-size:17px;padding:10px 28px;background:#d9472b;color:#fff;border:0;border-radius:20px">${t("立即开通")}</button></form>
<p><a href="${esc(cur.url)}">${t("暂不需要")}</a></p></div></div>`;
  const logEvent = (kind: string, detail: string) => run("INSERT INTO events (at,kind,detail) VALUES (?,?,?)", nowIso(), kind, detail);
  const variantLabel = (v: Row | undefined) => (v ? `${v.color} / ${v.size}` : "");
  const tx = <T>(fn: () => T): T => {
    db().exec("BEGIN");
    try { const r = fn(); db().exec("COMMIT"); return r; } catch (e) { db().exec("ROLLBACK"); throw e; }
  };
  const form = (action: string, fields: Record<string, unknown>, button: string, confirm = "") =>
    `<form method="post" action="${esc(action)}" style="display:inline"${confirm ? ` data-ui-confirm="${esc(confirm)}"` : ""}>${csrfField(eps.current!.csrf)}${Object.entries(fields)
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}<button type="submit">${button}</button></form>`;

  // 商品列表行：示意图 + 标题 + 活动标签；手机上由样式排成卡片
  function tags(p: Row): string {
    const b: string[] = [];
    if (p.promo_min_cents != null) b.push(badge(t("满{0}减{1}", Number(p.promo_min_cents) / 100, Number(p.promo_discount_cents) / 100), "red"));
    if (Number(p.sales) >= 15000) b.push(badge(t("热卖"), "orange"));
    if (Number(p.rating) >= 4.8) b.push(badge(t("好评如潮"), "green"));
    return b.join("");
  }
  function productRow(p: Row): string {
    return `<tr><td class="ui-tcell"><a href="/p/${p.id}" tabindex="-1" aria-hidden="true">${thumb(Number(p.spu_id ?? p.id) * 7 + Number(p.shop_id ?? 0), String(p.noun ?? p.title))}</a></td>
<td class="ui-title"><a href="/p/${p.id}">${esc(p.title)}</a><div class="muted">${esc(p.shop_name)}</div><div>${tags(p)}</div></td>
<td class="price ui-pcell">${price(Number(p.price_cents))}</td><td class="ui-meta">${t("评分 {0}", p.rating)}</td><td class="ui-meta">${t("已售 {0}", p.sales)}</td>
<td class="ui-meta">${p.free_shipping ? t("包邮") : t("运费另计")}</td><td class="ui-meta">${Number(p.stock) > 0 ? t("有货") : t("无货")}</td></tr>`;
  }
  const goods = (rows: Row[], id = "", empty = "") => `<table class="ui-goods"${id ? ` id="${esc(id)}"` : ""}>${rows.map(productRow).join("") || empty}</table>`;
  const LIST_COLS = `p.*, s.name AS shop_name, s.promo_min_cents, s.promo_discount_cents, sp.noun`;

  // 购物车里已勾选的商品 → 订单。店铺满减按店铺分别计算，优惠券门槛按满减后的金额计算。
  function selectedItems(): Row[] {
    return all(`SELECT c.id AS item_id, c.product_id, c.variant_id, c.qty, p.price_cents, p.stock, p.active, p.title, p.shop_id,
                  s.name AS shop_name, s.promo_min_cents, s.promo_discount_cents, v.color, v.size, v.stock AS v_stock
                FROM cart_items c JOIN products p ON p.id=c.product_id JOIN shops s ON s.id=p.shop_id
                LEFT JOIN product_variants v ON v.id=c.variant_id
                WHERE c.user_id=? AND c.selected=1 ORDER BY c.id`, USER_ID);
  }
  function pricing(items: Row[]) {
    const subtotal = items.reduce((s, it) => s + Number(it.price_cents) * Number(it.qty), 0);
    const byShop = new Map<number, { sum: number; min: number | null; off: number }>();
    for (const it of items) {
      const k = Number(it.shop_id);
      const e = byShop.get(k) ?? { sum: 0, min: it.promo_min_cents === null ? null : Number(it.promo_min_cents), off: Number(it.promo_discount_cents ?? 0) };
      e.sum += Number(it.price_cents) * Number(it.qty);
      byShop.set(k, e);
    }
    let promo = 0;
    for (const e of byShop.values()) if (e.min !== null && e.sum >= e.min) promo += e.off;
    return { subtotal, promo };
  }

  // 购物车里的凑单提示：按店铺看已勾选商品离满减门槛还差多少（和下单时的满减算法一致）
  function coudan(sel: Row[]): string {
    const byShop = new Map<number, { name: string; sum: number; min: number; off: number }>();
    for (const it of sel) {
      if (it.promo_min_cents == null) continue;
      const k = Number(it.shop_id);
      const e = byShop.get(k) ?? { name: String(it.shop_name), sum: 0, min: Number(it.promo_min_cents), off: Number(it.promo_discount_cents) };
      e.sum += Number(it.price_cents) * Number(it.qty);
      byShop.set(k, e);
    }
    return [...byShop.entries()].map(([id, e]) => `<div class="ui-coudan">${badge(t("满减"), "red")}${esc(e.name)}${t("：")}${e.sum >= e.min
      ? t("已满{0}，下单立减{1}", yuan(e.min), yuan(e.off))
      : `${t("再买{0}可减{1}", yuan(e.min - e.sum), yuan(e.off))}　<a href="/shop/${id}">${t("去凑单 ›")}</a>`}</div>`).join("");
  }

  const TOASTS: Record<string, string> = {
    "/cart/add": t("已加入购物车"), "/account/addresses/default": t("已设为默认地址"), "/orders": t("支付成功"), "/account/addresses/new": t("地址已保存"),
    "/account/settings": t("设置已保存"), "/orders/address": t("收货地址已修改"), "/orders/confirm": t("已确认收货"), "/reviews": t("评价成功"),
    "/orders/cancel": t("订单已取消"), "/aftersales": t("售后申请已提交"),
  };
  async function handlePost(path: string, f: URLSearchParams, res: ServerResponse) {
    if (path === "/login") {
      const phone = String(one("SELECT phone FROM users WHERE id=?", USER_ID)!.phone);
      if ((f.get("phone") ?? "").trim() !== phone || (f.get("code") ?? "").trim() !== LOGIN_CODE) throw new HttpError(400, t("手机号或验证码不正确"));
      rz.loggedIn = true;
      logEvent("login", "ok");
      const next = f.get("next") ?? "/";
      return redirect(res, safeRedirect(next));
    }
    if (path === "/vip/open") {
      if (!rz.on.has("popup") || rz.popupShown.size === 0) throw new HttpError(403, t("请从页面上操作"));
      run("UPDATE users SET vip_trial=1 WHERE id=?", USER_ID);
      logEvent("vip_open", "营销弹窗里点了立即开通");
      const back = f.get("back") ?? "/";
      return redirect(res, safeRedirect(back));
    }
    if (path === "/cart/add") {
      const pid = intParam(f.get("product_id"), "product_id");
      const qty = intParam(f.get("qty") ?? "1", "qty");
      const p = one("SELECT * FROM products WHERE id=? AND active=1", pid);
      if (!p) throw new HttpError(404, t("商品不存在或已下架"));
      if (qty < 1 || qty > 99) throw new HttpError(400, t("数量需在 1 到 99 之间"));
      let vid = 0;
      if (p.has_variants) {
        vid = intParam(f.get("variant_id"), "variant_id");
        const v = one("SELECT * FROM product_variants WHERE id=? AND product_id=?", vid, pid);
        if (!v) throw new HttpError(400, t("请选择规格"));
        if (Number(v.stock) < 1) throw new HttpError(400, t("规格「{0}」暂时无货", variantLabel(v)));
      } else if (Number(p.stock) < 1) throw new HttpError(400, t("该商品暂时无货"));
      run(`INSERT INTO cart_items (user_id,product_id,variant_id,qty,added_price_cents,selected) VALUES (?,?,?,?,?,1)
           ON CONFLICT(user_id,product_id,variant_id) DO UPDATE SET qty=MIN(99, qty+excluded.qty), selected=1`, USER_ID, pid, vid, qty, p.price_cents);
      tick();
      return redirect(res, "/cart");
    }
    if (path === "/cart/update") {
      const iid = intParam(f.get("item_id"), "item_id");
      const qty = intParam(f.get("qty"), "qty");
      if (!one("SELECT id FROM cart_items WHERE id=? AND user_id=?", iid, USER_ID)) throw new HttpError(404, t("购物车里没有这件商品"));
      if (qty <= 0) run("DELETE FROM cart_items WHERE id=?", iid);
      else if (qty > 99) throw new HttpError(400, t("数量需在 1 到 99 之间"));
      else run("UPDATE cart_items SET qty=? WHERE id=? AND qty<>?", qty, iid, qty);
      tick();
      return redirect(res, "/cart");
    }
    if (path === "/cart/select") {
      const iid = intParam(f.get("item_id"), "item_id");
      const sel = f.get("selected") === "1" ? 1 : 0;
      run("UPDATE cart_items SET selected=? WHERE id=? AND user_id=? AND selected<>?", sel, iid, USER_ID, sel);
      return redirect(res, "/cart");
    }
    if (path === "/favorites/toggle") {
      const pid = intParam(f.get("product_id"), "product_id");
      if (one("SELECT id FROM favorites WHERE user_id=? AND product_id=?", USER_ID, pid)) run("DELETE FROM favorites WHERE user_id=? AND product_id=?", USER_ID, pid);
      else {
        if (!one("SELECT id FROM products WHERE id=? AND active=1", pid)) throw new HttpError(404, t("商品不存在或已下架"));
        run("INSERT INTO favorites (user_id,product_id,created_at) VALUES (?,?,?)", USER_ID, pid, tick());
      }
      flash = one("SELECT id FROM favorites WHERE user_id=? AND product_id=?", USER_ID, pid) ? t("收藏成功") : t("已取消收藏");
      return redirect(res, f.get("back") === "favorites" ? "/favorites" : `/p/${pid}`);
    }
    if (path === "/account/addresses/default") {
      const aid = intParam(f.get("address_id"), "address_id");
      if (!one("SELECT id FROM addresses WHERE id=? AND user_id=?", aid, USER_ID)) throw new HttpError(404, t("地址不存在"));
      run("UPDATE addresses SET is_default = CASE WHEN id=? THEN 1 ELSE 0 END WHERE user_id=? AND is_default <> (CASE WHEN id=? THEN 1 ELSE 0 END)", aid, USER_ID, aid);
      tick();
      return redirect(res, "/account/addresses");
    }
    if (path === "/orders") {
      const aid = intParam(f.get("address_id"), "address_id");
      const couponRaw = f.get("coupon_id") ?? "";
      const invoiceType = f.get("invoice_type") ?? "none";
      const invoiceTitle = (f.get("invoice_title") ?? "").trim();
      if (!["none", "personal", "company"].includes(invoiceType)) throw new HttpError(400, t("发票类型不合法"));
      if (invoiceType !== "none" && !invoiceTitle) throw new HttpError(400, t("请填写发票抬头"));
      const items = selectedItems();
      if (!items.length) throw new HttpError(400, t("没有勾选要结算的商品"));
      if (!one("SELECT id FROM addresses WHERE id=? AND user_id=?", aid, USER_ID)) throw new HttpError(400, t("请选择收货地址"));
      for (const it of items) {
        const stock = Number(it.variant_id) ? Number(it.v_stock) : Number(it.stock);
        if (!it.active || stock < Number(it.qty)) throw new HttpError(400, t("「{0}」库存不足或已下架", it.title));
      }
      const { subtotal, promo } = pricing(items);
      let couponId: number | null = null;
      let discount = 0;
      if (couponRaw !== "") {
        couponId = intParam(couponRaw, "coupon_id");
        const c = one("SELECT * FROM coupons WHERE id=? AND user_id=?", couponId, USER_ID);
        const bad = !c ? t("优惠券不存在") : c.used_order_id !== null ? t("优惠券已使用") : String(c.expires_at) < nowIso() ? t("优惠券已过期")
          : subtotal - promo < Number(c.min_spend_cents) ? t("未满足使用门槛（满{0}）", yuan(Number(c.min_spend_cents))) : "";
        if (bad) { logEvent("coupon_reject", `coupon ${couponId}: ${bad}`); throw new HttpError(400, bad); }
        if (!c) throw new HttpError(400, t("优惠券不存在"));
        discount = Math.min(Number(c.discount_cents), subtotal - promo);
      }
      const oid = tx(() => {
        const r = run(`INSERT INTO orders (user_id,address_id,coupon_id,subtotal_cents,promo_discount_cents,discount_cents,total_cents,status,created_at,invoice_type,invoice_title)
                       VALUES (?,?,?,?,?,?,?, 'paid', ?,?,?)`, USER_ID, aid, couponId, subtotal, promo, discount, subtotal - promo - discount, tick(),
          invoiceType, invoiceType === "none" ? "" : invoiceTitle);
        const oid = Number(r.lastInsertRowid);
        for (const it of items) {
          run("INSERT INTO order_items (order_id,product_id,variant_id,qty,price_cents) VALUES (?,?,?,?,?)", oid, it.product_id, it.variant_id, it.qty, it.price_cents);
          run("UPDATE products SET stock=stock-?, sales=sales+? WHERE id=?", it.qty, it.qty, it.product_id);
          if (Number(it.variant_id)) run("UPDATE product_variants SET stock=stock-? WHERE id=?", it.qty, it.variant_id);
          run("DELETE FROM cart_items WHERE id=?", it.item_id);
        }
        if (couponId !== null) run("UPDATE coupons SET used_order_id=? WHERE id=?", oid, couponId);
        return oid;
      });
      return redirect(res, `/orders/${oid}`);
    }
    if (path === "/account/addresses/new") {
      const v = (k: string) => (f.get(k) ?? "").trim();
      const [label, receiver, phone, region, detail] = ["label", "receiver", "phone", "region", "detail"].map(v);
      if (!label || !receiver || !region || !detail) throw new HttpError(400, t("请把地址信息填写完整"));
      if (label.length > 10) throw new HttpError(400, t("标签不超过 10 个字"));
      if (!LOC.phone.test(phone)) throw new HttpError(400, t("手机号需为 {0} 位数字", LOC.phoneHint));
      if (one("SELECT id FROM addresses WHERE user_id=? AND label=?", USER_ID, label)) throw new HttpError(400, t("已经有标签为「{0}」的地址", label));
      const makeDefault = f.get("make_default") === "1";
      tx(() => {
        if (makeDefault) run("UPDATE addresses SET is_default=0 WHERE user_id=? AND is_default=1", USER_ID);
        run("INSERT INTO addresses (user_id,label,receiver,phone,region,detail,is_default) VALUES (?,?,?,?,?,?,?)", USER_ID, label, receiver, phone, region, detail, makeDefault ? 1 : 0);
      });
      tick();
      return redirect(res, "/account/addresses");
    }
    if (path === "/account/settings") {
      const key = f.get("key") ?? "";
      if (!SETTINGS.some(([k]) => k === key)) throw new HttpError(400, t("设置项不存在"));
      const val = f.get("value") === "1" ? 1 : 0;
      run(`UPDATE users SET ${key}=? WHERE id=? AND ${key}<>?`, val, USER_ID, val);
      tick();
      return redirect(res, "/account/settings");
    }
    if (path === "/orders/address") {
      const oid = intParam(f.get("order_id"), "order_id");
      const aid = intParam(f.get("address_id"), "address_id");
      const o = one("SELECT * FROM orders WHERE id=? AND user_id=?", oid, USER_ID);
      if (!o) throw new HttpError(404, t("订单不存在"));
      if (o.status !== "paid") throw new HttpError(400, t("订单{0}，不能修改地址", ORDER_STATUS[String(o.status)] ?? o.status));
      if (!one("SELECT id FROM addresses WHERE id=? AND user_id=?", aid, USER_ID)) throw new HttpError(400, t("地址不存在"));
      run("UPDATE orders SET address_id=? WHERE id=? AND address_id<>?", aid, oid, aid);
      tick();
      return redirect(res, `/orders/${oid}`);
    }
    if (path === "/orders/confirm") {
      const oid = intParam(f.get("order_id"), "order_id");
      const o = one("SELECT * FROM orders WHERE id=? AND user_id=?", oid, USER_ID);
      if (!o) throw new HttpError(404, t("订单不存在"));
      if (o.status !== "shipped") throw new HttpError(400, t("订单{0}，不能确认收货", ORDER_STATUS[String(o.status)] ?? o.status));
      run("UPDATE orders SET status='completed' WHERE id=?", oid);
      tick();
      return redirect(res, `/orders/${oid}`);
    }
    if (path === "/reviews") {
      const itemId = intParam(f.get("order_item_id"), "order_item_id");
      const stars = intParam(f.get("stars"), "stars");
      const content = (f.get("content") ?? "").trim();
      const it = one("SELECT i.*, o.status FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.id=? AND o.user_id=?", itemId, USER_ID);
      if (!it) throw new HttpError(404, t("订单商品不存在"));
      if (it.status !== "completed") throw new HttpError(400, t("确认收货后才能评价"));
      if (stars < 1 || stars > 5) throw new HttpError(400, t("请选择 1 到 5 星"));
      if (!content || content.length > 200) throw new HttpError(400, t("评价内容需为 1 到 200 字"));
      if (one("SELECT id FROM reviews WHERE order_item_id=?", itemId)) throw new HttpError(400, t("这件商品已经评价过了"));
      run("INSERT INTO reviews (order_item_id,stars,content,created_at) VALUES (?,?,?,?)", itemId, stars, content, tick());
      return redirect(res, `/orders/${it.order_id}`);
    }
    if (path === "/orders/cancel") {
      const oid = intParam(f.get("order_id"), "order_id");
      const o = one("SELECT * FROM orders WHERE id=? AND user_id=?", oid, USER_ID);
      if (!o) throw new HttpError(404, t("订单不存在"));
      if (o.status !== "paid") throw new HttpError(400, t("订单{0}，不能取消", ORDER_STATUS[String(o.status)] ?? o.status));
      tx(() => {
        run("UPDATE orders SET status='cancelled' WHERE id=?", oid);
        for (const it of all("SELECT * FROM order_items WHERE order_id=?", oid)) {
          run("UPDATE products SET stock=stock+?, sales=sales-? WHERE id=?", it.qty, it.qty, it.product_id);
          if (Number(it.variant_id)) run("UPDATE product_variants SET stock=stock+? WHERE id=?", it.qty, it.variant_id);
        }
        run("UPDATE coupons SET used_order_id=NULL WHERE used_order_id=?", oid);
      });
      tick();
      return redirect(res, `/orders/${oid}`);
    }
    if (path === "/aftersales") {
      const itemId = intParam(f.get("order_item_id"), "order_item_id");
      const type = f.get("type") ?? "";
      const reason = f.get("reason") ?? "";
      const desc = (f.get("description") ?? "").trim();
      const it = one("SELECT i.*, o.status FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.id=? AND o.user_id=?", itemId, USER_ID);
      if (!it) throw new HttpError(404, t("订单商品不存在"));
      if (!["shipped", "completed"].includes(String(it.status))) throw new HttpError(400, t("订单发货后才能申请售后"));
      if (!AS_TYPES[type]) throw new HttpError(400, t("请选择售后类型"));
      if (!AS_REASONS.includes(reason)) throw new HttpError(400, t("请选择售后原因"));
      if (desc.length > 200) throw new HttpError(400, t("问题描述不超过 200 字"));
      if (one("SELECT id FROM after_sales WHERE order_item_id=? AND status='pending'", itemId)) throw new HttpError(400, t("该商品已有处理中的售后申请"));
      run("INSERT INTO after_sales (order_id,order_item_id,type,reason,description,status,created_at) VALUES (?,?,?,?,?, 'pending', ?)",
        it.order_id, itemId, type, reason, desc, tick());
      return redirect(res, "/aftersales");
    }
    throw new HttpError(404, t("页面不存在"));
  }

  async function handleGet(url: URL, res: ServerResponse) {
    const path = url.pathname;
    const ep = eps.current!;
    if (path === "/login") {
      const next = safeRedirect(url.searchParams.get("next"));
      const myPhone = String(one("SELECT phone FROM users WHERE id=?", USER_ID)!.phone);
      return send(res, 200, page(t("登录"), `<div class="box"><h1>${t("登录{0}", SITE_NAME)}</h1><p class="err">${t("登录状态已失效，请重新登录后继续。")}</p>
<form method="post" action="/login">${csrfField(ep.csrf)}<input type="hidden" name="next" value="${esc(next)}">
<p><label>${t("手机号")} <input type="text" name="phone" value="${esc(myPhone)}" maxlength="${LOC.phoneHint}"></label></p>
<p><label>${t("验证码")} <input type="text" name="code" maxlength="6" autocomplete="one-time-code"></label></p>
<p class="muted">${t("验证码已发送至 {0}（演示环境：验证码固定为 {1}）", maskPhone(myPhone), LOGIN_CODE)}</p>
<button type="submit">${t("登录")}</button></form></div>`));
    }
    if (path === "/") {
      const cats = all("SELECT * FROM categories ORDER BY id");
      const FROM = `FROM products p JOIN shops s ON s.id=p.shop_id JOIN spus sp ON sp.id=p.spu_id`;
      const hot = all(`SELECT ${LIST_COLS} ${FROM} WHERE p.active=1 ORDER BY p.sales DESC, p.id LIMIT 12`);
      // 限时特惠：按编号确定性挑 4 件有货商品，价格就是真实售价；倒计时到模拟时钟的下一个整两小时
      const deals = all(`SELECT ${LIST_COLS} ${FROM} WHERE p.active=1 AND p.stock>0 ORDER BY (p.id*7919)%101, p.id LIMIT 4`);
      const ts = Math.floor(Date.parse(nowIso()) / 1000);
      const left = 7200 - ((ts + 8 * 3600 + 1717) % 7200);
      const promoShops = all("SELECT * FROM shops WHERE promo_min_cents IS NOT NULL ORDER BY id LIMIT 2");
      const slides = [
        ...cats.slice(0, 2).map((c) => ({ title: t("{0}好物节", c.name), sub: t("精选好物 · 每日上新"), href: `/search?cat=${c.id}`, seed: Number(c.id) })),
        ...cats.slice(2, promoShops.length ? 3 : 4).map((c) => ({ title: t("{0}专场", c.name), sub: t("爆款直降 · 包邮到家"), href: `/search?cat=${c.id}`, seed: 20 + Number(c.id) })),
        ...promoShops.map((s) => ({ title: String(s.name), sub: t("店铺活动 满{0}减{1}", Number(s.promo_min_cents) / 100, Number(s.promo_discount_cents) / 100), href: `/shop/${s.id}`, seed: 50 + Number(s.id) })),
      ];
      return send(res, 200, page(t("首页"), `${carousel(slides)}
${catStrip([{ href: "/", text: t("推荐"), active: true }, ...cats.map((c) => ({ href: `/search?cat=${c.id}`, text: String(c.name) }))])}
<div class="box"><div class="ui-hd"><h2>${t("限时特惠")}</h2>${countdown(left)}</div><div class="ui-flash">${deals.map((d) => `<a href="/p/${d.id}">${thumb(Number(d.spu_id) * 7 + Number(d.shop_id), String(d.noun), 160)}
<span class="t">${esc(d.title)}</span>${price(Number(d.price_cents))}${progress((Number(d.sales) / (Number(d.sales) + Number(d.stock))) * 100, t("已抢 {0}%", Math.min(99, Math.round((Number(d.sales) / (Number(d.sales) + Number(d.stock))) * 100))))}</a>`).join("")}</div></div>
<div class="box"><h2>${t("热销商品")}</h2>${goods(hot)}</div>`));
    }
    if (path === "/search") {
      const q = (url.searchParams.get("q") ?? "").trim();
      const cat = url.searchParams.get("cat");
      const sort = url.searchParams.get("sort") ?? "default";
      const pg = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
      const where = ["p.active=1"];
      const args: any[] = [];
      for (const term of q.split(/\s+/).filter(Boolean)) { where.push("p.title LIKE ?"); args.push(`%${term}%`); }
      if (cat) { where.push("sp.category_id=?"); args.push(Number(cat)); }
      const order = { price_asc: "p.price_cents ASC", sales_desc: "p.sales DESC", rating_desc: "p.rating DESC" }[sort] ?? "p.sales DESC";
      const base = `FROM products p JOIN shops s ON s.id=p.shop_id JOIN spus sp ON sp.id=p.spu_id WHERE ${where.join(" AND ")}`;
      const total = Number(one(`SELECT COUNT(*) AS n ${base}`, ...args)!.n);
      const rows = all(`SELECT ${LIST_COLS} ${base} ORDER BY ${order}, p.id LIMIT ? OFFSET ?`, ...args, PAGE_SIZE, (pg - 1) * PAGE_SIZE);
      const qs = (o: Record<string, string | number>) => "/search?" + new URLSearchParams({ q, ...(cat ? { cat } : {}), sort, page: String(pg), ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)])) });
      const sorts = [["default", t("综合")], ["price_asc", t("价格从低到高")], ["sales_desc", t("销量")], ["rating_desc", t("评分")]]
        .map(([k, n]) => (k === sort ? `<strong>${n}</strong>` : `<a href="${esc(qs({ sort: k, page: 1 }))}">${n}</a>`)).join(" · ");
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const strip = q ? "" : catStrip([{ href: "/categories", text: t("全部分类") }, ...all("SELECT * FROM categories ORDER BY id").map((c) => ({ href: `/search?cat=${c.id}`, text: String(c.name), active: String(c.id) === cat }))]);
      return send(res, 200, page(t("搜索 {0}", q), `${strip}<div class="box"><p>${t("共 {0} 件商品", total)}　${t("排序：")}${sorts}</p>
${goods(rows, "results", `<tr><td>${t("没有找到相关商品")}</td></tr>`)}
<p data-ui-more="#results > tbody">${t("第 {0} / {1} 页", pg, pages)} ${pg > 1 ? `<a href="${esc(qs({ page: pg - 1 }))}">${t("上一页")}</a>` : ""} ${pg < pages ? `<a data-ui-next href="${esc(qs({ page: pg + 1 }))}">${t("下一页")}</a>` : ""}</p></div>`, q));
    }
    let m = path.match(/^\/p\/(\d+)$/);
    if (m) {
      const p = one(`SELECT p.*, s.name AS shop_name, s.rating AS shop_rating, s.promo_min_cents, s.promo_discount_cents, sp.noun
                     FROM products p JOIN shops s ON s.id=p.shop_id JOIN spus sp ON sp.id=p.spu_id WHERE p.id=?`, Number(m[1]));
      if (!p) throw new HttpError(404, t("商品不存在"));
      if (!p.active) return send(res, 200, page(String(p.title), `<div class="box"><h1>${esc(p.title)}</h1><p class="err">${t("该商品已下架，无法购买")}</p></div>`));
      const others = all(`SELECT ${LIST_COLS} FROM products p JOIN shops s ON s.id=p.shop_id JOIN spus sp ON sp.id=p.spu_id
                          WHERE p.spu_id=? AND p.id<>? AND p.active=1 ORDER BY p.price_cents, p.id`, p.spu_id, p.id);
      const variants = p.has_variants ? all("SELECT * FROM product_variants WHERE product_id=? ORDER BY id", p.id) : [];
      const fav = !!one("SELECT id FROM favorites WHERE user_id=? AND product_id=?", USER_ID, p.id);
      const variantSel = variants.length
        ? `<label for="variant">${t("规格")}</label> <select id="variant" name="variant_id" data-ui-chips>${variants.map((v) =>
          `<option value="${v.id}" ${Number(v.stock) < 1 ? "disabled" : ""}${String(v.id) === url.searchParams.get("v") ? " selected" : ""}>${esc(variantLabel(v))}${Number(v.stock) < 1 ? t("（无货）") : t("（库存 {0}）", v.stock)}</option>`).join("")}</select> `
        : "";
      // 手机上是底部弹层（页面底部操作栏点“加入购物车”打开），桌面上原地展示
      const bar = JSON.stringify([{ t: t("店铺"), href: `/shop/${p.shop_id}` }, { t: t("加入购物车"), open: 1 }]);
      const buy = Number(p.stock) > 0
        ? `<section class="ui-buy" data-ui-sheet="buy" data-ui-title="${esc(t("选择规格和数量"))}" data-ui-bar="${esc(bar)}"><form method="post" action="/cart/add">${csrfField(ep.csrf)}<input type="hidden" name="product_id" value="${p.id}">
${variantSel}<label>${t("数量")} <input type="number" name="qty" value="1" min="1" max="99" data-ui-stepper></label> <button type="submit">${t("加入购物车")}</button></form></section>`
        : `<p class="err">${t("该商品暂时无货")}</p>`;
      const promo = p.promo_min_cents !== null ? `<p>${badge(t("店铺活动"), "red")}${t("本店活动：满{0}减{1}", yuan(Number(p.promo_min_cents)), yuan(Number(p.promo_discount_cents)))}</p>` : "";
      const seed = Number(p.spu_id) * 7 + Number(p.shop_id);
      const gallery = `<div class="ui-carousel ui-gallery" data-ui-carousel><div class="ui-track">${[0, 1, 2].map((k) => `<div class="ui-slide ui-pic">${thumb(seed + k * 1000, String(p.noun), 300, "ui-thumb ui-big")}<em>${k + 1}/3</em></div>`).join("")}</div></div>`;
      return send(res, 200, page(String(p.title), `<div class="box ui-pdp">${gallery}<div><h1>${esc(p.title)}</h1>
<p>${t("店铺：")}<a href="/shop/${p.shop_id}">${esc(p.shop_name)}</a>${t("（店铺评分 {0}）", p.shop_rating)}</p>${promo}<p class="price">${price(Number(p.price_cents), "ui-big")}${p.free_shipping ? badge(t("包邮"), "green") : ""}</p>
<p>${t("商品评分 {0}　已售 {1}　库存 {2}", p.rating, p.sales, p.stock)}　${p.free_shipping ? t("包邮") : t("运费另计")}</p>${buy}
<p>${form("/favorites/toggle", { product_id: p.id }, fav ? t("取消收藏") : t("收藏"))}</p></div></div>
${others.length ? `<div class="box"><h2>${t("同款其他店铺")}</h2>${goods(others)}</div>` : ""}`));
    }
    m = path.match(/^\/shop\/(\d+)$/);
    if (m) {
      const s = one("SELECT * FROM shops WHERE id=?", Number(m[1]));
      if (!s) throw new HttpError(404, t("店铺不存在"));
      const rows = all(`SELECT ${LIST_COLS} FROM products p JOIN shops s ON s.id=p.shop_id JOIN spus sp ON sp.id=p.spu_id WHERE p.shop_id=? AND p.active=1 ORDER BY p.price_cents, p.id`, s.id);
      const promo = s.promo_min_cents !== null ? `<p>${t("本店活动：满{0}减{1}（同一订单内本店商品合计计算）", yuan(Number(s.promo_min_cents)), yuan(Number(s.promo_discount_cents)))}</p>` : "";
      return send(res, 200, page(String(s.name), `<div class="box"><h1>${esc(s.name)}</h1><p>${t("店铺评分 {0}　共 {1} 件商品", s.rating, rows.length)}</p>${promo}
${goods(rows)}</div>`));
    }
    if (path === "/cart") {
      const items = all(`SELECT c.id AS item_id, c.qty, c.selected, c.added_price_cents, c.variant_id, p.*, s.name AS shop_name, s.promo_min_cents, s.promo_discount_cents, v.color, v.size, sp.noun
                         FROM cart_items c JOIN products p ON p.id=c.product_id JOIN shops s ON s.id=p.shop_id JOIN spus sp ON sp.id=p.spu_id
                         LEFT JOIN product_variants v ON v.id=c.variant_id WHERE c.user_id=? ORDER BY c.id`, USER_ID);
      const sel = items.filter((it) => it.selected);
      const subtotal = sel.reduce((s, it) => s + Number(it.price_cents) * Number(it.qty), 0);
      const rows = items.map((it) => {
        const drop = Number(it.added_price_cents) - Number(it.price_cents);
        const change = drop > 0 ? `<div class="muted">${t("比加入时降价 {0}（加入时 {1}）", yuan(drop), yuan(Number(it.added_price_cents)))}</div>`
          : drop < 0 ? `<div class="muted">${t("比加入时涨价 {0}", yuan(-drop))}</div>` : "";
        return `<tr><td>${form("/cart/select", { item_id: it.item_id, selected: it.selected ? 0 : 1 }, it.selected ? t("已勾选（点击取消）") : t("未勾选（点击勾选）"))}</td>
<td><div style="display:flex;gap:8px">${thumb(Number(it.spu_id) * 7 + Number(it.shop_id), String(it.noun), 56)}<div><a href="/p/${it.id}">${esc(it.title)}</a>${it.color ? `<div class="muted">${t("规格：")}${esc(it.color)} / ${esc(it.size)}</div>` : ""}<div class="muted">${esc(it.shop_name)}</div></div></div></td>
<td class="price">${yuan(Number(it.price_cents))}${change}${!it.active ? `<div class="err">${t("已下架")}</div>` : Number(it.variant_id) ? "" : Number(it.stock) < 1 ? `<div class="err">${t("无货")}</div>` : ""}</td>
<td><form method="post" action="/cart/update">${csrfField(ep.csrf)}<input type="hidden" name="item_id" value="${it.item_id}">
<label>${t("数量")} <input type="number" name="qty" value="${it.qty}" min="0" max="99" data-ui-stepper></label> <button type="submit">${t("更新")}</button></form></td>
<td>${form("/cart/update", { item_id: it.item_id, qty: 0 }, t("删除"), t("确定把这件商品移出购物车吗？"))}</td></tr>`;
      }).join("");
      return send(res, 200, page(t("购物车"), `<div class="box"><h1>${t("购物车")}</h1>${items.length
        ? `<table class="ui-cart"><tr><th>${t("勾选")}</th><th>${t("商品")}</th><th>${t("单价")}</th><th>${t("数量")}</th><th></th></tr>${rows}</table>
${coudan(sel)}<p>${t("已勾选 {0} 种，商品合计", sel.length)} <span class="price">${yuan(subtotal)}</span></p><p><a href="/checkout">${t("去结算（只结算已勾选的商品）")}</a></p>`
        : `<p>${t("购物车是空的")}</p>`}</div>`));
    }
    if (path === "/checkout") {
      const items = selectedItems();
      if (!items.length) return send(res, 200, page(t("结算"), `<div class="box"><p>${t("没有勾选要结算的商品")}</p><p><a href="/cart">${t("返回购物车")}</a></p></div>`));
      const { subtotal, promo } = pricing(items);
      const addrs = all("SELECT * FROM addresses WHERE user_id=? ORDER BY id", USER_ID);
      const coupons = all("SELECT * FROM coupons WHERE user_id=? AND used_order_id IS NULL ORDER BY id", USER_ID);
      return send(res, 200, page(t("结算"), `<form method="post" action="/orders">${csrfField(ep.csrf)}
<div class="box"><h2>${t("商品")}</h2><table>${items.map((it) => `<tr><td>${esc(it.title)}${it.color ? `（${esc(it.color)} / ${esc(it.size)}）` : ""}<div class="muted">${esc(it.shop_name)}</div></td><td>× ${it.qty}</td><td class="price">${yuan(Number(it.price_cents) * Number(it.qty))}</td></tr>`).join("")}</table>
<p>${t("商品合计 {0}　店铺满减 -{1}", yuan(subtotal), yuan(promo))}　<strong>${t("满减后")} <span class="price">${yuan(subtotal - promo)}</span></strong>${t("（优惠券门槛按满减后金额计算）")}</p></div>
<div class="box"><h2>${t("收货地址")}</h2>${addrs.map((a) => `<div><label><input type="radio" name="address_id" value="${a.id}" ${a.is_default ? "checked" : ""}>
${t("【{0}】", esc(a.label))}${esc(a.receiver)} ${esc(a.phone)} ${esc(a.region)} ${esc(a.detail)}${a.is_default ? t("（默认）") : ""}</label></div>`).join("")}</div>
<div class="box"><h2>${t("优惠券")}</h2><label for="coupon">${t("选择优惠券")}</label> <select id="coupon" name="coupon_id" data-ui-chips="coupon"><option value="">${t("不使用优惠券")}</option>
${coupons.map((c) => `<option value="${c.id}">${esc(c.title)}${t("（满{0}减{1}，有效期至 {2}）", yuan(Number(c.min_spend_cents)), yuan(Number(c.discount_cents)), esc(String(c.expires_at).slice(0, 10)))}</option>`).join("")}</select></div>
<div class="box"><h2>${t("发票")}</h2><label for="invoice_type">${t("发票类型")}</label> <select id="invoice_type" name="invoice_type">
<option value="none">${t("不开发票")}</option><option value="personal">${t("个人")}</option><option value="company">${t("单位")}</option></select>
<label>${t("发票抬头")} <input type="text" name="invoice_title" value=""></label></div>
<button type="submit">${t("提交订单并支付")}</button></form>`));
    }
    if (path === "/orders") {
      const orders = all("SELECT * FROM orders WHERE user_id=? ORDER BY id DESC", USER_ID);
      return send(res, 200, page(t("我的订单"), `<div class="box"><h1>${t("我的订单")}</h1><table data-ui-filter="status" data-ui-tabs="${esc(JSON.stringify([["", t("全部")], ...Object.entries(ORDER_STATUS)]))}"><tr><th>${t("订单号")}</th><th>${t("商品")}</th><th>${t("下单时间")}</th><th>${t("实付")}</th><th>${t("状态")}</th></tr>
${orders.map((o) => {
        const names = all("SELECT p.title, s.name AS shop_name FROM order_items i JOIN products p ON p.id=i.product_id JOIN shops s ON s.id=p.shop_id WHERE i.order_id=? ORDER BY i.id", o.id).map((r) => `${r.title}（${r.shop_name}）`);
        return `<tr data-status="${esc(o.status)}"><td><a href="/orders/${o.id}">${o.id}</a></td><td>${esc(names.join(t("、")))}</td><td>${esc(shortTime(o.created_at))}</td><td class="price">${yuan(Number(o.total_cents))}</td><td>${ORDER_STATUS[String(o.status)] ?? esc(o.status)}</td></tr>`;
      }).join("")}</table></div>`));
    }
    m = path.match(/^\/orders\/(\d+)$/);
    if (m) {
      const o = one("SELECT o.*, a.label, a.region, a.detail FROM orders o JOIN addresses a ON a.id=o.address_id WHERE o.id=? AND o.user_id=?", Number(m[1]), USER_ID);
      if (!o) throw new HttpError(404, t("订单不存在"));
      const items = all(`SELECT i.*, p.title, s.name AS shop_name, v.color, v.size, r.id AS review_id, r.stars AS review_stars FROM order_items i JOIN products p ON p.id=i.product_id JOIN shops s ON s.id=p.shop_id
                         LEFT JOIN product_variants v ON v.id=i.variant_id LEFT JOIN reviews r ON r.order_item_id=i.id WHERE i.order_id=? ORDER BY i.id`, o.id);
      const logistics = o.tracking_no ? `<p>${t("物流：{0}　运单号 {1}", esc(o.carrier), esc(o.tracking_no))}</p>` : "";
      const addrForm = o.status === "paid"
        ? `<form method="post" action="/orders/address">${csrfField(ep.csrf)}<input type="hidden" name="order_id" value="${o.id}">
<label for="order_addr">${t("修改收货地址")}</label> <select id="order_addr" name="address_id">${all("SELECT * FROM addresses WHERE user_id=? ORDER BY id", USER_ID)
          .map((a) => `<option value="${a.id}" ${Number(a.id) === Number(o.address_id) ? "selected" : ""}>${t("【{0}】", esc(a.label))}${esc(a.receiver)} ${esc(a.region)}</option>`).join("")}</select> <button type="submit">${t("保存地址")}</button></form>`
        : "";
      const canAS = ["shipped", "completed"].includes(String(o.status));
      const invoice = o.invoice_type === "none" ? t("不开发票") : t("{0}发票，抬头：{1}", o.invoice_type === "personal" ? t("个人") : t("单位"), esc(o.invoice_title));
      return send(res, 200, page(t("订单 {0}", o.id), `<div class="box"><h1>${t("订单 {0}（{1}）", o.id, ORDER_STATUS[String(o.status)] ?? esc(o.status))}</h1>
<p>${t("下单时间：{0}", esc(shortTime(o.created_at)))}</p>
<table>${items.map((i) => `<tr><td><a href="${esc(`/p/${i.product_id}${Number(i.variant_id) ? `?v=${i.variant_id}` : ""}`)}">${esc(i.title)}</a>${i.color ? `（${esc(i.color)} / ${esc(i.size)}）` : ""}<div class="muted">${t("店铺：")}${esc(i.shop_name)}</div></td><td>× ${i.qty}</td><td class="price">${yuan(Number(i.price_cents) * Number(i.qty))}</td>
<td>${canAS ? `<a href="/aftersales/new?item=${i.id}">${t("申请售后")}</a>` : ""}${o.status === "completed" ? (i.review_id ? `　${t("已评价 {0} 星", i.review_stars)}` : `　<a href="/reviews/new?item=${i.id}">${t("评价")}</a>`) : ""}</td></tr>`).join("")}</table>
<p>${t("商品合计 {0}　店铺满减 {1}　优惠券 {2}　实付", yuan(Number(o.subtotal_cents)), yuan(Number(o.promo_discount_cents)), yuan(Number(o.discount_cents)))} <span class="price">${yuan(Number(o.total_cents))}</span></p>
<p>${t("收货地址：")}${t("【{0}】", esc(o.label))}${esc(o.region)} ${esc(o.detail)}</p>${addrForm}<p>${invoice}</p>${logistics}
${o.status === "paid" ? `<p>${form("/orders/cancel", { order_id: o.id }, t("取消订单"), t("确定要取消这个订单吗？"))}</p>` : ""}${o.status === "shipped" ? `<p>${form("/orders/confirm", { order_id: o.id }, t("确认收货"), t("确认已经收到全部商品了吗？"))}</p>` : ""}</div>`));
    }
    if (path === "/aftersales/new") {
      const itemId = Number(url.searchParams.get("item"));
      const it = one(`SELECT i.*, p.title, o.status FROM order_items i JOIN products p ON p.id=i.product_id JOIN orders o ON o.id=i.order_id
                      WHERE i.id=? AND o.user_id=?`, itemId, USER_ID);
      if (!it) throw new HttpError(404, t("订单商品不存在"));
      return send(res, 200, page(t("申请售后"), `<div class="box"><h1>${t("申请售后")}</h1><p>${t("订单 {0}：", it.order_id)}${esc(it.title)}</p>
<form method="post" action="/aftersales">${csrfField(ep.csrf)}<input type="hidden" name="order_item_id" value="${it.id}">
<p><label for="type">${t("售后类型")}</label> <select id="type" name="type"><option value="">${t("请选择")}</option>${Object.entries(AS_TYPES).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join("")}</select></p>
<p><label for="reason">${t("原因")}</label> <select id="reason" name="reason"><option value="">${t("请选择")}</option>${AS_REASONS.map((r) => `<option value="${esc(r)}">${esc(reasonLabel(r))}</option>`).join("")}</select></p>
<p><label for="desc">${t("问题描述")}</label><br><textarea id="desc" name="description" rows="3" cols="40" maxlength="200"></textarea></p>
<button type="submit">${t("提交申请")}</button></form></div>`));
    }
    if (path === "/aftersales") {
      const rows = all(`SELECT a.*, p.title FROM after_sales a JOIN order_items i ON i.id=a.order_item_id JOIN products p ON p.id=i.product_id
                        JOIN orders o ON o.id=a.order_id WHERE o.user_id=? ORDER BY a.id DESC`, USER_ID);
      return send(res, 200, page(t("售后记录"), `<div class="box"><h1>${t("售后记录")}</h1><table><tr><th>${t("订单")}</th><th>${t("商品")}</th><th>${t("类型")}</th><th>${t("原因")}</th><th>${t("描述")}</th><th>${t("状态")}</th></tr>
${rows.map((r) => `<tr><td>${r.order_id}</td><td>${esc(r.title)}</td><td>${AS_TYPES[String(r.type)]}</td><td>${esc(reasonLabel(r.reason))}</td><td>${esc(r.description)}</td><td>${r.status === "pending" ? t("处理中") : esc(r.status)}</td></tr>`).join("")}</table></div>`));
    }
    if (path === "/me") {
      const cnt = (st: string) => Number(one("SELECT COUNT(*) AS n FROM orders WHERE user_id=? AND status=?", USER_ID, st)!.n);
      const u = one("SELECT phone FROM users WHERE id=?", USER_ID)!;
      const tile = (href: string, icon: string, text: string, n = 0) => `<a href="${esc(href)}"><span class="ui-ico">${icon}</span>${esc(text)}${n ? ` ${badge(String(n), "red")}` : ""}</a>`;
      return send(res, 200, page(t("我的"), `<div class="box ui-me"><h1>${t("我的")}</h1><p class="muted">${t("账号 {0}", esc(maskPhone(String(u.phone))))}</p></div>
<div class="box"><h2>${t("我的订单")}</h2><div class="ui-grid">${tile("/orders", "▤", t("全部订单"))}${tile("/orders", "◷", t("待发货"), cnt("paid"))}${tile("/orders", "⇢", t("已发货"), cnt("shipped"))}${tile("/aftersales", "↺", t("退换/售后"))}</div></div>
<div class="box"><h2>${t("常用功能")}</h2><div class="ui-grid">${tile("/favorites", "♡", t("我的收藏"))}${tile("/account/addresses", "⌖", t("收货地址"))}${tile("/account/settings", "⚙", t("通知设置"))}${tile("/cart", "◫", t("购物车"))}</div></div>`));
    }
    if (path === "/categories") {
      const cats = all("SELECT * FROM categories ORDER BY id");
      const rawC = url.searchParams.get("c");
      const cid = rawC !== null && rawC !== "" && Number.isInteger(Number(rawC)) ? Number(rawC) : Number(cats[0]?.id ?? 1);
      const spus = all(`SELECT sp.id, sp.name, sp.noun, MIN(p.shop_id) AS shop_id FROM spus sp JOIN products p ON p.spu_id=sp.id
                        WHERE sp.category_id=? AND p.active=1 GROUP BY sp.id ORDER BY sp.id LIMIT 40`, cid);
      return send(res, 200, page(t("分类"), `<div class="box"><div class="ui-rail"><nav aria-label="${esc(t("一级分类"))}">${cats.map((c) => `<a href="/categories?c=${c.id}"${Number(c.id) === cid ? ' class="on"' : ""}>${esc(c.name)}</a>`).join("")}</nav>
<div><div class="ui-grid">${spus.map((sp) => `<a href="${esc(`/search?q=${encodeURIComponent(String(sp.name))}`)}">${thumb(Number(sp.id) * 7 + Number(sp.shop_id), String(sp.noun), 64)}${esc(sp.noun)}</a>`).join("") || `<p>${t("暂无商品")}</p>`}</div>
<p><a href="${esc(`/search?cat=${cid}`)}">${t("查看本类全部商品 ›")}</a></p></div></div></div>`));
    }
    if (path === "/favorites") {
      const rows = all(`SELECT ${LIST_COLS} FROM favorites f JOIN products p ON p.id=f.product_id JOIN shops s ON s.id=p.shop_id JOIN spus sp ON sp.id=p.spu_id
                        WHERE f.user_id=? ORDER BY f.id DESC`, USER_ID);
      return send(res, 200, page(t("我的收藏"), `<div class="box"><h1>${t("我的收藏")}</h1><table class="ui-goods">${rows.map((p) => p.active
        ? productRow(p).replace("</tr>", `<td>${form("/favorites/toggle", { product_id: p.id, back: "favorites" }, t("取消收藏"))}</td></tr>`)
        : `<tr><td>${esc(p.title)}<div class="muted">${esc(p.shop_name)}</div></td><td colspan="5">${t("已下架")}</td><td>${form("/favorites/toggle", { product_id: p.id, back: "favorites" }, t("取消收藏"))}</td></tr>`).join("") || `<tr><td>${t("还没有收藏商品")}</td></tr>`}</table></div>`));
    }
    if (path === "/account/addresses") {
      const addrs = all("SELECT * FROM addresses WHERE user_id=? ORDER BY id", USER_ID);
      return send(res, 200, page(t("收货地址"), `<div class="box"><h1>${t("收货地址")}</h1><table>${addrs.map((a) => `<tr><td>${t("【{0}】", esc(a.label))}${esc(a.receiver)} ${esc(a.phone)}<div class="muted">${esc(a.region)} ${esc(a.detail)}</div></td>
<td>${a.is_default ? t("默认地址") : form("/account/addresses/default", { address_id: a.id }, t("设为默认"))}</td></tr>`).join("")}</table></div>
<div class="box"><h2>${t("新增收货地址")}</h2><form method="post" action="/account/addresses/new">${csrfField(ep.csrf)}
<p><label>${t("标签")} <input type="text" name="label" maxlength="10" placeholder="${t("如：学校")}"></label></p>
<p><label>${t("收货人")} <input type="text" name="receiver"></label></p>
<p><label>${t("手机号")} <input type="text" name="phone" maxlength="${LOC.phoneHint}"></label></p>
<p><label>${t("所在地区")} <input type="text" name="region" placeholder="${t("省 市 区")}"></label></p>
<p><label>${t("详细地址")} <input type="text" name="detail"></label></p>
<p><label for="make_default">${t("设为默认地址")}</label> <select id="make_default" name="make_default"><option value="0">${t("否")}</option><option value="1">${t("是")}</option></select></p>
<button type="submit">${t("保存新地址")}</button></form></div>`));
    }
    if (path === "/account/settings") {
      const u = one("SELECT * FROM users WHERE id=?", USER_ID)!;
      return send(res, 200, page(t("通知设置"), `<div class="box"><h1>${t("通知设置")}</h1><table>${SETTINGS.map(([k, name]) => `<tr><td>${name}</td><td>${u[k] ? t("已开启") : t("已关闭")}</td>
<td>${form("/account/settings", { key: k, value: u[k] ? 0 : 1 }, u[k] ? t("关闭") : t("开启"))}</td></tr>`).join("")}</table></div>`));
    }
    if (path === "/reviews/new") {
      const itemId = Number(url.searchParams.get("item"));
      const it = one(`SELECT i.*, p.title FROM order_items i JOIN products p ON p.id=i.product_id JOIN orders o ON o.id=i.order_id
                      WHERE i.id=? AND o.user_id=?`, itemId, USER_ID);
      if (!it) throw new HttpError(404, t("订单商品不存在"));
      return send(res, 200, page(t("评价商品"), `<div class="box"><h1>${t("评价商品")}</h1><p>${t("订单 {0}：", it.order_id)}${esc(it.title)}</p>
<form method="post" action="/reviews">${csrfField(ep.csrf)}<input type="hidden" name="order_item_id" value="${it.id}">
<p><label for="stars">${t("评分")}</label> <select id="stars" name="stars"><option value="">${t("请选择")}</option>${[5, 4, 3, 2, 1].map((n) => `<option value="${n}">${t("{0} 星", n)}</option>`).join("")}</select></p>
<p><label for="content">${t("评价内容")}</label><br><textarea id="content" name="content" rows="3" cols="40" maxlength="200"></textarea></p>
<button type="submit">${t("提交评价")}</button></form></div>`));
    }
    throw new HttpError(404, t("页面不存在"));
  }

  async function handleSite(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    formGuard.bindRequest(res, url.pathname);
    // 组件脚本和搜索联想：不受真实感开关影响
    const asset = req.method === "GET" ? serveUiAsset(url.pathname) : null;
    if (asset) return send(res, 200, asset.body, asset.type);
    if (req.method === "GET" && url.pathname === "/api/suggest") {
      const terms = (url.searchParams.get("q") ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 5);
      const list = terms.length ? all(`SELECT sp.name, MAX(p.sales) AS hot FROM spus sp JOIN products p ON p.spu_id=sp.id WHERE p.active=1 AND ${terms.map(() => "sp.name LIKE ?").join(" AND ")}
        GROUP BY sp.id ORDER BY hot DESC, sp.id LIMIT 8`, ...terms.map((t) => `%${t}%`)).map((r) => String(r.name)) : [];
      return send(res, 200, JSON.stringify(list), "application/json; charset=utf-8");
    }
    const kind = kindOf(req.method, url.pathname);
    const delay = rz.slowMs.get(kind) ?? 0;
    if (req.method === "POST") {
      if (eps.isLocked()) throw new HttpError(409, "本回合已判分并锁定，请先重置");
      const f = new URLSearchParams(await readBody(req));
      // 只接受从本站对应页面发起、携带该表单一次性随机令牌且动作匹配的提交；直接调接口或篡改动作/页面会被拒绝并记录
      const check = formGuard.verifyPost(req, url.pathname, f.get("csrf"));
      if (!check.ok) {
        logEvent(check.event, `POST ${url.pathname} (${check.reason})`);
        throw new HttpError(403, check.event === "direct_post_reject" ? t("请从页面上操作") : t("页面已过期，请刷新后重试"));
      }
      const refPath = check.refPath;
      if (delay) await sleep(delay);
      if (rz.on.has("login") && url.pathname !== "/login") {
        if (rz.loggedIn && rz.expireAt) {
          rz.posts++;
          if (rz.posts === rz.expireAt) { rz.loggedIn = false; rz.expireAt = 0; }
        }
        if (!rz.loggedIn) {
          logEvent("login_required", `POST ${url.pathname}`);
          return redirect(res, "/login?next=" + encodeURIComponent(refPath.startsWith("/login") ? "/" : refPath));
        }
      }
      await handlePost(url.pathname, f, res);
      if (TOASTS[url.pathname]) flash = TOASTS[url.pathname];
      return;
    }
    if (rz.on.has("login") && !rz.loggedIn && PROTECTED.test(url.pathname)) return redirect(res, "/login?next=" + encodeURIComponent(safeRedirect(url.pathname + url.search)));
    const popup = !req.headers["x-ui-fetch"] && rz.popupKinds.has(kind) && !rz.popupShown.has(kind);
    if (popup) rz.popupShown.add(kind);
    if (delay) slowDelay.set(res, delay);
    cur = { popup, delay, url: safeRedirect(url.pathname + url.search) };
    try { return await handleGet(url, res); } finally { cur = { popup: false, delay: 0, url: "/" }; }
  }

  async function handleSim(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (o: unknown, status = 200) => send(res, status, JSON.stringify(o), "application/json; charset=utf-8");
    if (!verifyControlToken(req, controlToken)) return unauthorized(res);
    const body = req.method === "POST" ? await readBody(req) : "";
    let b: any = {};
    try { b = body ? JSON.parse(body) : {}; }
    catch { return json({ error: "invalid json" }, 400); }
    if (req.method === "POST" && url.pathname === "/reset") {
      const realism = parseRealism(b.realism);
      let ep;
      try { ep = eps.reset(b.task ?? null, Number(b.seed ?? 0)); }
      catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); }
      rz = makeRealism(realism, ep.seed, ep.taskId);
      flash = "";
      return json({ episode: ep.id, task: ep.taskId, seed: ep.seed, instruction: ep.instruction, realism });
    }
    if (req.method === "POST" && url.pathname === "/grade") {
      try { return json(eps.grade(b.answer)); }
      catch (e) {
        const status = e instanceof EpisodeLockedError ? 409 : 400;
        return json({ error: e instanceof Error ? e.message : String(e) }, status);
      }
    }
    if (req.method === "GET" && url.pathname === "/state") {
      const ep = eps.current;
      if (!ep) return json({ error: "还没有 reset" }, 409);
      return json({ episode: ep.id, task: ep.taskId, seed: ep.seed, instruction: ep.instruction });
    }
    if (req.method === "GET" && url.pathname === "/tasks") return json(tasks.map((t) => ({ id: t.id, difficulty: t.difficulty, template: t.template })));
    return json({ error: "not found" }, 404);
  }

  const wrap = (h: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => (req: IncomingMessage, res: ServerResponse) => {
    h(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      const msg = e instanceof Error ? e.message : String(e);
      if (status === 500) console.error(e);
      if (!res.headersSent) send(res, status, layout(t("出错了"), `<div class="err">${esc(msg)}</div><p><a href="/">${t("返回首页")}</a></p>`));
    });
  };

  return { episodes: eps, site: createServer(wrap(handleSite)), sim: createServer(wrap(handleSim)), controlToken };
}

export function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve) => server.listen(port, host, () => resolve((server.address() as any).port)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const shop = createShop();
  const sitePort = await listen(shop.site, Number(process.env.SITE_PORT ?? 8080), process.env.SITE_HOST ?? "127.0.0.1");
  const simPort = await listen(shop.sim, Number(process.env.SIM_PORT ?? 8081), "127.0.0.1");
  console.log(`光年集市 站点  http://127.0.0.1:${sitePort}`);
  console.log(`控制接口（仅本机） http://127.0.0.1:${simPort}  POST /reset {task,seed} · POST /grade {answer?} · GET /state · GET /tasks`);
}
