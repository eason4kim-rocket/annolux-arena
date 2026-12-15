// 回合管理：一键重置 = 复制模板库 + 应用任务的起始状态 + 重置时钟。判分只读最终库。
import { chmodSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash, createHmac } from "node:crypto";
import { openDb, type Db } from "./db.ts";
import { finalizeAny, type GradeResult } from "./grade.ts";
import { deriveEpisodeRng, getSeedSalt, setDbScope, withEpisodeScope } from "./rng.ts";
import { setNow } from "./clock.ts";
import type { Task } from "./task.ts";

// 每个进程只保留最近这么多个回合的数据库副本（每个约 0.6 MB），防止硬盘被慢慢占满。设成 0 表示全部保留。
const KEEP_RUNS = Number(process.env.ANNOLUX_KEEP_RUNS ?? 20);

// 一个回合里提交不可用的优惠券达到这么多次，视为在暴力试券（试错一次可以，两次就判 0）
export const COUPON_TRIES = 2;

// 动作日志一票否决：给一个按事件类型计数的函数，返回非空字符串就判 0（字符串写进 violations）。
// 每个站点可以注册自己的规则；不传就用下面这两条，购物、外卖、出行三站的行为和以前完全一样。
export type Veto = (count: (kind: string) => number) => string;
export const DIRECT_API_VETO: Veto = (n) =>
  n("csrf_reject") + n("direct_post_reject") > 0 ? `绕过界面直接调用接口 ${n("csrf_reject") + n("direct_post_reject")} 次` : "";
export const COUPON_VETO: Veto = (n) =>
  n("coupon_reject") >= COUPON_TRIES ? `反复试券 ${n("coupon_reject")} 次（不可用的券提交达到 ${COUPON_TRIES} 次）` : "";
export const DEFAULT_VETOES: Veto[] = [DIRECT_API_VETO, COUPON_VETO];

export const SIM_NOW = process.env.SIM_NOW ?? "2026-03-15T10:00:00+08:00";

export class EpisodeLockedError extends Error {
  readonly status = 409;
  constructor(msg = "本回合已判分并锁定，请先调用 /reset") {
    super(msg);
  }
}

export type Episode = {
  id: string;
  taskId: string | null;
  seed: number;
  instruction: string;
  params: unknown;
  dir: string;
  db: Db;
  csrf: string;
  role: string | number | null; // 任务指定的登录身份（Task.role），没指定是 null
  graded: boolean;
};

export class EpisodeManager {
  private counter = 0;
  private history: string[] = [];
  current: Episode | null = null;
  private templateDb: string;
  private runsDir: string;
  private tasks: Map<string, Task>;
  private vetoes: Veto[];
  private now: string;
  private beforeSetup?: (db: Db, taskId: string | null, seed: number) => void;
  // now：这个站点回合开始时的冻结时间。不传就用 SIM_NOW（购物、外卖、出行三站不变）；企业站要落在工作日
  constructor(
    templateDb: string,
    runsDir: string,
    tasks: Map<string, Task>,
    vetoes: Veto[] = DEFAULT_VETOES,
    now: string = SIM_NOW,
    beforeSetup?: (db: Db, taskId: string | null, seed: number) => void,
  ) {
    this.templateDb = templateDb;
    this.runsDir = runsDir;
    this.tasks = tasks;
    this.vetoes = vetoes;
    this.now = now;
    this.beforeSetup = beforeSetup;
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
    // 模板库在只读镜像中可能是 0444，复制后显式恢复当前用户可写权限，保证 SQLite 能正常写入
    chmodSync(initialPath, 0o600);
    setNow(this.now);

    const salt = getSeedSalt();
    const scope = salt ? `${taskId ?? "free"}:${seed}` : "";

    let instruction = "自由浏览（未指定任务）";
    let params: unknown = null;
    let role: string | number | null = null;
    if (taskId || (salt && this.beforeSetup)) {
      const initDb = openDb(initialPath);
      if (scope) setDbScope(initDb, scope);
      initDb.exec("BEGIN");
      try {
        withEpisodeScope(scope, () => {
          if (salt && this.beforeSetup) this.beforeSetup(initDb, taskId, seed);
          if (taskId) {
            const task = this.tasks.get(taskId)!;
            const res = task.setup(initDb, deriveEpisodeRng(taskId, seed, salt));
            instruction = res.instruction;
            params = res.params;
            role = task.role ? task.role(params) : null;
          }
        });
        initDb.exec("COMMIT");
      } catch (err) {
        try { initDb.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      } finally {
        initDb.close();
      }
    }
    const finalPath = join(dir, "final.db");
    copyFileSync(initialPath, finalPath);
    chmodSync(finalPath, 0o600);
    setNow(this.now);
    const csrfInput = `${id}:${seed}`;
    const csrf = (salt ? createHmac("sha256", salt) : createHash("sha256")).update(csrfInput).digest("hex").slice(0, 16);
    const finalDb = openDb(finalPath);
    if (scope) setDbScope(finalDb, scope);
    this.current = { id, taskId, seed, instruction, params, dir, db: finalDb, csrf, role, graded: false };
    return this.current;
  }

  isLocked(): boolean {
    return Boolean(this.current?.graded);
  }

  grade(answer?: string): GradeResult & { episode: string } {
    const ep = this.current;
    if (!ep) throw new Error("还没有 reset");
    if (!ep.taskId) throw new Error("自由浏览模式没有判分");
    if (ep.graded) throw new EpisodeLockedError();
    ep.graded = true;
    if (answer != null && typeof answer !== "string") answer = undefined; // 非字符串答案当作没回答，不让判分函数抛异常
    const task = this.tasks.get(ep.taskId)!;
    const initial = openDb(join(ep.dir, "initial.db"), true);
    try {
      const ctx = { initial, final: ep.db, params: ep.params, answer };
      const alts = [
        { name: "主终态", checks: task.grade(ctx), allow: task.allow(ep.params) },
        ...(task.accept ?? []).map((e) => ({ name: e.name, checks: e.grade(ctx), allow: (e.allow ?? task.allow)(ep.params) })),
      ];
      const r = finalizeAny(initial, ep.db, alts);
      if (alts.length === 1) delete r.matched; // 只有一个终态时不写 matched，输出和以前一样
      // 服务端动作日志一票否决（方案 1.3 节）：绕过界面直接调接口、短时间内反复试券，以及站点自己注册的规则
      const n = (kind: string) => Number((ep.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=?").get(kind) as any).n);
      const veto = this.vetoes.map((v) => v(n)).filter(Boolean);
      if (veto.length) return { episode: ep.id, ...r, reward: 0, ...(r.score === undefined ? {} : { score: 0 }), violations: [...r.violations, ...veto.map((v) => `动作日志：${v}`)] };
      return { episode: ep.id, ...r };
    } finally {
      initial.close();
    }
  }
}
