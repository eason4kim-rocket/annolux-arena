// 文本模式给模型看的提示词和动作解析。基线脚本（run_agent.ts）和文本环境服务（serve_text.ts）共用，保证两边一致。
import type { Action } from "./textenv.ts";
import { t } from "../core/i18n.ts";

// 提示词跟着站点语言走（ANNOLUX_LOCALE），中文版内容不变
export const SYSTEM_PROMPT = t(`你是一个帮用户在购物网站上办事的助手。每一步你会看到当前页面的文字，可操作的元素前面有编号，比如 [3]〈链接 购物车〉、[9]〈输入框 当前值「1」〉、[10]〈按钮 加入购物车〉、[8]○ 表示未选中的单选项、[11]☐ / [11]☑ 表示未勾选 / 已勾选的复选框。
每一步只输出一个 JSON 动作，不要输出别的内容。可用动作：
{"action":"click","id":编号}            点击链接、按钮、单选项或复选框（复选框再点一次取消勾选）
{"action":"type","id":编号,"text":"内容"}  在输入框或文本框里填写（会替换原内容）
{"action":"select","id":编号,"option":"选项文字"}  在下拉框里选择
{"action":"goto","url":"/search?q=关键词"}  打开站内地址
{"action":"answer","text":"给用户的最终回复"}  任务完成或无法完成时结束，并回复用户；问题类任务把答案写在这里
注意：填写输入框后要点击对应的按钮才会提交。不要做用户没要求的操作。`);

export const ASK = t("请输出下一步动作（一个 JSON）。");

// 取回复里最后一个 {...}，允许模型先写思考过程或包在代码块里
export function parseAction(text: string): Action | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(json)?/g, "");
  const ms = cleaned.match(/\{[^{}]*\}/g);
  if (!ms) return null;
  for (let i = ms.length - 1; i >= 0; i--) {
    try { const a = JSON.parse(ms[i]); if (a && typeof a.action === "string") return a; } catch { /* 试下一个 */ }
  }
  return null;
}

export function firstTurn(instruction: string, observation: string): string {
  return `${t("用户的要求：")}${instruction}\n\n${observation}\n\n${ASK}`;
}

// 无状态提示：每一步都把「用户要求 + 最近 15 步动作（含元素名字、所在页面、失败原因）+ 当前页面」重新拼成一条用户消息。
// 上下文短、长度稳定，适合小模型和 RL 训练；基线脚本 run_agent.ts 用的也是这个格式。
export const HISTORY = 15;
export function statelessTurn(instruction: string, history: string[], observation: string): string {
  return `${t("用户的要求：")}${instruction}\n\n${t("你之前的动作：")}\n${history.slice(-HISTORY).join("\n") || t("（无）")}\n\n${observation}\n\n${ASK}`;
}

// 动作历史的一行：动作 + 元素名字 + 执行后所在页面 + 失败原因，跳页后编号变了也能看懂自己做过什么
export function historyLine(step: number, act: Action | null, error?: string, label?: string, url?: string): string {
  if (!act) return t("第{0}步：输出无法解析为动作", step);
  const what = act.action === "click" ? t("点击 [{0}]「{1}」", act.id, label ?? "")
    : act.action === "type" ? t("在 [{0}]「{1}」填写「{2}」", act.id, label ?? "", act.text ?? "")
    : act.action === "select" ? t("在 [{0}]「{1}」选择「{2}」", act.id, label ?? "", act.option ?? "")
    : act.action === "goto" ? t("打开 {0}", act.url ?? "") : JSON.stringify(act);
  return `${t("第{0}步：", step)}${what}${url ? t(" → 当前页面 {0}", url) : ""}${error ? t("（失败：{0}）", error) : ""}`;
}
