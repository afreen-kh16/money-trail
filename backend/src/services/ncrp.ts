// NCRP lookup: bulk import of NCRP money-trail workbooks (one .xlsx per acknowledgement, one sheet per bank action)
// and complaint-register exports (records_<date>.csv), searchable by account, UPI ID, UTR, acknowledgement or
// complainant. Deterministic: rows are stored as the portal gave them; the signals are counts and sums, labelled
// as indicators, never as findings. Reading the files is done by scripts/ncrp_extract.py (openpyxl, the same
// library the engine uses); this module maps the columns, stores the rows and answers the queries.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { BACKEND_DIR, config } from "../config.ts";
import { db, q, nowIso, J } from "../db/index.ts";
import { audit, type Actor } from "./audit.ts";
import { bus } from "./events.ts";
import { newId, sha256File } from "./util.ts";

// ---------------------------------------------------------------- normalisation
const KIND: Record<string, string> = {
  "money transfer to": "transfer", "transaction put on hold": "hold", "withdrawal through atm": "atm",
  "cash withdrawal through cheque": "cheque", "aeps": "aeps", "withdrawal through pos": "pos",
  "withdrawal through csps": "csp", "others less then 500": "low_value", "other": "other", "old transaction": "old",
  "refund completed": "refund", "security put on hold": "security_hold", "security sold (put on hold)": "security_sold",
  "vasp withdrawal": "vasp", "waiting merchant response": "waiting",
};
export const KIND_LABEL: Record<string, string> = {
  transfer: "Money transferred on", hold: "Put on hold", atm: "ATM withdrawal", cheque: "Cash withdrawal by cheque",
  aeps: "AEPS withdrawal", pos: "POS / merchant spend", csp: "Withdrawal at CSP", low_value: "Below ₹500 (no action)",
  other: "Other bank action", old: "Old transaction", refund: "Refund completed", security_hold: "Securities put on hold",
  security_sold: "Securities sold (on hold)", vasp: "Crypto (VASP) withdrawal", waiting: "Waiting for merchant",
};
const CASH = ["atm", "cheque", "aeps", "pos", "csp", "vasp"];
const HOLD = ["hold", "security_hold", "security_sold"];
const inList = (a: string[]) => a.map((k) => `'${k}'`).join(",");

const hnorm = (s: string | null) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const BLANK = new Set(["", "na", "n/a", "-", "null", "none", "nil", "0"]);

export function normAcct(v: string | null | undefined): string | null {
  if (!v) return null;
  let t = String(v).trim().replace(/^'+/, "").trim();
  if (/^[\d\s-]+$/.test(t)) t = t.replace(/[\s-]/g, "");
  if (t.includes("@")) t = t.toLowerCase();
  return BLANK.has(t.toLowerCase()) || /^0+$/.test(t) ? null : t;
}
const normUtr = (v: string | null | undefined) => {
  const t = (v ?? "").trim().replace(/^'+/, "");
  return BLANK.has(t.toLowerCase()) ? null : t;
};
const amt = (v: string | null | undefined) => {
  if (!v) return null;
  const n = Number(String(v).replace(/[,\s₹]/g, ""));
  return Number.isFinite(n) ? n : null;
};
/** "12/12/2025 07:47:10 PM", "18-09-2026 23:52:PM", "19-09-2026, 07:32:13 AM" → "2025-12-12 19:47:10" (IST, as given). */
export function normDate(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[\s,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*:?\s*([AP]M)?)?/i.exec(v.trim());
  if (!m) return v.trim() || null;
  let h = m[4] ? Number(m[4]) : null;
  if (h !== null && m[7]) { const pm = m[7].toUpperCase() === "PM"; if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  const d = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return h === null ? d : `${d} ${String(h).padStart(2, "0")}:${m[5]}:${(m[6] ?? "00").padStart(2, "0")}`;
}
/** The portal sometimes leaves its own HTML in a cell ("Reassign Back To <hr/>State Bank of India<br/>…"). */
export const cleanText = (v: string | null) => (v && v.includes("<") ? v.replace(/<[^>]{0,40}>/g, " · ").replace(/(\s*·\s*)+/g, " · ").replace(/^\s*·\s*|\s*·\s*$/g, "").trim() || null : v);
const layerOf = (v: string | null) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n < 100 ? n : null; };

// ---------------------------------------------------------------- column maps
type TrailMap = { kind: string; idx: Record<string, number>; extra: Array<[number, string]> };
function trailMap(sheet: string, header: (string | null)[]): TrailMap {
  const h = header.map(hnorm);
  const find = (...keys: string[]) => { for (const k of keys) { const i = h.indexOf(k); if (i >= 0) return i; } return -1; };
  const all = (k: string) => h.flatMap((x, i) => (x === k ? [i] : []));
  const kind = KIND[sheet.trim().toLowerCase()] ?? (hnorm(sheet) || "other");
  const wallet = h.findIndex((x) => x.startsWith("accountnowallet"));
  const acctNo = all("accountno");
  const utr = all("transactionidutrnumber");
  const idx: Record<string, number> = {
    ack: find("acknowledgementno"),
    from: wallet >= 0 ? wallet : acctNo[0] ?? -1,
    from_utr: utr[0] ?? -1,
    to_utr: kind === "transfer" ? utr[1] ?? -1 : -1,
    to_acct: kind === "transfer" ? (wallet >= 0 ? acctNo[0] : acctNo[1]) ?? -1 : -1,
    to_bank: find("bankfis", "beneficiarybank"),
    layer: find("layer"),
    ifsc: find("ifsccode"),
    date: find("transactiondate", "putonholddate", "withdrawaldatetime", "withdrawaldate", "date"),
    amount: find("transactionamount", "putonholdamount", "withdrawalamount"),
    disputed: find("disputedamount"),
    action_bank: find("actiontakenbybank", "actiontakenbyvasp"),
    action_date: find("dateofaction"),
    remarks: find("remarks"),
    nodal: find("pisnodal"),
  };
  const used = new Set([...Object.values(idx), find("sno")]);
  const extra = header.flatMap((name, i) => (used.has(i) || !name ? [] : [[i, name] as [number, string]]));
  return { kind, idx, extra };
}

type RegMap = Record<string, number>;
function registerMap(header: (string | null)[]): RegMap {
  const h = header.map(hnorm);
  const f = (k: string) => h.indexOf(k);
  return {
    ack: f("acknowledgementno"), district: f("districtpolicestation"), complainant: f("namemobilenoofcomplainant"),
    utrs: f("transactionidutrnumber"), banks: f("bankwalletmerchant"), account: f("accountid"), amount: f("amount"),
    entry_by: f("entryby"), entry_date: f("entrydate"), status: f("currentstatus"), action_date: f("dateofaction"),
    action_by: f("actiontakenby"),
  };
}
const isRegister = (header: (string | null)[]) => { const h = header.map(hnorm); return h.includes("namemobilenoofcomplainant") && h.includes("acknowledgementno"); };

function splitComplainant(v: string | null) {
  if (!v) return { name: null, mobile: null };
  const m = /^(.*?)[\s,;-]*((?:\+?91[\s-]?)?[6-9]\d{9})\s*$/.exec(v.trim());
  return m ? { name: m[1].trim() || null, mobile: m[2].replace(/\D/g, "").slice(-10) } : { name: v.trim(), mobile: null };
}

// ---------------------------------------------------------------- import
const insTrail = () => db.prepare(`INSERT INTO ncrp_trail (file_id, sheet, kind, row_no, ack, layer, from_acct, from_utr, to_acct, to_bank, ifsc,
  txn_date, to_utr, amount, disputed, action_bank, action_date, remarks, extra, nodal) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const insReg = () => db.prepare(`INSERT INTO ncrp_complaints (file_id, row_no, ack, district_ps, complainant_name, complainant_mobile, utrs, banks,
  account, amounts, total, entry_by, entry_date, status, action_date, action_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const insUtr = () => db.prepare("INSERT INTO ncrp_complaint_utrs (utr, complaint_id) VALUES (?, ?)");

export type ImportResult = { files: number; imported: number; skipped_known: number; failed: Array<{ name: string; error: string }>; trail_rows: number; register_rows: number; seconds: number };
type ImportState = { running: boolean; started_at: string | null; total: number; done: number; current: string | null; result: ImportResult | null; error: string | null };
export const importState: ImportState = { running: false, started_at: null, total: 0, done: 0, current: null, result: null, error: null };

/** Every .xlsx / .csv in a folder (not recursive), sorted. */
export function filesIn(folder: string) {
  const st = fs.statSync(folder, { throwIfNoEntry: false });
  if (!st?.isDirectory()) throw new Error(`Not a folder: ${folder}`);
  return fs.readdirSync(folder).filter((n) => /\.(xlsx|csv)$/i.test(n)).sort().map((n) => path.join(folder, n));
}

export async function importNcrp(paths: string[], actor: Actor | null, log: (s: string) => void = () => {}): Promise<ImportResult> {
  if (importState.running) throw new Error("An NCRP import is already running");
  Object.assign(importState, { running: true, started_at: nowIso(), total: paths.length, done: 0, current: null, result: null, error: null });
  const t0 = Date.now();
  const res: ImportResult = { files: paths.length, imported: 0, skipped_known: 0, failed: [], trail_rows: 0, register_rows: 0, seconds: 0 };
  try {
    // 1. hash every file; a file already imported (same SHA-256) is skipped
    const todo: Array<{ id: string; path: string; name: string; sha: string; size: number }> = [];
    for (const p of paths) {
      const sha = await sha256File(p);
      if (q.get("SELECT 1 FROM ncrp_files WHERE sha256 = ?", sha)) { res.skipped_known++; importState.done++; continue; }
      todo.push({ id: newId("ncrp"), path: p, name: path.basename(p), sha, size: fs.statSync(p).size });
    }
    log(`${paths.length} files: ${todo.length} new, ${res.skipped_known} already imported`);
    if (todo.length) await extract(todo, actor, res, log);
    if (todo.length) { log("rebuilding the account index…"); rebuildAccounts(); }
    res.seconds = Math.round((Date.now() - t0) / 1000);
    importState.result = res;
    audit(actor, "ncrp.import", { detail: { ...res, failed: res.failed.map((f) => f.name) } });
    return res;
  } catch (e) {
    importState.error = (e as Error).message;
    throw e;
  } finally {
    importState.running = false;
    importState.current = null;
    bus.emitEvent({ type: "system", data: { ncrp_import: importState } });
  }
}

async function extract(todo: Array<{ id: string; path: string; name: string; sha: string; size: number }>, actor: Actor | null, res: ImportResult, log: (s: string) => void) {
  const byPath = new Map(todo.map((f) => [f.path, f]));
  const child = spawn(config.engine.pythonBin, ["-I", "-X", "utf8", path.join(BACKEND_DIR, "scripts", "ncrp_extract.py")], { cwd: BACKEND_DIR, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr = (stderr + c).slice(-4000); });
  child.stdin.end(JSON.stringify(todo.map((f) => f.path)));
  const exited = new Promise<number>((r) => child.on("close", (c) => r(c ?? 0)));

  const trail = insTrail(), reg = insReg(), utr = insUtr();
  let file: (typeof todo)[number] | null = null;
  let tmap: TrailMap | null = null, rmap: RegMap | null = null, sheet = "";
  let buf: unknown[][] = [];
  let regBuf: Array<{ row: unknown[]; utrs: string[] }> = [];
  let fileRows = 0, fileAck: string | null = null;
  let sheets: Record<string, number> = {};
  const flush = () => {
    if (!buf.length && !regBuf.length) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of buf) trail.run(...(r as any[]));
      for (const r of regBuf) { const id = reg.run(...(r.row as any[])).lastInsertRowid; for (const u of r.utrs) utr.run(u, id); }
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    buf = []; regBuf = [];
  };
  const finish = (status: "imported" | "failed", error: string | null) => {
    if (!file) return;
    if (status === "imported") flush();
    else { buf = []; regBuf = []; q.run("DELETE FROM ncrp_trail WHERE file_id = ?", file.id); q.run("DELETE FROM ncrp_complaint_utrs WHERE complaint_id IN (SELECT id FROM ncrp_complaints WHERE file_id = ?)", file.id); q.run("DELETE FROM ncrp_complaints WHERE file_id = ?", file.id); }
    const kind = file.name.toLowerCase().endsWith(".csv") ? "register" : "trail_workbook";
    q.run("INSERT INTO ncrp_files (id, name, path, sha256, size, kind, status, error, rows, sheets, imported_at, imported_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      file.id, file.name, file.path, file.sha, file.size, kind, status, error, status === "imported" ? fileRows : 0, J.s(sheets), nowIso(), actor?.id ?? null);
    audit(actor, status === "imported" ? "ncrp.file" : "ncrp.file_failed", { target: file.name, detail: { sha256: file.sha, rows: fileRows, kind, error } });
    if (status === "imported") { res.imported++; if (kind === "register") res.register_rows += fileRows; else res.trail_rows += fileRows; }
    else res.failed.push({ name: file.name, error: error ?? "failed" });
    importState.done++;
    log(`${status === "imported" ? "ok  " : "SKIP"} ${file.name}  ${status === "imported" ? `${fileRows} rows` : error}`);
    file = null;
  };

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let m: any;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.t === "file") {
      file = byPath.get(m.path) ?? null; fileRows = 0; sheets = {}; tmap = null; rmap = null;
      fileAck = /(\d{14})/.exec(path.basename(m.path))?.[1] ?? null;
      importState.current = file?.name ?? null;
    } else if (m.t === "sheet") {
      sheet = m.name;
      sheets[sheet] = 0;
      if (isRegister(m.header)) { rmap = registerMap(m.header); tmap = null; } else { tmap = trailMap(m.name, m.header); rmap = null; }
    } else if (m.t === "row" && file) {
      const v: (string | null)[] = m.v.map(cleanText);
      const g = (i: number) => (i >= 0 ? v[i] ?? null : null);
      if (tmap) {
        const I = tmap.idx;
        const from = normAcct(g(I.from)), to = normAcct(g(I.to_acct));
        if (!from && !to && !g(I.from_utr)) continue;
        const extra = Object.fromEntries(tmap.extra.flatMap(([i, n]) => (v[i] ? [[n, v[i]]] : [])));
        buf.push([file.id, sheet, tmap.kind, m.n, g(I.ack) ?? fileAck, layerOf(g(I.layer)), from, normUtr(g(I.from_utr)), to, g(I.to_bank), g(I.ifsc),
          normDate(g(I.date)), normUtr(g(I.to_utr)), amt(g(I.amount)), amt(g(I.disputed)), g(I.action_bank), normDate(g(I.action_date)), g(I.remarks),
          Object.keys(extra).length ? J.s(extra) : null, g(I.nodal) === "1" ? 1 : 0]);
      } else if (rmap) {
        const R = rmap;
        const c = splitComplainant(g(R.complainant));
        const utrs = (g(R.utrs) ?? "").split(/[\s,;]+/).map((x) => normUtr(x)).filter((x): x is string => !!x);
        const amounts = (g(R.amount) ?? "").split(/[\s;]+/).map((x) => amt(x)).filter((x): x is number => x !== null);
        regBuf.push({ row: [file.id, m.n, g(R.ack), g(R.district), c.name, c.mobile, utrs.join(" "), g(R.banks), normAcct(g(R.account)), amounts.join(" "),
          amounts.reduce((s, x) => s + x, 0), g(R.entry_by), normDate(g(R.entry_date)), g(R.status), normDate(g(R.action_date)), g(R.action_by)], utrs });
      } else continue;
      fileRows++; sheets[sheet]++;
      if (buf.length + regBuf.length >= 5000) flush();
    } else if (m.t === "done") finish("imported", null);
    else if (m.t === "error") { if (!file) file = byPath.get(m.path) ?? null; finish("failed", m.error); }
  }
  const code = await exited;
  if (file) finish("failed", `extractor stopped (exit ${code}) ${stderr.slice(-300)}`);
  if (code !== 0 && !res.imported) throw new Error(`NCRP extractor failed (exit ${code}): ${stderr.slice(-500)}`);
}

/** Money attributed to the complaint: the disputed amount where the bank gave one, else the transaction amount
 *  (a transaction can be a whole settlement batch of which only part is the complainant's money). */
const MONEY = "COALESCE(disputed, amount)";
/** A transfer that moves money between two different accounts (the portal also lists an account paying itself). */
const MOVE = "kind = 'transfer' AND (from_acct IS NULL OR to_acct IS NULL OR from_acct <> to_acct)";

/** Rebuilds the per-account summary used for search and the "most complaints" list. */
export function rebuildAccounts() {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM ncrp_accounts");
    db.exec(`INSERT INTO ncrp_accounts (acct, rows, acks, received, sent, held, cash_out, senders, receivers, min_layer, max_layer, bank, recv_rows, nodal_in)
      WITH x AS (
        SELECT to_acct AS acct, ack, ${MONEY} AS recv, 0 AS sent, 0 AS held, 0 AS cash, from_acct AS sender, NULL AS receiver, layer, to_bank AS bank,
            1 AS recv_row, nodal AS nodal_in
          FROM ncrp_trail WHERE ${MOVE} AND to_acct IS NOT NULL
        UNION ALL
        SELECT from_acct, ack, 0, CASE WHEN ${MOVE} THEN ${MONEY} ELSE 0 END, CASE WHEN kind IN (${inList(HOLD)}) THEN amount ELSE 0 END,
          CASE WHEN kind IN (${inList(CASH)}) THEN ${MONEY} ELSE 0 END, NULL, CASE WHEN ${MOVE} THEN to_acct END,
          CASE WHEN kind = 'transfer' THEN layer - 1 ELSE layer END, action_bank, 0, 0
          FROM ncrp_trail WHERE from_acct IS NOT NULL AND NOT (kind = 'transfer' AND from_acct = to_acct))
      SELECT acct, COUNT(*), COUNT(DISTINCT ack), COALESCE(SUM(recv),0), COALESCE(SUM(sent),0), COALESCE(SUM(held),0), COALESCE(SUM(cash),0),
        COUNT(DISTINCT sender), COUNT(DISTINCT receiver), MIN(layer), MAX(layer), MAX(bank), SUM(recv_row), SUM(nodal_in)
      FROM x GROUP BY acct`);
    // nodal / merchant pool account: most transfers into it carry the portal's nodal flag, or it pays itself in a nodal row
    db.exec(`UPDATE ncrp_accounts SET is_nodal = 1 WHERE (nodal_in > 0 AND nodal_in * 2 >= recv_rows)
      OR acct IN (SELECT from_acct FROM ncrp_trail WHERE kind = 'transfer' AND nodal = 1 AND from_acct = to_acct)`);
    db.exec("UPDATE ncrp_accounts SET in_register = 1 WHERE acct IN (SELECT account FROM ncrp_complaints WHERE account IS NOT NULL)");
    db.exec(`INSERT OR IGNORE INTO ncrp_accounts (acct, rows, acks, received, sent, held, cash_out, senders, receivers, bank, in_register)
      SELECT account, COUNT(*), COUNT(DISTINCT ack), 0, 0, 0, 0, 0, 0, MAX(banks), 1 FROM ncrp_complaints WHERE account IS NOT NULL GROUP BY account`);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

/** Empties the NCRP lookup (all imported rows and the file list), so a folder can be imported again from scratch. */
export function resetNcrp(actor: Actor | null) {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const t of ["ncrp_trail", "ncrp_complaint_utrs", "ncrp_complaints", "ncrp_accounts", "ncrp_files"]) db.exec(`DELETE FROM ${t}`);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  audit(actor, "ncrp.reset", {});
}

// ---------------------------------------------------------------- display masking (contacts of complainants and bank staff)
const maskPhone = (s: string) => s.replace(/(?:\+?91[\s-]?)?[6-9]\d{9}\b/g, (m) => "XXXXXX" + m.replace(/\D/g, "").slice(-4));
const maskEmail = (s: string) => s.replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, "$1***@$2");
export const maskContact = (s: string | null | undefined) => (s ? maskEmail(maskPhone(s)) : s ?? null);

// ---------------------------------------------------------------- queries
export function ncrpStats() {
  const f = q.get<any>(`SELECT COUNT(*) AS files, SUM(status = 'imported') AS imported, SUM(status = 'failed') AS failed, MAX(imported_at) AS last FROM ncrp_files`);
  const t = q.get<any>("SELECT COUNT(*) AS n, COUNT(DISTINCT ack) AS acks FROM ncrp_trail");
  const r = q.get<any>("SELECT COUNT(*) AS n, COUNT(DISTINCT ack) AS acks FROM ncrp_complaints");
  const a = q.get<any>("SELECT COUNT(*) AS n, SUM(acks >= 2 AND is_nodal = 0) AS multi, SUM(is_nodal) AS nodal FROM ncrp_accounts");
  return {
    files: f.files ?? 0, imported: f.imported ?? 0, failed: f.failed ?? 0, last_import: f.last ?? null,
    trail_rows: t.n, trail_acks: t.acks, register_rows: r.n, register_acks: r.acks, accounts: a.n ?? 0, multi_complaint_accounts: a.multi ?? 0, nodal_accounts: a.nodal ?? 0,
    import: importState,
  };
}
export const ncrpFiles = () => q.all<any>("SELECT id, name, sha256, size, kind, status, error, rows, sheets, imported_at FROM ncrp_files ORDER BY status DESC, name").map((f) => ({ ...f, sheets: J.p(f.sheets, {}) }));

/** Accounts in the most complaints, nodal / merchant pool accounts listed apart (they are intermediaries). */
export function topAccounts(limit = 50) {
  return {
    top: q.all<any>("SELECT * FROM ncrp_accounts WHERE acks >= 2 AND is_nodal = 0 ORDER BY acks DESC, received DESC LIMIT ?", limit),
    nodal: q.all<any>("SELECT * FROM ncrp_accounts WHERE is_nodal = 1 ORDER BY acks DESC, received DESC LIMIT 15"),
  };
}

export function ncrpSearch(term: string, opts: { names: boolean }) {
  const t = term.trim();
  const acct = normAcct(t) ?? t;
  const accounts = q.all<any>("SELECT * FROM ncrp_accounts WHERE acct = ? UNION ALL SELECT * FROM (SELECT * FROM ncrp_accounts WHERE acct LIKE ? AND acct <> ? ORDER BY acks DESC, rows DESC LIMIT 25)", acct, `%${acct.replace(/[%_]/g, "")}%`, acct);
  const utr = normUtr(t);
  const utrs = utr && utr.length >= 6
    ? q.all<any>(`SELECT DISTINCT ack, 'trail' AS source FROM ncrp_trail WHERE from_utr = ? OR to_utr = ?
        UNION SELECT DISTINCT c.ack, 'register' FROM ncrp_complaint_utrs u JOIN ncrp_complaints c ON c.id = u.complaint_id WHERE u.utr = ? LIMIT 20`, utr, utr, utr)
    : [];
  const acks = /^\d{6,14}$/.test(t)
    ? q.all<any>(`SELECT ack, COUNT(*) AS rows FROM ncrp_trail WHERE ack >= ? AND ack < ? GROUP BY ack
        UNION SELECT ack, COUNT(*) FROM ncrp_complaints WHERE ack >= ? AND ack < ? GROUP BY ack LIMIT 20`, t, t + "~", t, t + "~")
    : [];
  const mobile = /^(?:\+?91)?[6-9]\d{9}$/.test(t.replace(/[\s-]/g, "")) ? t.replace(/\D/g, "").slice(-10) : null;
  const complainants = mobile
    ? q.all<any>("SELECT ack, district_ps, complainant_name, complainant_mobile, total, status FROM ncrp_complaints WHERE complainant_mobile = ? LIMIT 20", mobile)
    : opts.names && /[a-z]{3,}/i.test(t)
      ? q.all<any>("SELECT ack, district_ps, complainant_name, complainant_mobile, total, status FROM ncrp_complaints WHERE complainant_name LIKE ? LIMIT 20", `%${t}%`)
      : [];
  return { accounts, utrs, acks: [...new Map(acks.map((a) => [a.ack, a])).values()], complainants };
}

const TRAIL_COLS = "id, sheet, kind, ack, layer, from_acct, from_utr, to_acct, to_bank, ifsc, txn_date, to_utr, amount, disputed, action_bank, action_date, remarks, extra";
const rowOut = (r: any) => ({ ...r, extra: J.p(r.extra, null), kind_label: KIND_LABEL[r.kind] ?? r.sheet });

export function ncrpAccount(acct: string) {
  const a = normAcct(acct) ?? acct;
  const summary = q.get<any>("SELECT * FROM ncrp_accounts WHERE acct = ?", a) ?? null;
  const inflows = q.all<any>(`SELECT ${TRAIL_COLS} FROM ncrp_trail WHERE to_acct = ? AND kind = 'transfer' ORDER BY txn_date LIMIT 1000`, a).map(rowOut);
  const outflows = q.all<any>(`SELECT ${TRAIL_COLS} FROM ncrp_trail WHERE from_acct = ? AND kind = 'transfer' ORDER BY txn_date LIMIT 1000`, a).map(rowOut);
  const actions = q.all<any>(`SELECT ${TRAIL_COLS} FROM ncrp_trail WHERE from_acct = ? AND kind <> 'transfer' ORDER BY kind, txn_date LIMIT 1000`, a).map(rowOut);
  const perAck = q.all<any>(`SELECT ack, MIN(layer) AS min_layer, MAX(layer) AS max_layer,
      SUM(CASE WHEN to_acct = ? AND ${MOVE} THEN ${MONEY} ELSE 0 END) AS received,
      SUM(CASE WHEN from_acct = ? AND ${MOVE} THEN ${MONEY} ELSE 0 END) AS sent,
      SUM(CASE WHEN from_acct = ? AND kind IN (${inList(HOLD)}) THEN amount ELSE 0 END) AS held,
      SUM(CASE WHEN from_acct = ? AND kind IN (${inList(CASH)}) THEN ${MONEY} ELSE 0 END) AS cash_out,
      MIN(txn_date) AS first_seen, MAX(txn_date) AS last_seen
    FROM ncrp_trail WHERE from_acct = ? OR to_acct = ? GROUP BY ack ORDER BY first_seen`, a, a, a, a, a, a);
  const reg = new Map(q.all<any>(`SELECT ack, district_ps, status, entry_date, total FROM ncrp_complaints WHERE ack IN (${perAck.map(() => "?").join(",") || "''"})`, ...perAck.map((p) => p.ack)).map((r) => [r.ack, r]));
  const complaints = perAck.map((p) => ({ ...p, register: reg.get(p.ack) ?? null }));
  const register = q.all<any>("SELECT ack, district_ps, complainant_name, complainant_mobile, utrs, banks, account, amounts, total, entry_date, status, action_date, action_by FROM ncrp_complaints WHERE account = ? ORDER BY entry_date", a);
  const senders = q.all<any>(`SELECT from_acct AS acct, COUNT(*) AS n, SUM(${MONEY}) AS amount, COUNT(DISTINCT ack) AS acks FROM ncrp_trail WHERE to_acct = ? AND ${MOVE} AND from_acct IS NOT NULL GROUP BY from_acct ORDER BY amount DESC LIMIT 25`, a);
  const receivers = q.all<any>(`SELECT to_acct AS acct, MAX(to_bank) AS bank, COUNT(*) AS n, SUM(${MONEY}) AS amount, COUNT(DISTINCT ack) AS acks FROM ncrp_trail WHERE from_acct = ? AND ${MOVE} AND to_acct IS NOT NULL GROUP BY to_acct ORDER BY amount DESC LIMIT 25`, a);
  const banks = q.all<any>(`SELECT DISTINCT bank, ifsc FROM (SELECT to_bank AS bank, ifsc FROM ncrp_trail WHERE to_acct = ? AND kind = 'transfer' UNION SELECT action_bank, NULL FROM ncrp_trail WHERE from_acct = ?) WHERE bank IS NOT NULL LIMIT 10`, a, a);
  return { acct: a, found: !!summary || inflows.length + outflows.length + actions.length + register.length > 0, summary, signals: signals(summary, complaints, senders, receivers, register), complaints, inflows, outflows, actions, register, senders, receivers, banks };
}

/** Plain counts an officer can check against the rows below them. Indicators to look at, never a finding. */
function signals(s: any, complaints: any[], senders: any[], receivers: any[], register: any[]) {
  const out: Array<{ level: "high" | "watch" | "info"; label: string; detail: string }> = [];
  if (!s) return out;
  const r = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");
  if (s.is_nodal) out.push({ level: "info", label: "Nodal / merchant pool account", detail: `The portal flags ${s.nodal_in} of ${s.recv_rows} transfers into it as nodal (payment aggregator or merchant settlement). Such an account serves many merchants, so it appears in many complaints as an intermediary, like a CDN in front of a website; trace the merchant behind it rather than treat the account itself as a mule.` });
  else if (s.acks >= 2) out.push({ level: s.acks >= 3 ? "high" : "watch", label: `In ${s.acks} separate NCRP complaints`, detail: "The same account receives or moves money in more than one complaint's trail (cross-complaint link)." });
  if (s.received > 0 && s.sent + s.cash_out >= 0.8 * s.received) out.push({ level: "watch", label: "Passes most money on", detail: `${r(s.sent)} sent on and ${r(s.cash_out)} withdrawn out of ${r(s.received)} received.` });
  if (s.cash_out > 0) out.push({ level: s.cash_out >= 50000 ? "watch" : "info", label: `Cash / crypto out ${r(s.cash_out)}`, detail: "ATM, cheque, AEPS, POS, CSP or VASP withdrawals reported by the bank." });
  if (s.senders >= 5) out.push({ level: "watch", label: `Fan-in from ${s.senders} accounts`, detail: "Money arrives from many different accounts." });
  if (s.receivers >= 5) out.push({ level: "watch", label: `Fan-out to ${s.receivers} accounts`, detail: "Money is split across many accounts." });
  if (s.held > 0) out.push({ level: "info", label: `${r(s.held)} put on hold`, detail: "Amount the bank reports as held: a refund / freeze candidate." });
  if (s.min_layer === 0 && s.received === 0) out.push({ level: "info", label: "Looks like a complainant's account", detail: "It only sends money at the first step of a trail and receives nothing in it." });
  else if (complaints.some((c) => c.min_layer === 1 && c.received > 0)) out.push({ level: "info", label: "First-layer beneficiary", detail: "Received money directly from a complainant in at least one trail." });
  if (register.length) out.push({ level: "info", label: `Named in ${register.length} complaint-register row(s)`, detail: "The account appears in the 'Account ID' column of the complaint register." });
  void senders; void receivers;
  return out;
}

export function ncrpAck(ack: string) {
  const register = q.all<any>("SELECT ack, district_ps, complainant_name, complainant_mobile, utrs, banks, account, amounts, total, entry_by, entry_date, status, action_date, action_by FROM ncrp_complaints WHERE ack = ? ORDER BY entry_date", ack);
  const kinds = q.all<any>("SELECT kind, sheet, COUNT(*) AS rows, SUM(amount) AS amount, SUM(disputed) AS disputed, COUNT(DISTINCT from_acct) AS accounts FROM ncrp_trail WHERE ack = ? GROUP BY kind ORDER BY rows DESC", ack).map((k) => ({ ...k, label: KIND_LABEL[k.kind] ?? k.sheet }));
  const layers = q.all<any>("SELECT layer, COUNT(*) AS rows, SUM(amount) AS amount, SUM(COALESCE(disputed, amount)) AS disputed, COUNT(DISTINCT to_acct) AS accounts FROM ncrp_trail WHERE ack = ? AND kind = 'transfer' GROUP BY layer ORDER BY layer", ack);
  const total = kinds.reduce((s, k) => s + k.rows, 0);
  const transfers = q.all<any>(`SELECT ${TRAIL_COLS} FROM ncrp_trail WHERE ack = ? AND kind = 'transfer' ORDER BY layer, txn_date LIMIT 2000`, ack).map(rowOut);
  const actions = q.all<any>(`SELECT ${TRAIL_COLS} FROM ncrp_trail WHERE ack = ? AND kind NOT IN ('transfer','low_value','old') ORDER BY kind, txn_date LIMIT 1500`, ack).map(rowOut);
  const files = q.all<any>("SELECT DISTINCT f.name, f.sha256, f.imported_at FROM ncrp_files f WHERE f.id IN (SELECT DISTINCT file_id FROM ncrp_trail WHERE ack = ? UNION SELECT DISTINCT file_id FROM ncrp_complaints WHERE ack = ?)", ack, ack);
  const repeat = q.all<any>(`SELECT a.acct, a.acks, a.received, a.bank, a.is_nodal FROM ncrp_accounts a WHERE a.acks >= 2 AND a.acct IN (SELECT to_acct FROM ncrp_trail WHERE ack = ? AND kind = 'transfer') ORDER BY a.is_nodal, a.acks DESC LIMIT 30`, ack);
  return { ack, found: register.length + total > 0, register, kinds, layers, total_rows: total, transfers, transfers_truncated: (layers.reduce((s, l) => s + l.rows, 0)) > transfers.length, actions, files, repeat_accounts: repeat };
}

/** Masks complainant mobiles and bank-staff contacts unless the viewer may and asked to see them. */
export function maskNcrp<T>(v: T, unmasked: boolean): T {
  if (unmasked) return v;
  const walk = (x: any, key = ""): any => {
    if (typeof x === "string") return key === "complainant_mobile" ? "XXXXXX" + x.slice(-4) : key === "action_by" || key === "Branch Manager Name & Contact Details" ? maskContact(x) : x;
    if (Array.isArray(x)) return x.map((y) => walk(y, key));
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y, k)]));
    return x;
  };
  return walk(v);
}
