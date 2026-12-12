// 服务端渲染的 HTML + 共享交互组件（sites/ui/kit.ts）的渐进增强：没有 JS 时表单照常可用，JS 只加交互、不改提交内容。
import { uiHead, toast } from "../ui/kit.ts";
import { nowIso } from "../../core/clock.ts";
import { t, money, LOC, IS_ZH } from "../../core/i18n.ts";
export const SITE_NAME = t("光年集市");

export function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
// 金额按地区格式化；中文版仍是 ¥12.90
export function yuan(cents: number): string {
  return money(cents);
}

export function layout(title: string, body: string, opts: { q?: string; cartCount?: number; overlay?: string; toast?: string } = {}): string {
  return `<!doctype html>
<html lang="${LOC.lang}"${LOC.dir === "rtl" ? ' dir="rtl"' : ""}><head><meta charset="utf-8"><title>${esc(title)} - ${SITE_NAME}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
${uiHead()}
<style>
body{font-family:${LOC.font};margin:0;color:#222;background:#f6f5f2}
header{background:#2f5d50;color:#fff;padding:12px 24px;display:flex;gap:24px;align-items:center}
header a{color:#fff;text-decoration:none}header .brand{font-weight:700;font-size:20px}
header form{flex:1;display:flex;gap:8px}header input[type=search]{flex:1;padding:6px 10px;font-size:15px}
main{max-width:1040px;margin:16px auto;padding:0 16px}
table{border-collapse:collapse;width:100%;background:#fff}td,th{border-bottom:1px solid #e5e2dc;padding:8px;text-align:left}
.price{color:#b23a2e;font-weight:600}.muted{color:#777;font-size:13px}.box{background:#fff;padding:16px;margin-bottom:16px;border-radius:6px}
.err{background:#fdecea;color:#8a1c12;padding:12px;border-radius:6px}nav.cats a{margin-right:12px}
img,input,select,textarea{max-width:100%;box-sizing:border-box}
@media (max-width:640px){
header{flex-wrap:wrap;gap:6px 14px;padding:10px 12px;font-size:14px}header .brand{font-size:18px;flex-basis:100%}
header form{order:9;flex-basis:100%}header form label{display:none}
main{margin:8px auto;padding:0 8px}.box{padding:12px}
table{display:block;overflow-x:auto;max-width:100%}td,th{padding:6px 5px;font-size:14px}
textarea{width:100%}h1{font-size:20px}h2{font-size:17px}
.ui-js header nav.links{display:none}
}
header nav.links{display:flex;gap:24px;flex-wrap:wrap}@media (max-width:640px){header nav.links{gap:6px 14px}}
${IS_ZH ? "" : LOCALE_CSS}${LOC.dir === "rtl" ? RTL_CSS : ""}</style></head>
<body data-ui-tabbar="${esc(JSON.stringify([["/", t("首页"), "⌂"], ["/categories", t("分类"), "☷"], ["/cart", t("购物车"), "◫", [], opts.cartCount || 0], ["/me", t("我的"), "☺", ["/orders", "/favorites", "/aftersales", "/account", "/reviews"]]]))}"><header><a class="brand" href="/">${SITE_NAME}</a>
<form action="/search" method="get" role="search"><label for="q" class="muted" style="color:#dfe">${t("搜索商品")}</label>
<input id="q" type="search" name="q" value="${esc(opts.q ?? "")}" placeholder="${t("搜索商品名称")}" data-ui-suggest="/api/suggest"><button type="submit">${t("搜索")}</button></form>
<nav class="links"><a href="/cart">${t("购物车")}${opts.cartCount ? t("（{0}）", opts.cartCount) : ""}</a><a href="/orders">${t("我的订单")}</a><a href="/favorites">${t("我的收藏")}</a><a href="/aftersales">${t("售后")}</a><a href="/account/addresses">${t("收货地址")}</a><a href="/account/settings">${t("设置")}</a></nav><span class="today">${t("今天 {0}", nowIso().slice(0, 10))}</span>
</header><main>${body}</main>${toast(opts.toast ?? "")}${opts.overlay ?? ""}</body></html>`;
}

// 从右到左（阿拉伯语）时对物理方向的样式做镜像；中文和英文不输出这段
// 其他语言的文字更长、行高更大：网格列允许收缩，底部导航文字收紧行高（只在非中文版输出，中文版页面不变）
const LOCALE_CSS = `.ui-flash>a{min-width:0}.ui-prog em{display:block;line-height:14px;white-space:nowrap}@media (max-width:640px){.ui-flash{grid-template-columns:repeat(2,minmax(0,1fr))}.ui-tabbar a span{line-height:14px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}`;
// 从右到左（阿拉伯语）：表格右对齐，左右方向的定位、内边距、边框镜像过来
const RTL_CSS = `td,th{text-align:right}
.ui-slide em{right:auto;left:12px}@media (min-width:641px){.ui-carousel:not(.ui-gallery) .ui-slide{padding-left:28px;padding-right:64px}}
.ui-prog i{left:auto;right:0;background:linear-gradient(270deg,#f3a07f,var(--ui-price))}.ui-prog em{padding-left:0;padding-right:6px}
.ui-rail nav a.on{border-left:0;border-right:3px solid var(--ui-main)}.ui-tabbar a sup{left:auto;right:55%}
.ui-top{right:auto;left:18px}.ui-chips.coupon .ui-chip{text-align:right}
table.ui-goods td.ui-tcell{padding-right:8px;padding-left:0}
@media (max-width:640px){.ui-top{left:12px}table.ui-goods tr{padding:10px 94px 10px 0}table.ui-goods td{padding:0 0 2px 8px}table.ui-goods td.ui-tcell{left:auto;right:0;padding:0}table.ui-cart td:nth-child(3){padding-left:0;padding-right:2px}}`;

export function csrfField(token: string): string {
  return `<input type="hidden" name="csrf" value="${esc(token)}">`;
}
