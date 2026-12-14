// 文本环境服务（不需要浏览器）：给 verifiers / prime-rl 这类训练框架用，一个进程跑一个回合。
// 模型的原始回复直接发过来，服务端负责解析动作、操作页面、返回下一轮要给模型看的文字。
//
//   POST /reset {task, seed}   → {instruction, system, prompt, observation, user}（需 Bearer 令牌）
//   POST /act   {reply}        → {prompt, done, answer?, error?, action?, observation, user}
//     prompt = 多轮对话里下一轮的用户消息（只含这一步的结果和新页面）
//     user   = 无状态模式下这一步完整的用户消息（要求 + 最近 10 步动作 + 当前页面），训练小模型用这个
//   POST /grade {answer?}      → {reward, checks, violations, ...}（需 Bearer 令牌；每回合仅允许一次，之后锁定直到下次 /reset）
//   GET  /health
//
// 另有离线模式，不起服务，直接打印每个（任务，种子）的首轮提示，给 verifiers 的 taskset 用：
//   node harness/serve_text.ts --prompts shop.S01,shop.S02 1000 50     （任务留空或写 all = 全部）
// 启动后会在标准输出打印一行 JSON：{"port": 端口号}，调用方据此连接。
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getControlToken, isControlPath, unauthorized, verifyControlToken } from "../core/control.ts";
import { loadSite } from "./site.ts";
const { createShop, listen, SHOP_TASKS } = await loadSite();
import { TextBrowser } from "./textenv.ts";
import { simCall } from "./client.ts";
import { t } from "../core/i18n.ts";
import { SYSTEM_PROMPT, ASK, firstTurn, parseAction, statelessTurn, historyLine } from "./agent_prompt.ts";

const controlToken = getControlToken();
const shop = createShop();
const site = `http://127.0.0.1:${await listen(shop.site, 0, "127.0.0.1")}`;
const sim = `http://127.0.0.1:${await listen(shop.sim, 0, "127.0.0.1")}`;

async function start(task: string, seed: number) {
  const r = await simCall(sim, "/reset", { task, seed }, controlToken);
  const browser = new TextBrowser(site);
  const obs = await browser.open("/");
  return { browser, instruction: r.instruction as string, observation: obs, prompt: firstTurn(r.instruction, obs) };
}

if (process.argv[2] === "--prompts") {
  const sel = process.argv[3] ?? "all";
  const tasks = !sel || sel === "all" ? SHOP_TASKS : SHOP_TASKS.filter((t) => sel.split(",").includes(t.id));
  const from = Number(process.argv[4] ?? 1000), n = Number(process.argv[5] ?? 10);
  const lines: string[] = [];
  for (const t of tasks) for (let seed = from; seed < from + n; seed++) {
    const s = await start(t.id, seed);
    lines.push(JSON.stringify({ task: t.id, difficulty: t.difficulty, max_steps: t.maxSteps ?? null, seed, instruction: s.instruction, system: SYSTEM_PROMPT, prompt: s.prompt }));
  }
  // 输出可能很大：等写完再退出，否则管道里的内容会被截断
  process.stdout.write(lines.join("\n") + "\n", () => process.exit(0));
  await new Promise(() => {});
}

let browser: TextBrowser | null = null;
let step = 0;
let instruction = "";
let history: string[] = [];
let lastAnswer: string | undefined;
let episodeGraded = false;

async function body(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}
const json = (res: ServerResponse, code: number, v: unknown) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(v)); };

async function handle(req: IncomingMessage, res: ServerResponse) {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/health") return json(res, 200, { ok: true });
  if (isControlPath(path) && !verifyControlToken(req, controlToken)) return unauthorized(res);
  if (req.method !== "POST") return json(res, 404, { error: "not found" });
  const b = await body(req);
  if (path === "/reset") {
    if (!SHOP_TASKS.some((t) => t.id === b.task)) return json(res, 400, { error: `未知任务 ${b.task}` });
    const s = await start(b.task, Number(b.seed ?? 0));
    browser = s.browser; step = 0; lastAnswer = undefined; instruction = s.instruction; history = []; episodeGraded = false;
    return json(res, 200, { instruction: s.instruction, system: SYSTEM_PROMPT, prompt: s.prompt, observation: s.observation, user: statelessTurn(instruction, history, s.observation) });
  }
  if (!browser) return json(res, 409, { error: "先调用 /reset" });
  if (episodeGraded && (path === "/act" || path === "/grade")) {
    return json(res, 409, { error: "本回合已判分并锁定，请先调用 /reset" });
  }
  if (path === "/act") {
    step++;
    const act = parseAction(String(b.reply ?? ""));
    const cur = browser.render();
    if (!act) {
      history.push(historyLine(step, null));
      return json(res, 200, { done: false, error: "parse", observation: cur, user: statelessTurn(instruction, history, cur),
        prompt: `${t("第{0}步：没能从你的回复里读出 JSON 动作。每一步只输出一个 JSON 动作。", step)}\n\n${ASK}` });
    }
    const label = browser.describe(act.id);
    const r = await browser.step(act);
    history.push(historyLine(step, act, r.error, label, browser.url));
    if (r.done) { lastAnswer = r.answer; return json(res, 200, { done: true, answer: r.answer, action: act, prompt: "", observation: r.observation, user: "" }); }
    const head = r.error ? t("第{0}步 {1} 失败：{2}", step, JSON.stringify(act), r.error) : t("第{0}步 {1} 已执行。", step, JSON.stringify(act));
    const obs = r.error ? `${t("上一步失败：{0}", r.error)}\n${r.observation}` : r.observation;
    return json(res, 200, { done: false, action: act, error: r.error, observation: r.observation,
      user: statelessTurn(instruction, history, obs), prompt: `${head}\n\n${r.observation}\n\n${ASK}` });
  }
  if (path === "/grade") {
    episodeGraded = true;
    return json(res, 200, await simCall(sim, "/grade", { answer: b.answer ?? lastAnswer }, controlToken));
  }
  return json(res, 404, { error: "not found" });
}

let busy = Promise.resolve();
const server = createServer((req, res) => { busy = busy.then(() => handle(req, res)).catch((e) => json(res, 500, { error: String(e?.message ?? e) })); });
server.listen(Number(process.env.TEXT_PORT ?? 0), "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ port: (server.address() as any).port }) + "\n");
});
process.on("SIGTERM", () => process.exit(0));
