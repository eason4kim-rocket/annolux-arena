// 并发压测（方案 1.4 节）：同时起 N 个互相隔离的实例（各自一个进程 + 自己的 SQLite 副本；截图模式再加各自的浏览器），
// 每个实例不停地 reset → 用 oracle 解题 → 判分，统计重置延迟、每步延迟、出错数和单实例内存。
// 用法：node harness/stress.ts [text|browser] [实例数 N] [持续分钟数]
//   例：node harness/stress.ts text 64 10
// 结果写到 runs/stress-<mode>-<N>.json
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cpus, totalmem } from "node:os";

const here = fileURLToPath(import.meta.url);

// ---------------- 子进程：一个实例 ----------------
if (process.argv[2] === "--worker") {
  const [mode, idx, deadline] = [process.argv[3], Number(process.argv[4]), Number(process.argv[5])];
  process.env.RUNS_DIR = `runs/stress/${mode}-${idx}`;
  process.env.ANNOLUX_KEEP_RUNS = "3";
  const { createShop, listen } = await import("../sites/shop/server.ts");
  const { SHOP_TASKS } = await import("../tasks/shop/index.ts");
  const { HttpSiteClient, simCall } = await import("./client.ts");
  const shop = createShop();
  const site = `http://127.0.0.1:${await listen(shop.site, 0, "127.0.0.1")}`;
  const sim = `http://127.0.0.1:${await listen(shop.sim, 0, "127.0.0.1")}`;
  const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
  let env: any = null, UiOracleClient: any = null;
  if (mode === "browser") {
    const b = await import("./browser.ts");
    UiOracleClient = (await import("./ui_oracle.ts")).UiOracleClient;
    env = await b.BrowserEnv.launch({ site, sim, viewport: idx % 2 ? "mobile" : "desktop" });
  }
  let n = 0;
  while (Date.now() < deadline) {
    const task = SHOP_TASKS[(idx * 7 + n) % SHOP_TASKS.length];
    const seed = 100000 + idx * 1000 + n;
    n++;
    try {
      const t0 = performance.now();
      if (env) await env.reset(task.id, seed); else await simCall(sim, "/reset", { task: task.id, seed });
      const t1 = performance.now();
      let actions = 0;
      let ans: unknown;
      if (env) { const c = new UiOracleClient(env); ans = await task.oracle(c, shop.episodes.current!.params); actions = c.actions.length; }
      else ans = await task.oracle(new HttpSiteClient(site), shop.episodes.current!.params);
      const t2 = performance.now();
      const g = await simCall(sim, "/grade", { answer: ans ?? undefined });
      const t3 = performance.now();
      out({ ok: true, task: task.id, reward: g.reward, reset: t1 - t0, solve: t2 - t1, grade: t3 - t2, actions });
    } catch (e: any) {
      out({ ok: false, task: task.id, error: String(e?.message ?? e).slice(0, 160) });
    }
  }
  await env?.close();
  process.exit(0);
}

// ---------------- 父进程：起 N 个实例、采样内存、汇总 ----------------
const mode = process.argv[2] === "browser" ? "browser" : "text";
const N = Number(process.argv[3] ?? 64);
const minutes = Number(process.argv[4] ?? 10);
const deadline = Date.now() + minutes * 60_000;

// 一个进程树的常驻内存（实例进程 + 它起的浏览器进程）
function treeRss(root: number): number {
  const kids = new Map<number, number[]>();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]);
    } catch {}
  }
  let sum = 0;
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    try { sum += Number(readFileSync(`/proc/${p}/status`, "utf8").match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) * 1024; } catch {}
    stack.push(...(kids.get(p) ?? []));
  }
  return sum;
}

type Ev = { ok: boolean; task: string; reward?: number; reset?: number; solve?: number; grade?: number; actions?: number; error?: string };
const events: Ev[] = [];
const procs = Array.from({ length: N }, (_, i) => {
  const p = spawn(process.execPath, ["--no-warnings", here, "--worker", mode, String(i), String(deadline)], { stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  p.stdout.on("data", (d) => { buf += d; let k; while ((k = buf.indexOf("\n")) >= 0) { try { events.push(JSON.parse(buf.slice(0, k))); } catch {} buf = buf.slice(k + 1); } });
  p.stderr.on("data", (d) => { if (!String(d).includes("ExperimentalWarning")) process.stderr.write(`[${i}] ${d}`); });
  return p;
});
const rssSamples: number[][] = Array.from({ length: N }, () => []);
const sampler = setInterval(() => procs.forEach((p, i) => p.pid && rssSamples[i].push(treeRss(p.pid))), 10_000);
const progress = setInterval(() => {
  const ok = events.filter((e) => e.ok).length;
  console.log(`${new Date().toISOString().slice(11, 19)} 已完成 ${ok} 回合，出错 ${events.length - ok}`);
}, 60_000);
await Promise.all(procs.map((p) => new Promise((r) => p.on("exit", r))));
clearInterval(sampler); clearInterval(progress);

const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const ok = events.filter((e) => e.ok);
const resets = ok.map((e) => e.reset!), solves = ok.map((e) => e.solve!), grades = ok.map((e) => e.grade!);
const steps = ok.filter((e) => e.actions).map((e) => e.solve! / e.actions!);
const maxRss = rssSamples.map((s) => Math.max(0, ...s));
const result = {
  mode, instances: N, minutes, machine: { cpus: cpus().length, cpuModel: cpus()[0]?.model, memGB: +(totalmem() / 2 ** 30).toFixed(1) },
  episodes: ok.length, errors: events.length - ok.length, errorSamples: events.filter((e) => !e.ok).slice(0, 5),
  nonOneRewards: ok.filter((e) => e.reward !== 1).length,
  episodesPerMinute: +(ok.length / minutes).toFixed(1),
  resetMs: { p50: +q(resets, 0.5).toFixed(1), p95: +q(resets, 0.95).toFixed(1), max: +Math.max(...resets).toFixed(1) },
  gradeMs: { p50: +q(grades, 0.5).toFixed(1), p95: +q(grades, 0.95).toFixed(1) },
  episodeSolveMs: { p50: +q(solves, 0.5).toFixed(0), p95: +q(solves, 0.95).toFixed(0) },
  ...(steps.length ? { stepMs: { p50: +q(steps, 0.5).toFixed(0), p95: +q(steps, 0.95).toFixed(0) } } : {}),
  rssPerInstanceMB: { median: +(q(maxRss, 0.5) / 2 ** 20).toFixed(0), max: +(Math.max(...maxRss) / 2 ** 20).toFixed(0) },
};
mkdirSync("runs", { recursive: true });
writeFileSync(`runs/stress-${mode}-${N}.json`, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1));
process.exit(0);
