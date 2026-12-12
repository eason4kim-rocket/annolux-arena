// SQLite 工具：打开、整库转储、差异比较、内容哈希。只用 Node 内置的 node:sqlite，零依赖。
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

export type Row = Record<string, unknown>;
export type Db = DatabaseSync;

export function openDb(path: string, readOnly = false): Db {
  const db = new DatabaseSync(path, { readOnly });
  if (!readOnly) db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE;");
  return db;
}

export function tables(db: Db): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Row[])
    .map((r) => String(r.name));
}

function pkCols(db: Db, table: string): string[] {
  const info = db.prepare(`PRAGMA table_info("${table}")`).all() as Row[];
  const pk = info.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => String(c.name));
  return pk.length ? pk : ["rowid"];
}

export type TableDump = Map<string, Row>;
export type DbDump = Map<string, TableDump>;

// 整库读成 {表 -> {主键 -> 行}}
export function dump(db: Db, ignore: string[] = []): DbDump {
  const out: DbDump = new Map();
  for (const t of tables(db)) {
    if (ignore.includes(t)) continue;
    const pk = pkCols(db, t);
    const sel = pk[0] === "rowid" ? `SELECT rowid AS rowid, * FROM "${t}"` : `SELECT * FROM "${t}"`;
    const rows = db.prepare(sel).all() as Row[];
    const m: TableDump = new Map();
    for (const r of rows) m.set(JSON.stringify(pk.map((k) => r[k])), { ...r });
    out.set(t, m);
  }
  return out;
}

// 内容哈希：按表名、主键排序，和文件字节无关，适合判断“两次运行最终状态是否一致”
export function contentHash(db: Db, ignore: string[] = []): string {
  const h = createHash("sha256");
  const d = dump(db, ignore);
  for (const t of [...d.keys()].sort()) {
    h.update(`#${t}\n`);
    const m = d.get(t)!;
    for (const k of [...m.keys()].sort()) h.update(k + "=" + JSON.stringify(m.get(k)) + "\n");
  }
  return h.digest("hex");
}

export type Change =
  | { table: string; kind: "insert"; key: string; row: Row }
  | { table: string; kind: "delete"; key: string; row: Row }
  | { table: string; kind: "update"; key: string; before: Row; after: Row; cols: string[] };

export function diff(before: DbDump, after: DbDump): Change[] {
  const out: Change[] = [];
  const names = new Set([...before.keys(), ...after.keys()]);
  for (const t of [...names].sort()) {
    const b = before.get(t) ?? new Map();
    const a = after.get(t) ?? new Map();
    for (const [k, row] of a) {
      const old = b.get(k);
      if (!old) out.push({ table: t, kind: "insert", key: k, row });
      else {
        const cols = Object.keys(row).filter((c) => JSON.stringify(row[c]) !== JSON.stringify(old[c]));
        if (cols.length) out.push({ table: t, kind: "update", key: k, before: old, after: row, cols });
      }
    }
    for (const [k, row] of b) if (!a.has(k)) out.push({ table: t, kind: "delete", key: k, row });
  }
  return out;
}

// 允许的改动：没列出的表一律不许动。用来挡“把所有商品都下单”这类钻空子行为。
export type Allow = Record<string, { insert?: boolean; delete?: boolean; update?: string[] | true }>;

export function collateral(changes: Change[], allow: Allow): string[] {
  const bad: string[] = [];
  for (const c of changes) {
    const rule = allow[c.table];
    if (!rule) { bad.push(`${c.table}: 不允许任何改动（${c.kind} ${c.key}）`); continue; }
    if (c.kind === "insert" && !rule.insert) bad.push(`${c.table}: 不允许新增 ${c.key}`);
    if (c.kind === "delete" && !rule.delete) bad.push(`${c.table}: 不允许删除 ${c.key}`);
    if (c.kind === "update" && rule.update !== true) {
      const ok = rule.update ?? [];
      const extra = c.cols.filter((x) => !ok.includes(x));
      if (extra.length) bad.push(`${c.table}: 不允许修改 ${c.key} 的 ${extra.join(",")}`);
    }
  }
  return bad;
}
