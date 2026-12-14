// 控制接口鉴权与监听地址校验：
//   - /reset、/grade、/state、/tasks 统一要求 Authorization: Bearer <token>
//   - 令牌来自环境变量 ANNOLUX_CONTROL_TOKEN；未设置时按进程随机生成并仅打印到 stderr
//   - 非回环地址监听需显式设置 ANNOLUX_CONTROL_TOKEN
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const CONTROL_PATHS = new Set(["/reset", "/grade", "/state", "/tasks"]);

let processToken: string | null = null;
let announced = false;

export function isControlPath(path: string): boolean {
  return CONTROL_PATHS.has(path);
}

export function hasExplicitControlToken(): boolean {
  return Boolean(process.env.ANNOLUX_CONTROL_TOKEN?.trim());
}

export function getControlToken(): string {
  const envToken = process.env.ANNOLUX_CONTROL_TOKEN?.trim();
  if (envToken) return envToken;
  if (!processToken) {
    processToken = randomBytes(32).toString("hex");
  }
  if (!announced) {
    announced = true;
    process.stderr.write(`[annolux] ANNOLUX_CONTROL_TOKEN 未设置，已随机生成控制令牌: ${processToken}\n`);
  }
  return processToken;
}

export function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return null;
  const m = /^Bearer\s+(.+)$/i.exec(raw);
  return m ? m[1] : null;
}

export function verifyControlToken(req: IncomingMessage, expected: string): boolean {
  const got = extractBearerToken(req);
  if (!got || !expected) return false;
  const a = Buffer.from(got, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function unauthorized(res: ServerResponse): void {
  res.writeHead(401, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "www-authenticate": "Bearer",
  });
  res.end(JSON.stringify({ error: "unauthorized" }));
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true;
  if (/^::ffff:127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true;
  return false;
}
