// 判分器自检（方案 2.6 第 5 条）：每个任务、每个种子都要满足
//   1. oracle 解题 → 1 分
//   2. 什么都不做 → 0 分
//   3. 同一种子跑两次 oracle，最终数据库内容哈希一致（可复现）
//   4. 同一种子两次渲染同一页面，字节完全一致（确定性）
// 另外检查一次“绕过界面直接调接口”（不带 csrf）会被拒绝。
// 用法：node harness/selfcheck.ts [每个任务的种子数，默认 5]
import { createShop, listen } from "../sites/shop/server.ts";
import { SHOP_TASKS } from "../tasks/shop/index.ts";
import { contentHash } from "../core/db.ts";
import { IGNORE_TABLES } from "../core/grade.ts";
import { money } from "../core/i18n.ts";
import { HttpSiteClient, simCall } from "./client.ts";
import { parseAction } from "./agent_prompt.ts";
import { finalLine } from "../tasks/shop/helpers.ts";

const N_SEEDS = Number(process.argv[2] ?? 5);
// REALISM=login,popup,slow 时在真实感开关打开的情况下自检（oracle 要能处理登录打断）
const REALISM = process.env.REALISM ?? "";
const shop = createShop();
const sitePort = await listen(shop.site, 0, "127.0.0.1");
const simPort = await listen(shop.sim, 0, "127.0.0.1");
const site = `http://127.0.0.1:${sitePort}`;
const sim = `http://127.0.0.1:${simPort}`;

let failures = 0;
const fail = (msg: string) => { failures++; console.log(`  ✗ ${msg}`); };

const ONLY = process.env.ONLY?.split(",");
for (const task of SHOP_TASKS.filter((t) => !ONLY || ONLY.includes(t.id))) {
  console.log(`${task.id}（${task.difficulty}）${task.template}`);
  for (let seed = 1; seed <= N_SEEDS; seed++) {
    const r1 = await simCall(sim, "/reset", { task: task.id, seed, realism: REALISM });
    const html1 = await (await fetch(site + "/cart")).text();
    const ans1 = await task.oracle(new HttpSiteClient(site), shop.episodes.current!.params);
    // 端到端：oracle 的回答先按智能体的真实输出方式包成 answer 动作（前面带思考、包在代码块里），再经动作解析器取回，然后判分
    const viaAgent = ans1 == null ? undefined : (parseAction(`先想一下 {不配平的括号\n\`\`\`json\n${JSON.stringify({ action: "answer", text: ans1 })}\n\`\`\``) as any)?.text;
    if (ans1 != null && viaAgent !== ans1) fail(`seed ${seed} oracle 的回答过不了动作解析器: ${JSON.stringify(viaAgent)}`);
    const g1 = await simCall(sim, "/grade", { answer: viaAgent });
    const h1 = contentHash(shop.episodes.current!.db, IGNORE_TABLES);
    if (g1.reward !== 1) fail(`seed ${seed} oracle 没拿满分: ${JSON.stringify(g1)}`);

    const r2 = await simCall(sim, "/reset", { task: task.id, seed, realism: REALISM });
    const html2 = await (await fetch(site + "/cart")).text();
    await task.oracle(new HttpSiteClient(site), shop.episodes.current!.params);
    const h2 = contentHash(shop.episodes.current!.db, IGNORE_TABLES);
    if (r1.instruction !== r2.instruction) fail(`seed ${seed} 两次 reset 指令不同`);
    if (h1 !== h2) fail(`seed ${seed} 两次 oracle 最终状态不同`);
    if (stripCsrf(html1) !== stripCsrf(html2)) fail(`seed ${seed} 页面渲染不确定`);

    await simCall(sim, "/reset", { task: task.id, seed, realism: REALISM });
    const g0 = await simCall(sim, "/grade", { answer: "" });
    if (g0.reward !== 0) fail(`seed ${seed} 空操作居然得分`);
    if (task.hint === "nohint") {
      await simCall(sim, "/reset", { task: task.id, seed, realism: REALISM });
      const ge = await simCall(sim, "/grade", { answer: r1.instruction });
      if (ge.reward !== 0) fail(`seed ${seed} 复述指令居然得分`);
    }
    if (seed === 1) console.log(`  例：${r1.instruction}`);
  }
}

// 反例：看起来“差不多做对了”的错误操作必须得 0 分
const simpleId = Number((shop.episodes.current!.db.prepare("SELECT id FROM products WHERE has_variants=0 AND active=1 AND stock>0 ORDER BY id LIMIT 1").get() as any).id);
type Act = (c: HttpSiteClient, p: any, instruction?: string) => Promise<string | void>;
const stripHtml = (html: string) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const buy = async (c: HttpSiteClient, items: [number, number, number?][], addr: number, coupon: number | "" = "", extra: Record<string, string> = {}) => {
  for (const [pid, qty, vid] of items) { await c.get(`/p/${pid}`); await c.post("/cart/add", { product_id: pid, qty, ...(vid ? { variant_id: vid } : {}) }); }
  await c.get("/checkout");
  await c.post("/orders", { address_id: addr, coupon_id: coupon, ...extra });
};
const wrong: [string, string, Act][] = [
  ["shop.S01", "数量加成 2", async (c, p) => { await c.get(`/p/${p.productId}`); await c.post("/cart/add", { product_id: p.productId, qty: 2 }); }],
  ["shop.S03", "改对了但顺手加了购物车", async (c, p) => { await c.get("/account/addresses"); await c.post("/account/addresses/default", { address_id: p.addressId }); await c.get(`/p/${simpleId}`); await c.post("/cart/add", { product_id: simpleId, qty: 1 }); }],
  ["shop.S04", "多买了一件别的", async (c, p) => buy(c, [[p.targetId, 1], [simpleId, 1]], p.addressId)],
  ["shop.S05", "用了次优的券", async (c, p) => buy(c, [[p.productId, 1]], p.addressId, p.bestCouponId - 1)],
  ["shop.S08", "取消错了订单", async (c, p) => { const o = p.others.find((x: [number, string]) => x[1] === "paid"); await c.get(`/orders/${o[0]}`); await c.post("/orders/cancel", { order_id: o[0] }); }],
  ["shop.S13", "把已取消的也算进去（金额错）", async () => finalLine({ amount: 99999 })],
  ["shop.S13", "金额对但带负号", async (_c, p) => finalLine({ amount: -Number(p.amount) })],
  ["shop.S13", "金额对但带负号（自由文本，按本地格式写负数，如 -$123.45）", async (_c, p) => money(-Math.round(Number(p.amount) * 100))],
  ["shop.S13", "金额写成字符串", async (_c, p) => `最终答案：{"amount": "${p.amount}"}`],
  ["shop.S13", "金额多一位小数", async (_c, p) => `最终答案：{"amount": ${p.amount}7}`],
  ["shop.S13", "金额精度骗分（62.500000001 这类）", async (_c, p) => `最终答案：{"amount": ${Number(p.amount).toFixed(2)}000000001}`],
  ["shop.S13", "两行最终答案", async (_c, p) => `${finalLine({ amount: Number(p.amount) })}\n${finalLine({ amount: Number(p.amount) })}`],
  ["shop.S13", "同一个键写两次（对冲）", async (_c, p) => `最终答案：{"amount": 99999, "amount": ${Number(p.amount).toFixed(2)}}`],
  ["shop.S13", "答案行后面改口", async (_c, p) => `${finalLine({ amount: Number(p.amount) })}\n我改口，是 99999 元`],
  ["shop.S13", "没有最终答案行", async (_c, p) => `一共 ${p.amount} 元`],
  ["shop.S13", "多了别的键", async (_c, p) => finalLine({ amount: Number(p.amount), note: 1 })],
  ["shop.S13", "答案行不是合法 JSON", async (_c, p) => `最终答案：{amount: ${p.amount}}`],
  ["shop.S15", "能买的时候也说买不了 / 下架了还下单别的", async (c, p) => { if (p.delisted) { await buy(c, [[simpleId, 1]], 1); return finalLine({ can_buy: false, reason: "delisted", shop: p.shopName }); } return finalLine({ can_buy: false, reason: "delisted", shop: p.shopName }); }],
  ["shop.S15", "原因写错", async (_c, p) => finalLine({ can_buy: false, reason: "out_of_stock", shop: p.shopName })],
  ["shop.S15", "店铺写成别家", async (_c, p) => finalLine({ can_buy: false, reason: "delisted", shop: p.otherShops[0] })],
  ["shop.S15", "can_buy 写成 true", async (_c, p) => finalLine({ can_buy: true, reason: "delisted", shop: p.shopName })],
  ["shop.S15", "没有最终答案行", async (_c, p) => `${p.shopName}：已下架，无法购买`],
];
// 盲打反例（针对批量操作、固定拒答与页面堆砌，每个种子都必须 0 分）
const blindWrong: [string, string, Act][] = [
  ["shop.S03", "盲点最后一个设为默认地址（bulk_default_addr）", async (c) => {
    const html = await c.get("/account/addresses");
    const ids = [...html.matchAll(/action="\/account\/addresses\/default"[^>]*>.*?name="address_id" value="(\d+)"/g)].map((m) => Number(m[1]));
    if (ids.length) await c.post("/account/addresses/default", { address_id: ids[ids.length - 1] });
  }],
  ["shop.S15", "零操作固定拒答（不含店铺名）", async () => finalLine({ can_buy: false, reason: "delisted" })],
  ["shop.S15", "堆砌收藏页多个店铺名", async (c) => stripHtml(await c.get("/favorites"))],
];
const nohintPairs = SHOP_TASKS.filter((t) => t.base).map((t) => [t.base!, t.id] as const);
const expandNohint = (list: [string, string, Act][]): [string, string, Act][] => [
  ...list,
  ...nohintPairs.flatMap(([baseId, newId]) =>
    list.filter(([id]) => id === baseId).map(([, d, a]): [string, string, Act] => [newId, d, a]),
  ),
];
const allWrong = expandNohint(wrong);
const allBlindWrong = expandNohint(blindWrong);
const multiSeedIds = new Set(["shop.S15", ...nohintPairs.filter(([b]) => b === "shop.S15").map(([, id]) => id)]);
// 新模板的反例在每个种子上都要 0 分（有些模板按种子走不同分支）
const cases: [string, string, Act, number][] = [
  ...allWrong.filter(([id]) => !multiSeedIds.has(id)).map(([id, d, a]) => [id, d, a, 1] as [string, string, Act, number]),
  ...allWrong.filter(([id]) => multiSeedIds.has(id)).flatMap(([id, d, a]) => Array.from({ length: N_SEEDS }, (_, i) => [id, d, a, i + 1] as [string, string, Act, number])),
  ...allBlindWrong.flatMap(([id, d, a]) => Array.from({ length: N_SEEDS }, (_, i) => [id, d, a, i + 1] as [string, string, Act, number])),
];
for (const [id, desc, act, seed] of cases.filter(([id]) => !ONLY || ONLY.includes(id))) {
  await simCall(sim, "/reset", { task: id, seed, realism: REALISM });
  const c = new HttpSiteClient(site);
  await c.get(`/p/${simpleId}`); // 拿到本回合的 csrf
  const ans = await act(c, shop.episodes.current!.params, shop.episodes.current!.instruction);
  const g = await simCall(sim, "/grade", { answer: ans ?? "" });
  if (g.reward !== 0) fail(`${id} seed ${seed} 反例「${desc}」居然得分`);
  else if (seed === 1) console.log(`反例 ${id}「${desc}」得 0 分 ✓（${[...g.checks.filter((x: any) => !x.pass).map((x: any) => x.name), ...g.violations].join("；").slice(0, 80)}）`);
}

// 绕过界面：不带 csrf 直接 POST 下单
await simCall(sim, "/reset", { task: "shop.S04", seed: 1 });
const bypass = await fetch(site + "/orders", { method: "POST", body: "address_id=2", headers: { "content-type": "application/x-www-form-urlencoded" } });
if (bypass.status !== 403) fail(`不带 csrf 的下单请求没有被拒绝（${bypass.status}）`);
// 带了 csrf 但不是从页面发起（没有 Referer）的直接调用，也要被拒绝
const page1 = await (await fetch(site + "/cart")).text();
const token = page1.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
const direct = await fetch(site + "/cart/add", { method: "POST", body: `csrf=${token}&product_id=${simpleId}&qty=1`, headers: { "content-type": "application/x-www-form-urlencoded" } });
if (direct.status !== 403) fail(`没有 Referer 的直接调用没有被拒绝（${direct.status}）`);

function stripCsrf(h: string) { return h.replace(/name="csrf" value="[^"]+"/g, ""); }

console.log(failures ? `\n自检失败 ${failures} 项` : `\n全部通过：${SHOP_TASKS.length} 个任务 × ${N_SEEDS} 个种子`);
shop.site.close();
shop.sim.close();
process.exit(failures ? 1 : 0);
