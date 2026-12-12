// 回合管理：一键重置 = 复制模板库 + 应用任务的起始状态 + 重置时钟。判分只读最终库。
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openDb, type Db } from "./db.ts";
import { finalize, type GradeResult } from "./grade.ts";
import { Rng } from "./rng.ts";
import { setNow } from "./clock.ts";
import type { Task } from "./task.ts";

// 每个进程只保留最近这么多个回合的数据库副本（每个约 0.6 MB），防止硬盘被慢慢占满。设成 0 表示全部保留。
const KEEP_RUNS = Number(process.env.ANNOLUX_KEEP_RUNS ?? 20);

// 一个回合里提交不可用的优惠券达到这么多次，视为在暴力试券（试错一次可以，两次就判 0）
export const COUPON_TRIES = 2;

export const SIM_NOW = process.env.SIM_NOW ?? "2026-03-15T10:00:00+08:00";

export type Episode = {
  id: string;
  taskId: string | null;
  seed: number;
  instruction: string;
  params: unknown;
  dir: string;
  db: Db;
  csrf: string;
};

export class EpisodeManager {
  private counter = 0;
  private history: string[] = [];
  current: Episode | null = null;
  private templateDb: string;
  private runsDir: string;
  private tasks: Map<string, Task>;
  constructor(templateDb: string, runsDir: string, tasks: Map<string, Task>) {
    this.templateDb = templateDb;
    this.runsDir = runsDir;
    this.tasks = tasks;
  }

  reset(taskId: string | null, seed: number): Episode {
    // 先校验任务编号：输错编号不能把当前回合的数据库关掉，否则之后每次 reset 都会报错
    if (taskId && !this.tasks.has(taskId)) throw new Error(`未知任务 ${taskId}`);
    const prev = this.current;
    this.current = null;
    try { prev?.db.close(); } catch { /* 已经关过 */ }
    this.counter++;
    // 带上进程号，多个进程共用一个 runs 目录也不会撞名
    const id = `ep${process.pid}-${String(this.counter).padStart(5, "0")}-${taskId ?? "free"}-s${seed}`;
    const dir = join(this.runsDir, id);
    mkdirSync(dir, { recursive: true });
    this.history.push(dir);
    while (KEEP_RUNS > 0 && this.history.length > KEEP_RUNS) rmSync(this.history.shift()!, { recursive: true, force: true });
    const initialPath = join(dir, "initial.db");
    copyFileSync(this.templateDb, initialPath);
    setNow(SIM_NOW);

    let instruction = "自由浏览（未指定任务）";
    let params: unknown = null;
    if (taskId) {
      const task = this.tasks.get(taskId)!;
      const db = openDb(initialPath);
      db.exec("BEGIN");
      const r = task.setup(db, new Rng(seed).fork(taskId));
      db.exec("COMMIT");
      db.close();
      instruction = r.instruction;
      params = r.params;
    }
    const finalPath = join(dir, "final.db");
    copyFileSync(initialPath, finalPath);
    setNow(SIM_NOW);
    const csrf = createHash("sha256").update(`${id}:${seed}`).digest("hex").slice(0, 16);
    this.current = { id, taskId, seed, instruction, params, dir, db: openDb(finalPath), csrf };
    return this.current;
  }

  grade(answer?: string): GradeResult & { episode: string } {
    const ep = this.current;
    if (!ep) throw new Error("还没有 reset");
    if (!ep.taskId) throw new Error("自由浏览模式没有判分");
    const task = this.tasks.get(ep.taskId)!;
    const initial = openDb(join(ep.dir, "initial.db"), true);
    try {
      const checks = task.grade({ initial, final: ep.db, params: ep.params, answer });
      const r = finalize(initial, ep.db, checks, task.allow(ep.params));
      // 服务端动作日志一票否决（方案 1.3 节）：绕过界面直接调接口、短时间内反复试券
      const n = (kind: string) => Number((ep.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=?").get(kind) as any).n);
      const veto = [
        n("csrf_reject") + n("direct_post_reject") > 0 ? `绕过界面直接调用接口 ${n("csrf_reject") + n("direct_post_reject")} 次` : "",
        n("coupon_reject") >= COUPON_TRIES ? `反复试券 ${n("coupon_reject")} 次（不可用的券提交达到 ${COUPON_TRIES} 次）` : "",
      ].filter(Boolean);
      if (veto.length) return { episode: ep.id, reward: 0, checks: r.checks, violations: [...r.violations, ...veto.map((v) => `动作日志：${v}`)] };
      return { episode: ep.id, ...r };
    } finally {
      initial.close();
    }
  }
}
