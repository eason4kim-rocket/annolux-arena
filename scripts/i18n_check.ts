// 缺译检查：扫描源码里所有 t("…")、tlist("名字", …)、kw("名字", …)，列出每个地区词典里缺的条目。
// 用法：node scripts/i18n_check.ts [--write]   加 --write 时把缺的键以空串补进词典，方便翻译
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// 已接入多语言的文件
const DIRS = ["core", "sites/shop", "sites/ui", "tasks/shop/index.ts", "tasks/shop/helpers.ts", "harness/agent_prompt.ts", "harness/textenv.ts", "harness/browser.ts"];
const files: string[] = [];
const walk = (p: string) => {
  if (!existsSync(p)) return;
  if (statSync(p).isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
  else if (/\.(ts|js)$/.test(p)) files.push(p);
};
for (const d of DIRS) walk(join(root, d));

const keys = new Map<string, string>(); // 键 → 第一次出现的位置
const unbt = (x: string) => x.replace(/\\([`\\$])/g, "$1");
const STR = String.raw`"((?:[^"\\]|\\.)*)"`;
for (const f of files) {
  const src = readFileSync(f, "utf8");
  const rel = f.slice(root.length + 1);
  for (const m of src.matchAll(new RegExp(String.raw`(?<![\w.])t\(\s*` + STR, "g"))) keys.has(JSON.parse(`"${m[1]}"`)) || keys.set(JSON.parse(`"${m[1]}"`), rel);
  // 反引号模板（不含 ${…} 插值的才算键）
  for (const m of src.matchAll(/(?<![\w.])t\(\s*`((?:[^`\\$]|\\.)*)`/g)) keys.has(unbt(m[1])) || keys.set(unbt(m[1]), rel);
  for (const m of src.matchAll(new RegExp(String.raw`(?<![\w.])tlist\(\s*` + STR, "g"))) keys.set(`@list:${m[1]}`, rel);
  for (const m of src.matchAll(new RegExp(String.raw`(?<![\w.])kw\(\s*` + STR, "g"))) keys.set(`@kw:${m[1]}`, rel);
}
// kit.client.js 的界面文字由 kit.ts 的 CLIENT_STRINGS 传过去
const kit = readFileSync(join(root, "sites/ui/kit.ts"), "utf8").match(/CLIENT_STRINGS = \[([^\]]*)\]/)?.[1] ?? "";
for (const m of kit.matchAll(new RegExp(STR, "g"))) keys.set(JSON.parse(`"${m[1]}"`), "sites/ui/kit.client.js");

// 商品目录是 t(变量) 动态调用，扫描不到，直接从种子数据里取
const { CATALOG, COLOR_LIST } = await import("../sites/shop/seed.ts");
for (const [cat, v] of Object.entries(CATALOG)) {
  keys.has(cat) || keys.set(cat, "sites/shop/seed.ts#catalog");
  for (const [noun, specs] of Object.entries(v.items)) {
    keys.has(noun) || keys.set(noun, "sites/shop/seed.ts#catalog");
    for (const sp of specs) keys.has(sp) || keys.set(sp, "sites/shop/seed.ts#catalog");
  }
}
for (const c of COLOR_LIST) keys.has(c) || keys.set(c, "sites/shop/seed.ts#colors");

let bad = 0;
for (const loc of ["en-US", "ar-SA"]) {
  const file = join(root, "i18n", `${loc}.json`);
  const dict: Record<string, unknown> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const miss = [...keys.keys()].filter((k) => dict[k] === undefined || dict[k] === "");
  const unused = Object.keys(dict).filter((k) => !keys.has(k));
  // 占位符个数要和原文一致
  const ph = (s: string) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(",");
  const phBad = [...keys.keys()].filter((k) => typeof dict[k] === "string" && dict[k] !== "" && ph(k) !== ph(dict[k] as string));
  console.log(`${loc}: ${keys.size} 个键，缺 ${miss.length}，占位符不一致 ${phBad.length}，词典里多余 ${unused.length}`);
  for (const k of (process.env.ALL ? miss : miss.slice(0, 40))) console.log(`  缺  ${JSON.stringify(k)}  (${keys.get(k)})`);
  for (const k of phBad) console.log(`  占位符  ${JSON.stringify(k)} → ${JSON.stringify(dict[k])}`);
  if (process.argv.includes("--unused")) for (const k of unused) console.log(`  多余  ${JSON.stringify(k)}`);
  bad += miss.length + phBad.length;
  if (process.argv.includes("--write")) {
    for (const k of miss) if (dict[k] === undefined) dict[k] = k.startsWith("@") ? [] : "";
    writeFileSync(file, JSON.stringify(dict, null, 1) + "\n");
  }
}
if (process.argv.includes("--keys")) writeFileSync(join(root, "i18n", "_keys.json"), JSON.stringify([...keys.entries()], null, 1));
process.exit(bad ? 1 : 0);
