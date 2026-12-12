// 物流信息：快递公司和运单号都是虚构的，由订单号确定性地算出，同一订单永远相同。
import { tlist } from "../../core/i18n.ts";
export const CARRIERS = tlist("carriers", ["顺达快递", "云路速运", "邻里快运", "中邦物流"]);
const PREFIX = ["SD", "YL", "LL", "ZB"];

export function carrierFor(orderId: number): string {
  return CARRIERS[orderId % CARRIERS.length];
}
export function trackingFor(orderId: number): string {
  return PREFIX[orderId % PREFIX.length] + String(1000000000 + ((orderId * 48271 + 12345) % 899999999));
}
// 种子脚本里批量回填用的 SQL 表达式（和上面两个函数结果一致）
export const CARRIER_SQL = `CASE id % 4 ${CARRIERS.map((c, i) => `WHEN ${i} THEN '${c.replace(/'/g, "''")}'`).join(" ")} END`;
export const TRACKING_SQL = `CASE id % 4 ${PREFIX.map((p, i) => `WHEN ${i} THEN '${p}'`).join(" ")} END || CAST(1000000000 + ((id * 48271 + 12345) % 899999999) AS TEXT)`;
