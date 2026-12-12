// 共享交互组件库。原则：
//   1. 渐进增强：服务端 HTML 自己就能用（文本环境、无 JS 都照常工作），JS 只在上面加交互，最终仍提交原来的表单。
//   2. 确定性：不用随机数，不读真实时钟，不自动轮播；异步请求期间 window.__uiBusy > 0，截图环境会等它归零。
//   3. 原创视觉：配色、图形、文案都是自己的，不模仿任何真实平台。
//
// 用法：页面 <head> 里放 uiHead()（样式 + defer 脚本），站点把 GET /_ui/kit.js 交给 serveUiAsset()。
// HTML 约定（JS 按 data 属性增强，没有 JS 时就是普通元素）：
//   data-ui-sheet="id" data-ui-title="选择规格" data-ui-bar='[{"t":"店铺","href":"/shop/1"},{"t":"加入购物车","open":1}]'
//       手机上变成底部弹层，页面底部出现操作栏，点带 open 的按钮打开；桌面上原地展示
//   <select data-ui-chips>                    下拉框变成一排可点的规格标签（data-ui-chips="coupon" 是券卡片样式）
//   <input type="number" data-ui-stepper>     数量输入框两边加 − / +
//   <form data-ui-confirm="确定要…吗？">        提交前弹确认框（确定 / 再想想）
//   <p data-ui-more="#list > tbody"> … <a data-ui-next href="?page=2">下一页</a></p>   换成“加载更多”，取下一页追加进列表
//   <input data-ui-suggest="/api/suggest">    输入时下拉搜索联想
//   <div class="ui-carousel" data-ui-carousel> 横向滑动 + 圆点指示，桌面加左右箭头
//   <table data-ui-filter="status" data-ui-tabs='[["","全部"],["paid","待发货"]]'>  行带 data-status，顶部加筛选标签
//   <body data-ui-tabbar='[["/","首页"],…]'>   手机底部导航栏
//   固定在屏幕上的条（导航栏、操作栏、吸顶分类、回到顶部）都带 data-ui-fixed，界面 oracle 会避开它们
import { readFileSync } from "node:fs";
import { t, LOC, LOCALE, IS_ZH } from "../../core/i18n.ts";

export type Tone = "red" | "orange" | "green" | "blue" | "gray";

const esc = (v: unknown): string =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// ---------------- 小部件（纯 HTML，服务端渲染） ----------------
export function badge(text: string, tone: Tone = "red"): string {
  return `<span class="ui-badge ui-${tone}">${esc(text)}</span>`;
}
// 价格：大号整数 + 小号角分，文字内容仍是 ¥12.90，文本环境读到的不变
export function price(cents: number, cls = ""): string {
  const s = (cents / 100).toFixed(2);
  const [i, d] = s.split(".");
  if (LOCALE === "ar-SA") return `<span class="ui-price ${cls}">${i}<small>.${d}</small> <small>${LOC.currency}</small></span>`;
  return `<span class="ui-price ${cls}"><small>${LOC.currency}</small>${i}<small>.${d}</small></span>`;
}

// 商品示意图：按编号确定性生成的原创几何图案（不是实拍图，不联网，data URI 直接内嵌）
const PALETTE = [["#f3d9c6", "#d9774b"], ["#d7e8df", "#3f8a6b"], ["#dde3f3", "#5568b8"], ["#f4e7c3", "#c29a22"],
  ["#ecd9ec", "#9a4f9a"], ["#d6eaf0", "#2f8aa3"], ["#f1dcdc", "#b6484f"], ["#e4e4dc", "#6f6f5a"]];
export function thumb(seed: number, glyph = "", size = 72, cls = "ui-thumb"): string {
  const h = (Math.imul(seed + 17, 2654435761) >>> 0);
  const [bg, fg] = PALETTE[h % PALETTE.length];
  const shape = (h >>> 4) % 3;
  const a = 20 + ((h >>> 8) % 50), b = 20 + ((h >>> 14) % 50);
  const art = shape === 0 ? `<circle cx="${a + 15}" cy="${b + 10}" r="${18 + ((h >>> 20) % 14)}" fill="${fg}" opacity=".85"/>`
    : shape === 1 ? `<rect x="${a}" y="${b - 5}" width="44" height="44" rx="10" fill="${fg}" opacity=".85" transform="rotate(${(h >>> 18) % 40} ${a + 22} ${b + 17})"/>`
    : `<path d="M10 ${80 - a / 3} Q50 ${b} 90 ${70 - b / 4} L90 100 L10 100Z" fill="${fg}" opacity=".85"/>`;
  const g = glyph ? `<text x="50" y="62" font-size="30" text-anchor="middle" fill="#fff" font-family="sans-serif" font-weight="700">${esc(glyph.slice(0, 1))}</text>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="${bg}"/>${art}${g}</svg>`;
  return `<img class="${cls}" width="${size}" height="${size}" alt="" loading="lazy" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}">`;
}

// 倒计时：剩余时间由站点的模拟时钟算好，静态显示（每次请求随模拟时钟变化，不读真实时钟，截图可复现）
export function countdown(leftSec: number, label = t("距结束")): string {
  const s = Math.max(0, Math.floor(leftSec));
  const p = (n: number) => String(n).padStart(2, "0");
  return `<span class="ui-cd">${esc(label)} <b>${p(Math.floor(s / 3600))}</b>:<b>${p(Math.floor(s / 60) % 60)}</b>:<b>${p(s % 60)}</b></span>`;
}
export function progress(pct: number, text: string): string {
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  return `<span class="ui-prog"><i style="width:${v}%"></i><em>${esc(text)}</em></span>`;
}
export function carousel(slides: { title: string; sub: string; href: string; seed: number }[]): string {
  return `<div class="ui-carousel" data-ui-carousel><div class="ui-track">${slides.map((s, i) => {
    const [bg, fg] = PALETTE[(Math.imul(s.seed + 5, 2654435761) >>> 0) % PALETTE.length];
    return `<a class="ui-slide" href="${esc(s.href)}" style="background:linear-gradient(120deg,${bg},${fg})"><strong>${esc(s.title)}</strong><span>${esc(s.sub)}</span><em>${i + 1}/${slides.length}</em></a>`;
  }).join("")}</div></div>`;
}
// 吸顶的横向分类条
export function catStrip(items: { href: string; text: string; active?: boolean }[], id = "cats"): string {
  return `<nav class="ui-strip" id="${esc(id)}" data-ui-fixed>${items.map((c) => `<a href="${esc(c.href)}"${c.active ? ' class="on" aria-current="page"' : ""}>${esc(c.text)}</a>`).join("")}</nav>`;
}
export function toast(msg: string): string {
  return msg ? `<div class="ui-toast" role="status">${esc(msg)}</div>` : "";
}

export function uiHead(): string {
  // 非中文地区把组件脚本里的界面文字（关闭、加载更多……）的译文放进页面，脚本用 window.__uiT 查
  const strings = IS_ZH ? "" : `<script>window.__uiT=${JSON.stringify(Object.fromEntries(CLIENT_STRINGS.map((k) => [k, t(k)]))).replace(/</g, "\\u003c")}</script>`;
  return `<style>${UI_CSS}</style>${strings}<script src="/_ui/kit.js" defer></script>`;
}
// kit.client.js 里出现的界面文字（中文原文），新增时两边都要加
const CLIENT_STRINGS = ["关闭", "减少", "增加", "再想想", "确定", "加载更多", "— 已经到底了 —", "加载中…", "上一张", "下一张", "底部导航", "回到顶部"];
let js: string | null = null;
export function serveUiAsset(path: string): { type: string; body: string } | null {
  if (path !== "/_ui/kit.js") return null;
  js ??= readFileSync(new URL("./kit.client.js", import.meta.url), "utf8");
  return { type: "text/javascript; charset=utf-8", body: js };
}

export const UI_CSS = `
:root{--ui-main:#2f5d50;--ui-accent:#e8663d;--ui-price:#c8372d;--ui-line:#e8e4dd;--ui-bg:#f6f5f2}
.ui-price{color:var(--ui-price);font-weight:700;font-size:18px;white-space:nowrap}.ui-price small{font-size:12px;font-weight:600}
.ui-badge{display:inline-block;font-size:11px;line-height:16px;padding:0 5px;border-radius:3px;margin:2px 4px 0 0;border:1px solid;white-space:nowrap}
.ui-red{color:#c8372d;border-color:#efb3ad;background:#fff4f2}.ui-orange{color:#c25418;border-color:#f2c2a3;background:#fff6ef}
.ui-green{color:#2f6f57;border-color:#a9d2c0;background:#f0f8f4}.ui-blue{color:#3a5aa8;border-color:#b5c3ea;background:#f2f5fd}.ui-gray{color:#777;border-color:#ccc;background:#f6f6f6}
.ui-thumb{border-radius:8px;display:block;background:#eee;flex:none}
table.ui-goods td{vertical-align:top}table.ui-goods a{color:#1f2d3a;text-decoration:none}table.ui-goods a:hover{text-decoration:underline}table.ui-goods td.ui-tcell{width:76px;padding-right:0}
.ui-carousel{position:relative;border-radius:10px;overflow:hidden;margin-bottom:16px}
.ui-track{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none}.ui-track::-webkit-scrollbar{display:none}
.ui-slide{flex:0 0 100%;scroll-snap-align:start;height:150px;box-sizing:border-box;padding:26px 28px;color:#fff;text-decoration:none;display:flex;flex-direction:column;gap:8px;position:relative;text-shadow:0 1px 3px rgba(0,0,0,.25)}
.ui-slide strong{font-size:24px}.ui-carousel:not(.ui-gallery) .ui-slide{padding-left:64px}.ui-slide span{font-size:15px}.ui-slide em{position:absolute;right:12px;bottom:10px;font-style:normal;font-size:12px;background:rgba(0,0,0,.25);padding:1px 7px;border-radius:9px}
.ui-dots{position:absolute;left:0;right:0;bottom:10px;display:flex;justify-content:center;gap:6px;pointer-events:none}
.ui-dots i{width:6px;height:6px;border-radius:3px;background:rgba(255,255,255,.55)}.ui-dots i.on{width:16px;background:#fff}
.ui-arrow{position:absolute;top:50%;margin-top:-18px;width:36px;height:36px;border-radius:18px;border:0;background:rgba(0,0,0,.28);color:#fff;font-size:20px;cursor:pointer}
.ui-arrow.l{left:10px}.ui-arrow.r{right:10px}
.ui-strip{position:sticky;top:0;z-index:20;background:#fff;display:flex;gap:4px;overflow-x:auto;white-space:nowrap;padding:8px 10px;border-bottom:1px solid var(--ui-line);scrollbar-width:none;margin:0 0 12px}
.ui-strip::-webkit-scrollbar{display:none}.ui-strip a{padding:4px 12px;border-radius:14px;color:#333;text-decoration:none;font-size:14px}
.ui-strip a.on{background:var(--ui-main);color:#fff}
.ui-cd{font-size:13px;color:#fff;background:var(--ui-price);padding:2px 8px;border-radius:10px;white-space:nowrap}.ui-cd b{display:inline-block;background:#fff;color:var(--ui-price);border-radius:3px;padding:0 3px;margin:0 1px}
.ui-prog{display:inline-block;position:relative;width:100px;height:14px;border-radius:7px;background:#fbe0db;overflow:hidden;vertical-align:middle}
.ui-prog i{position:absolute;left:0;top:0;bottom:0;background:linear-gradient(90deg,#f3a07f,var(--ui-price))}.ui-prog em{position:relative;font-size:10px;color:#fff;font-style:normal;padding-left:6px;line-height:14px}
.ui-flash{display:grid;grid-template-columns:repeat(4,minmax(0,180px));justify-content:space-around;gap:12px}.ui-flash a{text-decoration:none;color:#222;display:flex;flex-direction:column;gap:4px;font-size:13px}
.ui-flash .ui-thumb{width:100%;height:auto;aspect-ratio:1}.ui-flash .t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ui-hd{display:flex;align-items:center;gap:10px}.ui-hd h2{margin:0}
.ui-toast{position:fixed;left:50%;top:38%;transform:translateX(-50%);background:rgba(30,30,30,.86);color:#fff;padding:10px 20px;border-radius:8px;z-index:3000;pointer-events:none;font-size:15px;max-width:80vw;text-align:center}
.ui-hidden{display:none!important}
.ui-chips{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 10px}
.ui-chip{border:1px solid #ccc;background:#f7f7f7;border-radius:6px;padding:6px 12px;font-size:14px;cursor:pointer;color:#222}
.ui-chip.on{border-color:var(--ui-accent);background:#fff3ec;color:#b8461f}.ui-chip:disabled{color:#aaa;background:#f1f1f1;border-style:dashed;cursor:not-allowed}
.ui-chips.coupon .ui-chip{border-radius:8px;border-color:#f0c2b3;background:#fff8f4;text-align:left;padding:8px 12px;max-width:100%}
.ui-chips.coupon .ui-chip.on{border-color:var(--ui-price);background:#ffece7;box-shadow:inset 0 0 0 1px var(--ui-price)}
.ui-stepper{display:inline-flex;align-items:stretch;border:1px solid #ccc;border-radius:6px;overflow:hidden;vertical-align:middle}
.ui-stepper input{width:48px;border:0;text-align:center;font-size:15px;-moz-appearance:textfield}.ui-stepper input::-webkit-inner-spin-button{display:none}
.ui-step{border:0;background:#f2f2f2;width:32px;font-size:18px;cursor:pointer}
.ui-btn{border:0;border-radius:20px;padding:10px 18px;font-size:15px;cursor:pointer}.ui-btn-main{background:var(--ui-accent);color:#fff}.ui-btn-sub{background:#f1efe9;color:#333}
.ui-mask{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:900}
.ui-sheet-hd{display:none}
.ui-modal{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:2500;display:flex;align-items:center;justify-content:center;padding:20px}
.ui-dialog{background:#fff;border-radius:12px;padding:22px 20px 16px;width:300px;max-width:100%;text-align:center}.ui-dialog p{font-size:16px;margin:0 0 18px}
.ui-dialog-btns{display:flex;gap:12px}.ui-dialog-btns .ui-btn{flex:1}
.ui-more{display:block;width:100%;padding:10px;border:1px dashed #ccc;background:#fafafa;color:#555;border-radius:6px;cursor:pointer;font-size:14px}
.ui-suggest{position:absolute;z-index:1500;background:#fff;border:1px solid #ddd;border-radius:6px;box-shadow:0 6px 16px rgba(0,0,0,.15);min-width:240px}
.ui-suggest a{display:block;padding:8px 12px;color:#222!important;text-decoration:none;border-bottom:1px solid #f0f0f0;font-size:14px}
.ui-top{position:fixed;right:18px;bottom:24px;width:44px;height:44px;border-radius:22px;border:1px solid #ddd;background:#fff;font-size:18px;z-index:800;box-shadow:0 2px 8px rgba(0,0,0,.12);cursor:pointer}
.ui-tabs{display:flex;gap:4px;border-bottom:1px solid var(--ui-line);margin-bottom:8px;overflow-x:auto}
.ui-tab{border:0;background:none;padding:8px 12px;font-size:14px;cursor:pointer;color:#555;border-bottom:2px solid transparent;white-space:nowrap}.ui-tab.on{color:var(--ui-main);border-bottom-color:var(--ui-main);font-weight:600}
.ui-tabbar,.ui-actbar{display:none}
.ui-coudan{background:#fff7ef;border:1px solid #f4d2b8;border-radius:6px;padding:8px 12px;margin:6px 0;font-size:14px}.ui-coudan a{color:#c25418}
.ui-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.ui-grid a{display:flex;flex-direction:column;align-items:center;gap:6px;text-decoration:none;color:#333;font-size:13px;text-align:center}
.ui-rail{display:flex;gap:12px}.ui-rail nav{flex:0 0 96px;display:flex;flex-direction:column;background:#f1efe9;border-radius:6px;overflow:hidden}
.ui-rail nav a{padding:12px 8px;color:#444;text-decoration:none;font-size:14px}.ui-rail nav a.on{background:#fff;color:var(--ui-main);font-weight:600;border-left:3px solid var(--ui-main)}.ui-rail>div{flex:1}
.ui-pdp{display:flex;gap:24px;align-items:flex-start}.ui-pdp>div:last-child{flex:1;min-width:0}.ui-pdp h1{margin-top:0}
.ui-gallery{flex:0 0 320px;margin:0;background:#fafafa}.ui-gallery .ui-slide{height:auto;padding:10px;align-items:center}.ui-gallery .ui-big{width:300px;height:300px}
.ui-gallery .ui-slide em{color:#fff}.ui-gallery .ui-dots{display:none}
.ui-price.ui-big{font-size:26px}.ui-ico{font-size:22px;width:44px;height:44px;border-radius:22px;background:#eef3f1;color:var(--ui-main);display:flex;align-items:center;justify-content:center}
.ui-buy{border-top:1px dashed var(--ui-line);padding-top:8px}
@media (max-width:640px){
 .ui-pdp{display:block}.ui-gallery{margin:-12px -12px 12px}.ui-gallery .ui-big{width:100%;height:auto;max-width:330px}
 .ui-slide,.ui-carousel:not(.ui-gallery) .ui-slide{height:120px;padding:18px}.ui-slide strong{font-size:20px}
 .ui-arrow{display:none}
 .ui-flash{grid-template-columns:repeat(2,1fr)}
 table.ui-goods{display:block}table.ui-goods tbody{display:block}
 table.ui-goods tr{display:flex;flex-wrap:wrap;align-items:baseline;position:relative;padding:10px 0 10px 94px;min-height:84px;border-bottom:1px solid var(--ui-line)}
 table.ui-goods td{border:0;padding:0 8px 2px 0;font-size:12px;color:#888}
 table.ui-goods td.ui-tcell{position:absolute;left:0;top:10px;width:auto;padding:0}table.ui-goods td.ui-tcell .ui-thumb{width:84px;height:84px}
 table.ui-goods td.ui-title{flex-basis:100%;font-size:14px;color:#222}table.ui-goods td.ui-pcell{flex-basis:100%}
 .ui-js .ui-tabbar{display:flex;position:fixed;left:0;right:0;bottom:0;height:54px;background:#fff;border-top:1px solid var(--ui-line);z-index:850}
 .ui-tabbar a{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;font-size:11px;color:#666;text-decoration:none;gap:2px;position:relative}
 .ui-tabbar a b{font-size:18px;font-weight:400;line-height:20px}.ui-tabbar a.on{color:var(--ui-main);font-weight:600}
 .ui-tabbar a sup{position:absolute;top:4px;left:55%;background:var(--ui-price);color:#fff;border-radius:8px;font-size:10px;padding:0 5px;line-height:15px}
 .ui-js body.ui-has-tabbar,.ui-js body.ui-has-actbar{padding-bottom:64px}
 .ui-js .ui-actbar{display:flex;position:fixed;left:0;right:0;bottom:0;height:56px;background:#fff;border-top:1px solid var(--ui-line);z-index:850;align-items:center;gap:8px;padding:0 10px;box-sizing:border-box}
 .ui-actbar a{font-size:12px;color:#555;text-decoration:none;padding:0 8px;text-align:center}.ui-actbar .ui-btn{flex:1}
 .ui-js [data-ui-sheet]{display:none}
 .ui-js [data-ui-sheet].open{display:block;position:fixed;left:0;right:0;bottom:0;max-height:78vh;overflow-y:auto;z-index:1000;background:#fff;border-radius:14px 14px 0 0;padding:0 14px 18px;margin:0;box-sizing:border-box}
 .ui-js [data-ui-sheet].open .ui-sheet-hd{display:flex;justify-content:space-between;align-items:center;position:sticky;top:0;background:#fff;padding:14px 0 10px;z-index:1}
 .ui-sheet-hd .ui-x{border:0;background:#f1f1f1;border-radius:14px;width:28px;height:28px;font-size:14px}
 .ui-js [data-ui-sheet].open button[type=submit]{display:block;width:100%;margin-top:12px;border:0;border-radius:22px;padding:12px;font-size:16px;background:var(--ui-accent);color:#fff}
 .ui-top{bottom:76px;right:12px;width:40px;height:40px}
 .ui-rail nav{flex-basis:84px}
 .ui-gallery .ui-slide{height:auto;padding:10px}
 table.ui-cart,table.ui-cart tbody{display:block}table.ui-cart tr:first-child{display:none}
 table.ui-cart tr{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:10px 0;border-bottom:1px solid var(--ui-line)}
 table.ui-cart td{border:0;padding:0;font-size:13px}table.ui-cart td:nth-child(2){flex:1 1 60%;font-size:14px}
 table.ui-cart td:nth-child(3){flex-basis:100%;padding-left:2px}table.ui-cart td:nth-child(4){flex:1}
}`;
