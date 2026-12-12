// 对外的截图环境服务：一个进程 = 一个网站 + 一个浏览器 + 同一时刻一个回合。
// 要 64 路并发就起 64 个容器（见 README 的 Docker 一节），每个容器互不影响。
//
//   GET  /health                         → {ok:true}
//   GET  /tasks                          → 任务清单
//   POST /reset {task, seed, viewport?, som?, realism?}
//               → {instruction, viewport:{width,height}, screenshot, elements?}
//               viewport: desktop | mobile；som: true 打开元素编号模式；realism: ["login","popup","slow"] 或 "all"
//   POST /step  {action}                 → {screenshot, elements?, done, answer?, error?, url}  动作格式见 harness/browser.ts
//   POST /grade {answer?}                → {reward, checks, collateral, ...}                    不传 answer 就用最后一次 answer 动作的内容
//
// screenshot 是 PNG 的 base64。网站和判分接口都只在容器内部，agent 碰不到数据库。
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadSite } from "./site.ts";
const { createShop, listen, SHOP_TASKS } = await loadSite();
import { BrowserEnv, type ViewportName, VIEWPORTS } from "./browser.ts";

const shop = createShop();
const site = `http://127.0.0.1:${await listen(shop.site, 0, "127.0.0.1")}`;
const sim = `http://127.0.0.1:${await listen(shop.sim, 0, "127.0.0.1")}`;

const envs = new Map<ViewportName, BrowserEnv>();
let env: BrowserEnv | null = null;
let lastAnswer: string | undefined;
let busy = Promise.resolve();

async function getEnv(vp: ViewportName): Promise<BrowserEnv> {
  if (!envs.has(vp)) envs.set(vp, await BrowserEnv.launch({ site, sim, viewport: vp }));
  return envs.get(vp)!;
}

async function body(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}
function json(res: ServerResponse, code: number, v: unknown) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(v));
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (req.method === "GET" && path === "/health") return json(res, 200, { ok: true });
  if (req.method === "GET" && path === "/tasks")
    return json(res, 200, SHOP_TASKS.map((t) => ({ id: t.id, site: t.site, difficulty: t.difficulty, frontier: t.frontier, max_steps: t.maxSteps, template: t.template })));
  if (req.method !== "POST") return json(res, 404, { error: "not found" });
  const b = await body(req);
  if (path === "/reset") {
    const vp = (b.viewport ?? "desktop") as ViewportName;
    if (!VIEWPORTS[vp]) return json(res, 400, { error: `viewport 只能是 ${Object.keys(VIEWPORTS).join(" / ")}` });
    if (!SHOP_TASKS.some((t) => t.id === b.task)) return json(res, 400, { error: `未知任务 ${b.task}` });
    env = await getEnv(vp);
    lastAnswer = undefined;
    return json(res, 200, await env.reset(b.task, Number(b.seed ?? 0), { som: !!b.som, realism: b.realism ?? [] }));
  }
  if (!env) return json(res, 409, { error: "先调用 /reset" });
  if (path === "/step") {
    const r = await env.step(b.action ?? {});
    if (r.done) lastAnswer = r.answer;
    return json(res, 200, r);
  }
  if (path === "/grade") return json(res, 200, await env.grade(b.answer ?? lastAnswer));
  return json(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  // 同一个环境的请求按顺序处理
  busy = busy.then(() => handle(req, res)).catch((e) => json(res, 500, { error: String(e?.message ?? e) }));
});
const port = Number(process.env.ENV_PORT ?? 8090);
const host = process.env.ENV_HOST ?? "127.0.0.1";
server.listen(port, host, () => console.log(`Annolux Arena 截图环境已启动 http://${host}:${port}（任务 ${SHOP_TASKS.length} 个，视口 desktop / mobile）`));

const shutdown = async () => { for (const e of envs.values()) await e.close(); process.exit(0); };
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
