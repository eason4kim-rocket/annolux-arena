// 确定性随机数：同一个种子永远得到同一串数。不要在站点和任务代码里用 Math.random()。
import { createHmac } from "node:crypto";

export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 0x9e3779b9;
  }
  // mulberry32
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(arr: readonly T[]): T {
    if (arr.length === 0) throw new Error("pick from empty array");
    return arr[Math.floor(this.next() * arr.length)];
  }
  shuffle<T>(arr: readonly T[]): T[] {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  // 从字符串派生子种子，让不同模块互不干扰
  fork(label: string): Rng {
    let h = this.s ^ 0x811c9dc5;
    for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 0x01000193);
    return new Rng(h >>> 0);
  }
}

// 评测秘密盐：未设置或仅空白时返回空串，所有派生退回原始无盐行为（逐字节一致）
export function getSeedSalt(): string {
  const raw = process.env.ANNOLUX_SEED_SALT ?? "";
  return raw.trim() ? raw : "";
}

function hmacUint32(salt: string, input: string): number {
  return createHmac("sha256", salt).update(input).digest().readUInt32BE(0) >>> 0;
}

// 回合随机数：有盐时用 HMAC-SHA256(salt, `${taskId}:${seed}`) 派生，无盐时与 new Rng(seed).fork(taskId) 一致
export function deriveEpisodeRng(taskId: string, seed: number, salt = getSeedSalt()): Rng {
  if (!salt) return new Rng(seed).fork(taskId);
  return new Rng(hmacUint32(salt, `${taskId}:${seed}`));
}

// 真实感开关随机数：有盐时同样带盐，无盐时与 new Rng(seed).fork("realism") 一致
export function deriveRealismRng(taskId: string | null, seed: number, salt = getSeedSalt()): Rng {
  if (!salt) return new Rng(seed).fork("realism");
  return new Rng(hmacUint32(salt, `realism:${taskId ?? "free"}:${seed}`));
}

// 回合作用域：将 (taskId, seed) 绑定到数据库实例与同步 setup 上下文，供物流单号/发票号等公式派生复用
const dbScopes = new WeakMap<object, string>();
let activeEpisodeScope = "";

export function setDbScope(db: object, scope: string): void {
  dbScopes.set(db, scope);
}

export function getDbScope(db: object): string {
  return dbScopes.get(db) ?? activeEpisodeScope;
}

export function getEpisodeScope(): string {
  return activeEpisodeScope;
}

export function withEpisodeScope<T>(scope: string, fn: () => T): T {
  const prev = activeEpisodeScope;
  activeEpisodeScope = scope;
  try {
    return fn();
  } finally {
    activeEpisodeScope = prev;
  }
}
