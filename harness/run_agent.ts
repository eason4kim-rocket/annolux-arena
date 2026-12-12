// 基线评测：用任意 OpenAI 兼容接口的模型（本机 Ollama、vLLM、各家 API）在文本浏览器环境里跑任务并判分。
// 例：node harness/run_agent.ts --base http://localhost:11434/v1 --model qwen2.5:7b --tasks all --seeds 3
//     API 密钥从环境变量 OPENAI_API_KEY 读取（本机 Ollama / vLLM 不需要）。
// 输出：runs/eval/<模型>-<时间>.jsonl（每回合一行，含完整轨迹）和终端里的成功率汇总。
import { mkdirSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadSite } from "./site.ts";
const { createShop, listen, SHOP_TASKS } = await loadSite();
import { TextBrowser, type Action } from "./textenv.ts";
import { simCall } from "./client.ts";
import { SYSTEM_PROMPT as SYSTEM, parseAction, statelessTurn, historyLine } from "./agent_prompt.ts";

const { values: a } = parseArgs({ options: {
  base: { type: "string", default: "http://localhost:11434/v1" },
  model: { type: "string", default: "qwen2.5:7b" },
  tasks: { type: "string", default: "all" },
  seeds: { type: "string", default: "3" },
  "seed-start": { type: "string", default: "1000" }, // 评测种子和自检种子（1 起）分开
  "max-steps": { type: "string", default: "30" },
  temperature: { type: "string", default: "0" },
} });

type Msg = { role: "system" | "user" | "assistant"; content: string };

async function chat(messages: Msg[]): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try { return await chatOnce(messages); } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((ok) => setTimeout(ok, 2000 * attempt));
    }
  }
}
async function chatOnce(messages: Msg[]): Promise<string> {
  const r = await fetch(`${a.base!.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(process.env.OPENAI_API_KEY ? { authorization: `Bearer ${process.env.OPENAI_API_KEY}` } : {}) },
    body: JSON.stringify({ model: a.model, messages, temperature: Number(a.temperature), max_tokens: 400 }),
  });
  if (!r.ok) throw new Error(`模型接口出错 ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j: any = await r.json();
  return String(j.choices?.[0]?.message?.content ?? "");
}

// Wilson 95% 置信区间
function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96, p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), w = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(c - w) / d, (c + w) / d];
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "runs/eval");
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${a.model!.replace(/[^\w.-]+/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);

const shop = createShop();
const site = `http://127.0.0.1:${await listen(shop.site, 0, "127.0.0.1")}`;
const sim = `http://127.0.0.1:${await listen(shop.sim, 0, "127.0.0.1")}`;
const tasks = a.tasks === "all" ? SHOP_TASKS : SHOP_TASKS.filter((t) => a.tasks!.split(",").includes(t.id));
const seeds = Array.from({ length: Number(a.seeds) }, (_, i) => Number(a["seed-start"]) + i);
const maxSteps = Number(a["max-steps"]);
const results: { task: string; reward: number }[] = [];

for (const task of tasks) for (const seed of seeds) {
  const r = await simCall(sim, "/reset", { task: task.id, seed });
  const browser = new TextBrowser(site);
  let obs = await browser.open("/");
  const history: string[] = [];
  const traj: unknown[] = [];
  let answer: string | undefined;
  let steps = 0;
  const limit = Math.max(task.maxSteps ?? 0, maxSteps); // 长程模板有自己更宽的上限
  for (; steps < limit; steps++) {
    const messages: Msg[] = [
      { role: "system", content: SYSTEM },
      { role: "user", content: statelessTurn(r.instruction, history, obs) },
    ];
    const out = await chat(messages);
    const act = parseAction(out);
    if (!act) { history.push(historyLine(steps + 1, null)); traj.push({ out, error: "parse" }); continue; }
    const label = browser.describe(act.id);
    const res = await browser.step(act);
    traj.push({ out, action: act, error: res.error, url: browser.url });
    history.push(historyLine(steps + 1, act, res.error, label, browser.url));
    obs = res.error ? `上一步失败：${res.error}\n${res.observation}` : res.observation;
    if (res.done) { answer = res.answer; steps++; break; }
  }
  const g = await simCall(sim, "/grade", { answer });
  results.push({ task: task.id, reward: g.reward });
  appendFileSync(outFile, JSON.stringify({ task: task.id, seed, model: a.model, instruction: r.instruction, steps, answer, reward: g.reward, checks: g.checks, violations: g.violations, trajectory: traj }) + "\n");
  console.log(`${task.id} seed=${seed} reward=${g.reward} steps=${steps}${g.reward ? "" : "  未通过：" + [...g.checks.filter((c: any) => !c.pass).map((c: any) => c.name), ...g.violations].join("；").slice(0, 60)}`);
}

const k = results.reduce((s, r) => s + r.reward, 0);
const [lo, hi] = wilson(k, results.length);
console.log(`\n模型 ${a.model}：成功率 ${(100 * k / results.length).toFixed(1)}%（${k}/${results.length}，95% 置信区间 ${(100 * lo).toFixed(1)}–${(100 * hi).toFixed(1)}%）`);
for (const t of tasks) {
  const rs = results.filter((r) => r.task === t.id);
  console.log(`  ${t.id}（${t.difficulty}）${rs.reduce((s, r) => s + r.reward, 0)}/${rs.length}`);
}
console.log(`轨迹已写入 ${outFile}`);
shop.site.close(); shop.sim.close();
process.exit(0);
