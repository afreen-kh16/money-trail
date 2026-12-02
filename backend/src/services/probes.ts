// Pattern probes (A2.5): a constrained JSON query, whitelisted fields and operators only, translated to
// parameterised SQL and run on a read-only connection over the case's current, normalised data.
import { DatabaseSync } from "node:sqlite";
import { config } from "../config.ts";
import { q, J, nowIso } from "../db/index.ts";
import { bus } from "./events.ts";
import { currentAnalyzeRun, ingestRunIdsOf } from "./state.ts";
import { bad, newId } from "./util.ts";

export interface ProbeSpec {
  target: "transactions" | "accounts" | "edges";
  filter?: Array<{ field: string; op: string; value?: unknown }>;
  group_by?: string[];
  aggregate?: Array<{ fn: string; field?: string; as?: string }>;
  having?: Array<{ fn: string; field?: string; op: string; value: number }>;
  order_by?: { field: string; dir?: "asc" | "desc" };
  limit?: number;
}

type FieldDef = { sql: string; type: "num" | "text" | "bool" };
const TXN_FIELDS: Record<string, FieldDef> = {
  txn_id: { sql: "txn_id", type: "text" }, account_id: { sql: "account_id", type: "text" }, statement_id: { sql: "statement_id", type: "text" },
  direction: { sql: "direction", type: "text" }, amount: { sql: "amount", type: "num" }, balance: { sql: "balance", type: "num" },
  channel: { sql: "channel", type: "text" }, ts_utc: { sql: "ts_utc", type: "text" }, date_ist: { sql: "substr(ts_local, 1, 10)", type: "text" },
  hour_ist: { sql: "hour_ist", type: "num" }, weekday_ist: { sql: "weekday_ist", type: "num" }, utr: { sql: "utr_canonical", type: "text" },
  cp_vpa: { sql: "cp_vpa", type: "text" }, cp_name: { sql: "cp_name", type: "text" }, cp_account: { sql: "cp_account_masked", type: "text" },
  cp_bank: { sql: "cp_bank", type: "text" }, balance_ok: { sql: "balance_ok", type: "bool" }, excluded: { sql: "excluded", type: "bool" },
  parse_confidence: { sql: "parse_confidence", type: "num" },
};
const js = (path: string) => `json_extract(json, '$.${path}')`;
const ACCOUNT_FIELDS: Record<string, FieldDef> = {
  account_id: { sql: js("account_id"), type: "text" }, final_band: { sql: js("final_band"), type: "text" }, band_source: { sql: js("band_source"), type: "text" },
  rule_score: { sql: js("rule_score"), type: "num" }, p_mule: { sql: js("ml.p_mule"), type: "num" }, anomaly: { sql: js("anomaly.score"), type: "num" },
  ppr_z: { sql: js("graph.ppr_z"), type: "num" }, legitimacy: { sql: js("legitimacy.L"), type: "num" }, is_victim: { sql: js("is_victim"), type: "bool" },
  recurrence: { sql: js("recurrence"), type: "num" }, taint_share: { sql: js("taint_share"), type: "num" }, fused_p: { sql: js("fused.p"), type: "num" },
};
const EDGE_FIELDS: Record<string, FieldDef> = {
  edge_id: { sql: js("edge_id"), type: "text" }, hop_level: { sql: js("hop_level"), type: "num" }, amount: { sql: js("amount"), type: "num" },
  match_type: { sql: js("match_type"), type: "text" }, status: { sql: js("status"), type: "text" }, p_link: { sql: js("p_link"), type: "num" },
  channel: { sql: js("channel"), type: "text" }, from_account: { sql: js("from.account_id"), type: "text" }, to_account: { sql: js("to.account_id"), type: "text" },
  exit_type: { sql: js("to.exit_type"), type: "text" }, ts_utc: { sql: js("ts_utc"), type: "text" },
};
export const PROBE_FIELDS = { transactions: TXN_FIELDS, accounts: ACCOUNT_FIELDS, edges: EDGE_FIELDS };
export const PROBE_OPS = ["=", "!=", "<", "<=", ">", ">=", "between", "in", "contains", "is_null", "not_null"] as const;
export const PROBE_FNS = ["count", "sum", "avg", "min", "max", "count_distinct"] as const;
const OPS = new Set<string>(PROBE_OPS);
const FNS = new Set<string>(PROBE_FNS);
/** Spellings small models use for the same operators; mapped onto the whitelist, never widened. */
const OP_ALIAS: Record<string, string> = { "==": "=", eq: "=", equals: "=", "<>": "!=", "!==": "!=", ne: "!=", neq: "!=", gt: ">", gte: ">=", ge: ">=", lt: "<", lte: "<=", le: "<=", like: "contains", isnull: "is_null", notnull: "not_null" };
const normOp = (op: unknown) => { const s = String(op ?? "").trim(); return OP_ALIAS[s.toLowerCase()] ?? s.toLowerCase(); };

let ro: DatabaseSync | null = null;
const roDb = () => (ro ??= new DatabaseSync(config.dbPath, { readOnly: true }));

export function compileProbe(spec: ProbeSpec, caseId: string) {
  if (!spec || typeof spec !== "object") throw bad("probe spec must be an object");
  const fields = PROBE_FIELDS[spec.target];
  if (!fields) throw bad(`probe target must be one of ${Object.keys(PROBE_FIELDS).join(", ")}`);
  const params: Array<string | number | null> = [];
  const where: string[] = [];
  let from: string;
  if (spec.target === "transactions") {
    const runIds = ingestRunIdsOf(caseId, currentAnalyzeRun(caseId));
    if (!runIds.length) throw bad("No ingested statements in this case yet");
    from = "transactions";
    where.push(`case_id = ?`, `run_id IN (${runIds.map(() => "?").join(",")})`);
    params.push(caseId, ...runIds);
  } else {
    const run = currentAnalyzeRun(caseId);
    if (!run) throw bad("No analysis run in this case yet");
    from = "run_items";
    where.push("run_id = ?", "kind = ?");
    params.push(run.id, spec.target === "accounts" ? "account_risk" : "trail_edge");
  }
  const field = (name: string) => {
    const f = fields[name];
    if (!f) throw bad(`field "${name}" is not allowed on ${spec.target}; allowed: ${Object.keys(fields).join(", ")}`);
    return f;
  };
  const lit = (f: FieldDef, v: unknown): string | number | null => {
    if (v === null || v === undefined) return null;
    if (f.type === "num") { const n = Number(v); if (!Number.isFinite(n)) throw bad(`value ${J.s(v)} must be a number`); return n; }
    if (f.type === "bool") return v === true || v === "true" || v === 1 ? 1 : 0;
    return String(v).slice(0, 200);
  };
  for (const c of (spec.filter ?? []).slice(0, 12)) {
    c.op = normOp(c.op);
    if (!OPS.has(c.op)) throw bad(`operator "${c.op}" not allowed; allowed: ${[...OPS].join(", ")}`);
    const f = field(c.field);
    let v = c.value;
    if (c.field === "direction" && typeof v === "string") v = /^c/i.test(v) ? "CR" : /^d/i.test(v) ? "DR" : v;
    switch (c.op) {
      case "between": {
        if (!Array.isArray(v) || v.length !== 2) throw bad("between needs [lo, hi]");
        const [lo, hi] = [lit(f, v[0]), lit(f, v[1])];
        if (c.field === "hour_ist" && typeof lo === "number" && typeof hi === "number" && lo > hi) {
          where.push(`(${f.sql} >= ? OR ${f.sql} <= ?)`); // wraps past midnight, e.g. 23..5
        } else where.push(`${f.sql} BETWEEN ? AND ?`);
        params.push(lo, hi);
        break;
      }
      case "in": {
        if (!Array.isArray(v) || !v.length || v.length > 50) throw bad("in needs a list of 1–50 values");
        where.push(`${f.sql} IN (${v.map(() => "?").join(",")})`);
        params.push(...v.map((x) => lit(f, x)));
        break;
      }
      case "contains": where.push(`${f.sql} LIKE ?`); params.push(`%${String(v ?? "").replace(/[%_]/g, "")}%`); break;
      case "is_null": where.push(`${f.sql} IS NULL`); break;
      case "not_null": where.push(`${f.sql} IS NOT NULL`); break;
      default: where.push(`${f.sql} ${c.op === "!=" ? "<>" : c.op} ?`); params.push(lit(f, v));
    }
  }
  const agg = (a: { fn: string; field?: string }) => {
    a.fn = String(a.fn ?? "").toLowerCase();
    if (!FNS.has(a.fn)) throw bad(`aggregate "${a.fn}" not allowed; allowed: ${[...FNS].join(", ")}`);
    if (a.fn === "count") return "COUNT(*)";
    const f = field(a.field ?? "");
    return a.fn === "count_distinct" ? `COUNT(DISTINCT ${f.sql})` : `${a.fn.toUpperCase()}(${f.sql})`;
  };
  const groups = (spec.group_by ?? []).slice(0, 3).map((g) => ({ name: g, sql: field(g).sql }));
  const aggs = (spec.aggregate ?? []).slice(0, 6).map((a, i) => ({ sql: agg(a), as: (a.as ?? `${a.fn}${a.field ? "_" + a.field : ""}`).replace(/[^a-z0-9_]/gi, "_") || `agg${i}` }));
  let select: string;
  if (groups.length || aggs.length) {
    select = [...groups.map((g) => `${g.sql} AS "${g.name}"`), ...(aggs.length ? aggs : [{ sql: "COUNT(*)", as: "count" }]).map((a) => `${a.sql} AS "${a.as}"`)].join(", ");
  } else {
    const keys = Object.keys(fields).slice(0, 14);
    select = keys.map((k) => `${fields[k].sql} AS "${k}"`).join(", ");
  }
  let sql = `SELECT ${select} FROM ${from} WHERE ${where.join(" AND ")}`;
  if (groups.length) sql += ` GROUP BY ${groups.map((g) => g.sql).join(", ")}`;
  const having = (spec.having ?? []).slice(0, 4);
  if (having.length) {
    if (!groups.length) throw bad("having needs group_by");
    sql += " HAVING " + having.map((h) => {
      h.op = normOp(h.op);
      if (!["=", "!=", "<", "<=", ">", ">="].includes(h.op)) throw bad(`having operator "${h.op}" not allowed`);
      const n = Number(h.value);
      if (!Number.isFinite(n)) throw bad("having value must be a number");
      params.push(n);
      return `${agg(h)} ${h.op === "!=" ? "<>" : h.op} ?`;
    }).join(" AND ");
  }
  if (spec.order_by) {
    const ob = spec.order_by;
    const known = [...groups.map((g) => g.name), ...aggs.map((a) => a.as)];
    const expr = known.includes(ob.field) ? `"${ob.field}"` : field(ob.field).sql;
    sql += ` ORDER BY ${expr} ${ob.dir === "asc" ? "ASC" : "DESC"}`;
  }
  const limit = Math.max(1, Math.min(config.probe.maxRows, Number(spec.limit ?? 50) || 50));
  sql += ` LIMIT ${limit}`;
  return { sql, params };
}

export function runProbe(caseId: string, spec: ProbeSpec, opts: { debateId?: string | null; agent?: string | null; by?: string | null } = {}) {
  const id = newId("prb");
  let sql: string | null = null, params: unknown[] = [];
  try {
    const c = compileProbe(spec, caseId);
    sql = c.sql; params = c.params;
    const t0 = Date.now();
    const rows = roDb().prepare(c.sql).all(...(c.params as any[])) as Record<string, unknown>[];
    const ms = Date.now() - t0;
    if (ms > config.probe.timeoutMs) throw bad(`probe exceeded ${config.probe.timeoutMs} ms`);
    q.run("INSERT INTO probes (id, case_id, debate_id, agent, spec, sql, params, result, row_count, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      id, caseId, opts.debateId ?? null, opts.agent ?? null, J.s(spec), sql, J.s(params), J.s(rows), rows.length, opts.by ?? null, nowIso());
    return { probe_id: id, ok: true as const, rows, row_count: rows.length, ms, label: "candidate pattern (inference, not evidence)" };
  } catch (e) {
    const msg = (e as Error).message;
    q.run("INSERT INTO probes (id, case_id, debate_id, agent, spec, sql, params, error, row_count, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      id, caseId, opts.debateId ?? null, opts.agent ?? null, J.s(spec), sql, J.s(params), msg, 0, opts.by ?? null, nowIso());
    return { probe_id: id, ok: false as const, error: msg, rows: [], row_count: 0 };
  }
}

export function saveWatch(probeId: string, name: string) {
  q.run("UPDATE probes SET watch = 1, watch_name = ? WHERE id = ?", name.slice(0, 80), probeId);
}

/** Saved watch patterns re-run after every analysis. Hits are inferences: they never change bands or the trail. */
export function runWatchPatterns(caseId: string, runId: string) {
  const watches = q.all<{ id: string; spec: string; watch_name: string; row_count: number }>("SELECT id, spec, watch_name, row_count FROM probes WHERE case_id = ? AND watch = 1", caseId);
  for (const w of watches) {
    const r = runProbe(caseId, J.p(w.spec), { agent: "watch", by: "system" });
    if (r.ok && r.row_count > 0) bus.emitEvent({ type: "watch_hit", case_id: caseId, data: { watch_id: w.id, name: w.watch_name, rows: r.row_count, run_id: runId } });
  }
}
