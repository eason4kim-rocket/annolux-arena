// 按环境变量选站点：ANNOLUX_SITE=shop（光年集市，示例版只有这一个站点）。
// 返回的名字沿用 createShop / SHOP_TASKS，现有脚本只需改两行 import。
import type { Server } from "node:http";
import type { Task } from "../core/task.ts";
import type { EpisodeManager } from "../core/episode.ts";

export const SITE = process.env.ANNOLUX_SITE ?? "shop";
type Site = { episodes: EpisodeManager; site: Server; sim: Server; controlToken: string };
export async function loadSite(): Promise<{ createShop: () => Site; listen: (s: Server, port: number, host: string) => Promise<number>; SHOP_TASKS: Task[] }> {
  if (SITE !== "shop") throw new Error(`未知站点 ${SITE}，示例版只有 shop`);
  const s = await import("../sites/shop/server.ts");
  const t = await import("../tasks/shop/index.ts");
  return { createShop: () => s.createShop(), listen: s.listen, SHOP_TASKS: t.SHOP_TASKS };
}
