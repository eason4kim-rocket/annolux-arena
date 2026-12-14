// 物流信息：快递公司和运单号都是虚构的，由订单号确定性地算出，同一订单永远相同。
// 设置 ANNOLUX_SEED_SALT 时，快递公司和运单号改由 HMAC(salt, 作用域:订单号) 派生，防止从公式反推。
import { createHmac } from "node:crypto";
import { tlist } from "../../core/i18n.ts";
import { getEpisodeScope, getSeedSalt } from "../../core/rng.ts";

export const CARRIERS = tlist("carriers", ["顺达快递", "云路速运", "邻里快运", "中邦物流"]);
const PREFIX = ["SD", "YL", "LL", "ZB"];

function saltedLogistics(orderId: number, salt: string, scope: string): { idx: number; num: number } {
  const digest = createHmac("sha256", salt).update(`logistics:${scope}:${orderId}`).digest();
  const idx = digest.readUInt32BE(0) % CARRIERS.length;
  const num = 1000000000 + (digest.readUInt32BE(4) % 899999999);
  return { idx, num };
}

export function carrierFor(orderId: number, scope?: string): string {
  const salt = getSeedSalt();
  if (!salt) return CARRIERS[orderId % CARRIERS.length];
  const { idx } = saltedLogistics(orderId, salt, scope ?? getEpisodeScope());
  return CARRIERS[idx];
}

export function trackingFor(orderId: number, scope?: string): string {
  const salt = getSeedSalt();
  if (!salt) return PREFIX[orderId % PREFIX.length] + String(1000000000 + ((orderId * 48271 + 12345) % 899999999));
  const { idx, num } = saltedLogistics(orderId, salt, scope ?? getEpisodeScope());
  return PREFIX[idx] + String(num);
}
// 种子脚本里批量回填用的 SQL 表达式（和上面两个函数在无盐时的结果一致）
export const CARRIER_SQL = `CASE id % 4 ${CARRIERS.map((c, i) => `WHEN ${i} THEN '${c.replace(/'/g, "''")}'`).join(" ")} END`;
export const TRACKING_SQL = `CASE id % 4 ${PREFIX.map((p, i) => `WHEN ${i} THEN '${p}'`).join(" ")} END || CAST(1000000000 + ((id * 48271 + 12345) % 899999999) AS TEXT)`;
