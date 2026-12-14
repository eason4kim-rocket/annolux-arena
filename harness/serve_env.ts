// 对外的截图环境服务：一个进程 = 一个网站 + 一个浏览器 + 同一时刻一个回合。
// 要 64 路并发就起 64 个容器（见 README 的 Docker 一节），每个容器互不影响。
//
//   GET  /health                         → {ok:true}
//   GET  /tasks                          → 任务清单（需 Bearer 令牌）
//   POST /reset {task, seed, viewport?, som?, realism?}
//               → {instruction, viewport:{width,height}, screenshot, elements?}（需 Bearer 令牌）
//               viewport: desktop | mobile；som: true 打开元素编号模式；realism: ["login","popup","slow"] 或 "all"
//   POST /step  {action}                 → {screenshot, elements?, done, answer?, error?, url}  动作格式见 harness/browser.ts
//   POST /grade {answer?}                → {reward, checks, collateral, ...}（需 Bearer 令牌；每回合仅允许调用一次，之后锁定直到下次 /reset）
//
// screenshot 是 PNG 的 base64。网站和判分接口都只在容器内部，agent 碰不到数据库。
// 默认仅监听 127.0.0.1；监听非回环地址时必须显式设置环境变量 ANNOLUX_CONTROL_TOKEN，否则拒绝启动。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getControlToken, hasExplicitControlToken, isControlPath, isLoopbackHost, unauthorized, verifyControlToken } from "../core/control.ts";
import { loadSite } from "./site.ts";
import { BrowserEnv, type ViewportName, VIEWPORTS } from "./browser.ts";

export type EnvLike = {
  reset(task: string, seed: number, opts?: { som?: boolean; realism?: string[] | string }): Promise<any>;
  step(action: any): Promise<any>;
  grade(answer?: string): Promise<any>;
  close(): Promise<void>;
};

async function body(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}
function json(res: ServerResponse, code: number, v: unknown) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(v));
}

export async function createEnvServer(opts: {
  controlToken?: string;
  createEnv?: (vp: ViewportName, site: string, sim: string, simToken: string) => Promise<EnvLike>;
} = {}): Promise<{ server: Server; site: string; sim: string; controlToken: string; taskCount: number; close: () => Promise<void> }> {
  const { createShop, listen, SHOP_TASKS } = await loadSite();
  const controlToken = opts.controlToken ?? getControlToken();
  const shop = createShop();
  const site = `http://127.0.0.1:${await listen(shop.site, 0, "127.0.0.1")}`;
  const sim = `http://127.0.0.1:${await listen(shop.sim, 0, "127.0.0.1")}`;

  const envs = new Map<ViewportName, EnvLike>();
  let env: EnvLike | null = null;
  let lastAnswer: string | undefined;
  let episodeGraded = false;
  let busy = Promise.resolve();

  async function getEnv(vp: ViewportName): Promise<EnvLike> {
    if (!envs.has(vp)) {
      const created = opts.createEnv
        ? await opts.createEnv(vp, site, sim, shop.controlToken)
        : await BrowserEnv.launch({ site, sim, viewport: vp, controlToken: shop.controlToken });
      envs.set(vp, created);
    }
    return envs.get(vp)!;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "GET" && path === "/health") return json(res, 200, { ok: true });
    if (isControlPath(path) && !verifyControlToken(req, controlToken)) return unauthorized(res);
    if (req.method === "GET" && path === "/tasks")
      return json(res, 200, SHOP_TASKS.map((t) => ({ id: t.id, site: t.site, difficulty: t.difficulty, frontier: t.frontier, max_steps: t.maxSteps, template: t.template })));
    if (req.method !== "POST") return json(res, 404, { error: "not found" });
    const b = await body(req);
    if (path === "/reset") {
      const vp = (b.viewport ?? "desktop") as ViewportName;
      if (!VIEWPORTS[vp]) return json(res, 400, { error: `viewport 只能是 ${Object.keys(VIEWPORTS).join(" / ")}` });
      if (!SHOP_TASKS.some((t) => t.id === b.task)) return json(res, 400, { error: `未知任务 ${b.task}` });
      const nextEnv = await getEnv(vp);
      const r = await nextEnv.reset(b.task, Number(b.seed ?? 0), { som: !!b.som, realism: b.realism ?? [] });
      env = nextEnv;
      lastAnswer = undefined;
      episodeGraded = false;
      return json(res, 200, r);
    }
    if (!env) return json(res, 409, { error: "先调用 /reset" });
    if (episodeGraded && (path === "/step" || path === "/grade")) {
      return json(res, 409, { error: "本回合已判分并锁定，请先调用 /reset" });
    }
    if (path === "/step") {
      const r = await env.step(b.action ?? {});
      if (r.done) lastAnswer = r.answer;
      return json(res, 200, r);
    }
    if (path === "/grade") {
      episodeGraded = true;
      return json(res, 200, await env.grade(b.answer ?? lastAnswer));
    }
    return json(res, 404, { error: "not found" });
  }

  const server = createServer((req, res) => {
    // 同一个环境的请求按顺序处理
    busy = busy.then(() => handle(req, res)).catch((e) => json(res, 500, { error: String(e?.message ?? e) }));
  });

  const closeServer = (s: Server) => new Promise<void>((done) => (s.listening ? s.close(() => done()) : done()));
  const close = async () => {
    for (const e of envs.values()) await e.close();
    await Promise.all([closeServer(server), closeServer(shop.site), closeServer(shop.sim)]);
  };
  return { server, site, sim, controlToken, taskCount: SHOP_TASKS.length, close };
}

function isMain(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]); }
  catch { return fileURLToPath(metaUrl) === resolve(process.argv[1]); }
}

if (isMain(import.meta.url)) {
  const rawPort = process.env.ENV_PORT?.trim();
  const port = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : 8090;
  const host = process.env.ENV_HOST?.trim() || "127.0.0.1";
  if (!isLoopbackHost(host) && !hasExplicitControlToken()) {
    console.error(`拒绝启动：监听非回环地址 ${host} 时必须显式设置环境变量 ANNOLUX_CONTROL_TOKEN`);
    process.exit(1);
  }
  const app = await createEnvServer();
  app.server.listen(port, host, () => {
    const boundPort = (app.server.address() as any).port;
    console.log(`Annolux Arena 截图环境已启动 http://${host}:${boundPort}（任务 ${app.taskCount} 个，视口 desktop / mobile）`);
  });
  const shutdown = async () => { await app.close(); process.exit(0); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
