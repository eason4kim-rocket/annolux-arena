// 任务接口。每个任务 = 指令模板 + 按种子生成参数的 setup + 看最终数据库的 grade + 改动白名单 + oracle 解题脚本。
import type { Allow, Db } from "./db.ts";
import type { Check } from "./grade.ts";
import type { Rng } from "./rng.ts";

export type SetupResult<P> = { instruction: string; params: P };

export type GradeCtx<P> = { initial: Db; final: Db; params: P; answer?: string };

// oracle 通过和 agent 一样的页面表单操作站点，不直接写库
export interface SiteClient {
  get(path: string): Promise<string>;
  post(path: string, form: Record<string, string | number>): Promise<string>;
}

export type Task<P = any> = {
  id: string;
  site: string;
  difficulty: "易" | "中" | "难" | "查询" | "陷阱";
  // 方案 2.1 节的模板族：A 查询 B 购物车 C 下单 D 比价筛选 E 优惠计算 F 订单管理 G 售后评价 H 账户 I 陷阱与安全 J 长程组合
  family?: "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J";
  // 可选：一句话说明这个模板为什么难
  frontier?: string;
  // 这个模板自己的步数上限，比默认的 20 步宽。长程组合任务（J 族）一次要做好几件事，用 30 步
  maxSteps?: number;
  template: string; // 人读的指令模板，写进文档和任务清单
  setup(db: Db, rng: Rng): SetupResult<P>;
  grade(ctx: GradeCtx<P>): Check[];
  allow(params: P): Allow;
  // 返回值是 oracle 的最终回答（查询类和陷阱类任务用），操作类任务返回 undefined
  oracle(client: SiteClient, params: P): Promise<string | void>;
};
