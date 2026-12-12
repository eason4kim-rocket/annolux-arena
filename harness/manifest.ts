// 版本清单：模板库内容哈希 + 代码和任务文件哈希。发布每个版本、每次评测都附上它，别人拿它就能复现。
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, contentHash } from "../core/db.ts";
import { SHOP_TASKS } from "../tasks/shop/index.ts";
import { existsSync } from "node:fs";
import { SIM_NOW } from "../core/episode.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
function walk(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") || p.endsWith(".sql") ? [p] : [];
  });
}
const files = ["core", "sites", "tasks"].flatMap((d) => walk(join(root, d)));
// 每个站点、每种语言的模板库内容哈希（没生成的库记 null）
const dbHash = (name: string) => {
  const p = join(root, "data", name);
  if (!existsSync(p)) return null;
  const d = openDb(p, true); const h = contentHash(d); d.close(); return h;
};
const templates = Object.fromEntries(readdirSync(join(root, "data")).filter((n) => n.endsWith(".template.db")).sort().map((n) => [n, dbHash(n)]));
const manifest = {
  sim_now: SIM_NOW,
  node: process.version,
  shop_template_content_sha256: dbHash("shop.template.db"),
  template_content_sha256: templates,
  tasks: SHOP_TASKS.map((t) => t.id),
  code_sha256: sha(files.map((f) => relative(root, f) + ":" + sha(readFileSync(f))).join("\n")),
  files: Object.fromEntries(files.map((f) => [relative(root, f), sha(readFileSync(f))])),
};
const out = join(root, "MANIFEST.json");
writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
console.log(`已写入 ${out}\n模板库 ${manifest.shop_template_content_sha256}\n代码   ${manifest.code_sha256}`);
