// 截图模式自检：每个任务 × 每个种子 × 桌面/手机，oracle 只用坐标动作操作界面，必须拿满分；
// 什么都不做必须 0 分。顺手把每个任务的起始截图存到 runs/screens/ 方便人看。
// 用法：node harness/browser_selfcheck.ts [每个任务的种子数，默认 2] [desktop,mobile] [任务前缀过滤]
import { mkdirSync, writeFileSync } from "node:fs";
import { loadSite } from "./site.ts";
const { createShop, listen, SHOP_TASKS } = await loadSite();
import { BrowserEnv, type ViewportName } from "./browser.ts";
import { UiOracleClient } from "./ui_oracle.ts";

const N_SEEDS = Number(process.argv[2] ?? 2);
const VIEWS = (process.argv[3] ?? "desktop,mobile").split(",") as ViewportName[];
const FILTER = process.argv[4] ?? "";
const REALISM = process.env.REALISM ?? ""; // 例如 REALISM=login,popup,slow
const SOM = process.env.SOM === "1"; // SOM=1：元素编号模式，oracle 优先用 click_element

const shop = createShop();
const site = `http://127.0.0.1:${await listen(shop.site, 0, "127.0.0.1")}`;
const sim = `http://127.0.0.1:${await listen(shop.sim, 0, "127.0.0.1")}`;
mkdirSync("runs/screens", { recursive: true });

let failures = 0, runs = 0, totalActions = 0, somClicks = 0;
const t0 = Date.now();
for (const vp of VIEWS) {
  const env = await BrowserEnv.launch({ site, sim, viewport: vp });
  console.log(`== ${vp} ${env.size.width}×${env.size.height}`);
  for (const task of SHOP_TASKS) {
    if (FILTER && !task.id.includes(FILTER)) continue;
    const counts: number[] = [];
    const before = failures;
    for (let seed = 1; seed <= N_SEEDS; seed++) {
      runs++;
      const r = await env.reset(task.id, seed, { realism: REALISM, som: SOM });
      if (seed === 1) writeFileSync(`runs/screens/${task.id}-${vp}.png`, Buffer.from(r.screenshot, "base64"));
      const client = new UiOracleClient(env);
      try {
        const ans = await task.oracle(client, shop.episodes.current!.params);
        const g = await env.grade(ans ?? undefined);
        if (g.reward !== 1) { failures++; console.log(`  ✗ ${task.id} seed ${seed} oracle 没拿满分: ${JSON.stringify(g.checks?.filter((c: any) => !c.pass) ?? g)}`); }
      } catch (e: any) {
        failures++;
        console.log(`  ✗ ${task.id} seed ${seed} 出错: ${e.message}`);
        writeFileSync(`runs/screens/FAIL-${task.id}-s${seed}-${vp}.png`, Buffer.from(await env.screenshot(), "base64"));
      }
      counts.push(client.actions.length);
      totalActions += client.actions.length;
      somClicks += client.somClicks;
      await env.reset(task.id, seed, { realism: REALISM, som: SOM });
      const g0 = await env.grade("");
      if (g0.reward !== 0) { failures++; console.log(`  ✗ ${task.id} seed ${seed} 空操作居然得分`); }
    }
    console.log(`  ${task.id} ${failures === before ? "✓" : "✗"} 界面动作数 ${counts.join("/")}`);
  }
  await env.close();
}
const secs = ((Date.now() - t0) / 1000).toFixed(0);
console.log(failures ? `\n${failures} 处失败（共 ${runs} 回合）` : `\n全部通过：${runs} 回合，oracle 共 ${totalActions} 个界面动作${SOM ? `（其中 ${somClicks} 个是按编号点击）` : ""}，用时 ${secs} 秒`);
process.exit(failures ? 1 : 0);
