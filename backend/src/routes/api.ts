// App API for the frontend (§7.2), base /api.
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import ExcelJS from "exceljs";
import { config } from "../config.ts";
import { q, J } from "../db/index.ts";
import { actionView, approveAction, getAction, previewAction, rejectAction, rollbackAction } from "../council/actions.ts";
import { councilAvailability } from "../council/ollama.ts";
import { debateView, startDebate } from "../council/orchestrator.ts";
import { audit, verifyChain } from "../services/audit.ts";
import {
  caseAccess, listUsers, login, logout, requireCaseEdit, requireCaseView, requireRole, type User,
} from "../services/auth.ts";
import { caseMembers, caseSummary, createCase, dashboard, getCase, listCases } from "../services/cases.ts";
import { alertView, alertsFor, getAlertRow, grantAccess, pendingAccessRequests, requestAccess } from "../services/crosscase.ts";
import { diffRuns } from "../services/diff.ts";
import { checkEngine, engineStatus, initEngine, waitForSpawn } from "../services/engine.ts";
import { fileById, fileBySha, filesOf, storeUpload, KINDS, REPLY_KINDS } from "../services/evidence.ts";
import { bus, type AppEvent } from "../services/events.ts";
import { gatewayState, lookup, setGateway } from "../services/gateway.ts";
import { buildGraph, type Layer } from "../services/graph.ts";
import { activeOverrides, addOverride, removeOverride, statementOfTxn } from "../services/overrides.ts";
import { analyzeNow, queueAnalyze, queueIngest, queueState, rerunFor, runsOf } from "../services/pipeline.ts";
import { runProbe, saveWatch, PROBE_FIELDS } from "../services/probes.ts";
import { buildEvidencePack, canUnmask, hashReport, packFile, SECTIONS, type Section } from "../services/reports.ts";
import { createFromSuggestion, getRequest, markReplyIn, provisions, requestView, requestsOf, transition, updateDraft, type ReqStatus } from "../services/requests.ts";
import {
  accountDirectory, analysisOf, complaintsOf, currentAnalysis, currentAnalyzeRun, getRun, ingestRunIdsOf, statementsOf, transactionsOf, txnById,
} from "../services/state.ts";
import { bad, forbidden, newId, notFound } from "../services/util.ts";
import { complaintDomains, intelligence, transactionsCsv, transactionsXlsx } from "../services/intel.ts";
import { aliasOf, body, maskDeep, me, params, query } from "./helpers.ts";
import { chairVerdict, lastVerdict } from "../council/ncrp_chair.ts";
import { filesIn, importNcrp, importState, maskNcrp, ncrpAccount, ncrpAck, ncrpFiles, ncrpSearch, ncrpStats, topAccounts } from "../services/ncrp.ts";

const NCRP_ROLES = ["io", "supervisor", "r4c_analyst", "administrator"] as const;
/** Complainant mobiles and bank-staff contacts are masked unless an IO or supervisor asks to see them (logged). */
const ncrpUnmask = (u: User, req: any) => query(req).unmask === "1" && (u.role === "io" || u.role === "supervisor");

export async function apiRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------ auth
  app.get("/auth/users", async () => listUsers());
  app.post("/auth/login", async (req) => {
    const { user_id } = body<{ user_id: string }>(req);
    const r = login(user_id);
    audit(r.user, "auth.login", {});
    return r;
  });
  app.post("/auth/role", async (req) => {
    const u = me(req);
    const { user_id } = body<{ user_id: string }>(req);
    if (req.token) logout(req.token);
    const r = login(user_id);
    audit(r.user, "auth.switch", { detail: { from: u.id } });
    return r;
  });
  app.post("/auth/logout", async (req) => { if (req.token) logout(req.token); return { ok: true }; });
  app.get("/auth/me", async (req) => me(req));

  // ------------------------------------------------------------ system
  app.get("/system/status", async (req) => {
    me(req);
    const [council] = await Promise.all([councilAvailability()]);
    const st = await checkEngine();
    return { engine: st, council, gateway: gatewayState(), queue: queueState(), eval_report: evalReport() };
  });
  app.put("/system/gateway", async (req) => {
    const u = me(req);
    requireRole(u, "supervisor", "io", "administrator");
    return setGateway(u, !!body(req).enabled);
  });
  app.put("/system/engine", async (req) => {
    const u = me(req);
    requireRole(u, "supervisor", "administrator");
    const mode = body(req).mode;
    if (!["spawn", "external"].includes(mode)) throw bad("mode must be spawn or external");
    initEngine(mode);
    await waitForSpawn();
    audit(u, "system.engine_mode", { detail: { mode } });
    return checkEngine();
  });

  // ------------------------------------------------------------ dashboard & cases
  app.get("/dashboard", async (req) => {
    const u = me(req);
    const d = dashboard(u);
    return { ...d, alerts: alertsFor(u).filter((a) => a.status !== "dismissed").slice(0, 8), replies: replyInbox(u), gateway: gatewayState() };
  });
  app.get("/cases", async (req) => listCases(me(req)));
  app.post("/cases", async (req) => {
    const u = me(req);
    requireRole(u, "io", "supervisor");
    const b = body(req);
    if (!b.title || !b.fraud_type) throw bad("title and fraud_type are required");
    return createCase(u, b);
  });
  app.get("/cases/:id", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const c = getCase(id)!;
    audit(u, "case.view", { caseId: id });
    const a = currentAnalysis(id);
    const complaints = complaintsOf(id);
    const dir = accountDirectory(id);
    const out = {
      ...caseSummary(c), access, can_edit: access === "own" || access === "unit", members: caseMembers(id),
      complaint: complaints[0] ? { summary: complaints[0].summary, fraud_type: complaints[0].fraud_type, indicators: complaints[0].indicators } : null,
      victims: complaints.flatMap((x) => x.victims), trails: a.trails, run: a.run ? runMeta(a.run) : null,
      accounts: [...dir.values()],
      flags: q.all("SELECT * FROM review_flags WHERE case_id = ? AND cleared_at IS NULL ORDER BY created_at DESC", id),
      grant: access === "grant" ? q.get("SELECT * FROM access_grants WHERE case_id = ? AND user_id = ? ORDER BY expires_at DESC LIMIT 1", id, u.id) : null,
    };
    return access === "grant" ? maskDeep(out) : out;
  });

  // ------------------------------------------------------------ evidence
  app.get("/cases/:id/evidence", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseView(u, id);
    const sts = statementsOf(id);
    const files = filesOf(id).map((f) => ({ ...f, stored_path: undefined, statement: sts.find((s) => s.statement.statement_id === f.statement_id)?.statement ?? null }));
    const total = sts.reduce((s, x) => s + x.balance.rows_total, 0), pass = sts.reduce((s, x) => s + x.balance.rows_pass, 0);
    return { files, kinds: KINDS, reply_kinds: REPLY_KINDS, balance: { rows: total, pass, rate: total ? pass / total : null, target: 0.95 }, queue: queueState(id) };
  });
  app.post("/cases/:id/evidence", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseEdit(u, id);
    const out: any[] = [];
    const fields: Record<string, string> = {};
    const errors: any[] = [];
    for await (const part of req.parts()) {
      if (part.type === "field") { fields[part.fieldname] = String(part.value); continue; }
      try {
        const ev = await storeUpload(id, { filename: part.filename, stream: part.file }, { kind: fields.kind, source: fields.source }, u);
        queueIngest(ev.id, { trigger: "upload", actor: u });
        out.push({ ...ev, stored_path: undefined });
      } catch (e: any) {
        part.file.resume();
        errors.push({ file: part.filename, error: e.message, status: e.status ?? 500, detail: e.detail ?? null });
      }
    }
    return { files: out, errors };
  });
  app.post("/evidence/:fid/reprocess", async (req) => {
    const u = me(req);
    const f = fileById(params(req).fid);
    if (!f) throw notFound();
    requireCaseEdit(u, f.case_id);
    queueIngest(f.id, { trigger: "manual", actor: u });
    return { queued: true };
  });
  app.get("/evidence/:sha/original", async (req, reply) => {
    const u = me(req);
    const files = fileBySha(params(req).sha).filter((f) => caseAccess(u, f.case_id));
    if (!files.length) throw forbidden("No access to this file");
    const f = files[0];
    audit(u, "evidence.view_original", { caseId: f.case_id, target: f.label, detail: { sha256: f.sha256 } });
    const ext = path.extname(f.original_name).toLowerCase();
    const ct = ext === ".pdf" ? "application/pdf" : ext === ".csv" ? "text/csv; charset=utf-8" : ext === ".txt" ? "text/plain; charset=utf-8" : ext === ".xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/octet-stream";
    reply.header("content-type", ct).header("content-disposition", `inline; filename="${f.original_name}"`).header("x-sha256", f.sha256);
    return reply.send(fs.createReadStream(f.stored_path));
  });
  // source rows around a line (CSV/TXT/XLSX); PDFs are opened at the page
  app.get("/evidence/:sha/page/:n", async (req) => {
    const u = me(req);
    const { sha, n } = params(req);
    const files = fileBySha(sha).filter((f) => caseAccess(u, f.case_id));
    if (!files.length) throw forbidden("No access to this file");
    const f = files[0];
    const line = Number(query(req).line ?? 0);
    const ctx = Math.min(12, Number(query(req).context ?? 4));
    const ext = path.extname(f.original_name).toLowerCase();
    if (ext === ".pdf") return { type: "pdf", page: Number(n), line, url: `/api/evidence/${sha}/original#page=${n}`, label: f.label, name: f.original_name, sha256: f.sha256 };
    let lines: string[] = [];
    if (ext === ".xlsx") {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(f.stored_path);
      const ws = wb.worksheets[0];
      ws.eachRow({ includeEmpty: true }, (row) => { lines.push((row.values as any[]).slice(1).map((v) => (v ?? "")).join(" | ")); });
    } else lines = fs.readFileSync(f.stored_path, "utf8").split(/\r?\n/);
    const from = Math.max(1, line - ctx), to = Math.min(lines.length, line + ctx);
    return { type: "rows", label: f.label, name: f.original_name, sha256: f.sha256, header: lines[0] ?? "", line, rows: lines.slice(from - 1, to).map((t, i) => ({ line: from + i, text: t })) };
  });

  // ------------------------------------------------------------ mapping
  app.get("/statements/:sid/mapping", async (req) => {
    const u = me(req);
    const { sid } = params(req);
    // statement ids come from the file hash, so the same statement can sit in two cases: ?case_id= picks the case
    const cid = query(req).case_id as string | undefined;
    const f = q.get<{ id: string; case_id: string; label: string; sha256: string; original_name: string }>(`SELECT id, case_id, label, sha256, original_name FROM evidence_files WHERE statement_id = ?${cid ? " AND case_id = ?" : ""} ORDER BY received_at DESC LIMIT 1`, sid, ...(cid ? [cid] : []));
    if (!f) throw notFound();
    requireCaseView(u, f.case_id);
    const st = statementsOf(f.case_id).find((s) => s.statement.statement_id === sid);
    if (!st) throw notFound("Statement not in the current run");
    const txns = transactionsOf([st.run_id]);
    const byId = new Map(txns.map((t) => [t.txn_id, t]));
    const failures = st.balance.failures.map((x) => ({ ...x, txn: byId.get(x.txn_id) ?? null }));
    const corrected = txns.filter((t) => t.corrections.length || t.excluded);
    const ovs = activeOverrides(f.case_id).filter((o) => { const p = J.p<any>(o.payload, {}); return p.statement_id === sid || (p.txn_id && statementOfTxn(p.txn_id) === sid); });
    return { file: f, statement: st.statement, mapping: st.mapping, balance: st.balance, failures, corrected, overrides: ovs.map((o) => ({ ...o, payload: J.p(o.payload, {}) })), rows: txns.slice(0, 400) };
  });
  app.put("/statements/:sid/mapping", async (req) => {
    const u = me(req);
    const { sid } = params(req);
    const cid = query(req).case_id as string | undefined;
    const f = q.get<{ id: string; case_id: string }>(`SELECT id, case_id FROM evidence_files WHERE statement_id = ?${cid ? " AND case_id = ?" : ""} ORDER BY received_at DESC LIMIT 1`, sid, ...(cid ? [cid] : []));
    if (!f) throw notFound();
    requireCaseEdit(u, f.case_id);
    const { columns, reason } = body<{ columns: Record<string, string>; reason?: string }>(req);
    const st = statementsOf(f.case_id).find((s) => s.statement.statement_id === sid)!;
    const changed = Object.entries(columns ?? {}).filter(([i, role]) => st.mapping.columns.find((c) => c.index === Number(i))?.role !== role);
    if (!changed.length) return { changed: 0 };
    const ovs = changed.map(([index, role]) => ({ type: "column_map" as const, payload: { statement_id: sid, index: Number(index), role } }));
    ovs.forEach((o) => addOverride(f.case_id, o.type, o.payload, { source: "officer", reason: reason ?? "officer remap", by: u.id }));
    audit(u, "mapping.remap", { caseId: f.case_id, target: sid, detail: { changed } });
    void rerunFor(f.case_id, ovs, u, "officer remap");
    return { changed: changed.length, rerun: "queued" };
  });
  app.post("/transactions/:tid/fix", async (req) => {
    const u = me(req);
    const { tid } = params(req);
    const b = body<{ case_id: string; action: "correct" | "exclude"; field?: string; value?: unknown; reason: string }>(req);
    requireCaseEdit(u, b.case_id);
    const t = txnById(b.case_id, tid);
    if (!t) throw notFound("Unknown transaction");
    if (!b.reason?.trim()) throw bad("Every fix needs a reason (it is evidence too)");
    let ov: { type: "row_exclusion" | "cell_correction"; payload: Record<string, unknown> };
    if (b.action === "exclude") ov = { type: "row_exclusion", payload: { txn_id: tid } };
    else {
      if (!["balance", "amount", "direction"].includes(String(b.field))) throw bad("field must be balance, amount or direction");
      ov = { type: "cell_correction", payload: { txn_id: tid, field: b.field, value: b.field === "direction" ? String(b.value).toUpperCase() : Number(b.value), from: (t as any)[b.field!] } };
    }
    const oid = addOverride(b.case_id, ov.type, ov.payload, { source: "officer", reason: b.reason, by: u.id });
    audit(u, `row.${b.action}`, { caseId: b.case_id, target: tid, detail: { ...ov.payload, reason: b.reason } });
    void rerunFor(b.case_id, [ov], u, "officer fix");
    return { override_id: oid, rerun: "queued" };
  });
  app.delete("/overrides/:oid", async (req) => {
    const u = me(req);
    const o = q.get<any>("SELECT * FROM overrides WHERE id = ?", params(req).oid);
    if (!o) throw notFound();
    requireCaseEdit(u, o.case_id);
    removeOverride(o.id, u.id);
    audit(u, "override.remove", { caseId: o.case_id, target: o.id, detail: { type: o.type } });
    void rerunFor(o.case_id, [{ type: o.type, payload: J.p(o.payload, {}) }], u, "override removed");
    return { removed: true };
  });
  app.get("/cases/:id/overrides", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseView(u, id);
    return activeOverrides(id).map((o) => ({ ...o, payload: J.p(o.payload, {}) }));
  });

  // ------------------------------------------------------------ transactions (source rows)
  app.get("/cases/:id/transactions", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const qs = query(req);
    let txns = transactionsOf(ingestRunIdsOf(id, currentAnalyzeRun(id)));
    if (qs.ids) { const want = new Set(String(qs.ids).split(",")); txns = txns.filter((t) => want.has(t.txn_id)); }
    if (qs.account) txns = txns.filter((t) => t.account_id === qs.account);
    const out = txns.slice(0, Math.min(2000, Number(qs.limit ?? 500)));
    return access === "grant" ? maskDeep(out) : out;
  });

  // normalised transactions in the common schema (download)
  app.get("/cases/:id/transactions.:fmt", async (req, reply) => {
    const u = me(req);
    const { id, fmt } = params(req);
    const access = requireCaseView(u, id);
    const run = currentAnalyzeRun(id);
    const txns = transactionsOf(ingestRunIdsOf(id, run));
    const masked = access === "grant" || query(req).masked !== "false";
    audit(u, "transactions.export", { caseId: id, detail: { fmt, rows: txns.length, masked } });
    const base = `normalised_transactions_${(getCase(id)?.case_no ?? id).replace(/\//g, "-")}${masked ? "_masked" : ""}`;
    if (fmt === "csv") return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${base}.csv"`).send(transactionsCsv(txns, masked));
    if (fmt !== "xlsx") throw bad("format must be csv or xlsx");
    const tmp = path.join(config.exportsDir, `${newId("tx")}.xlsx`);
    await transactionsXlsx(tmp, txns, masked);
    const buf = fs.readFileSync(tmp);
    fs.rmSync(tmp, { force: true });
    return reply.header("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").header("content-disposition", `attachment; filename="${base}.xlsx"`).send(buf);
  });
  // domain & IP intelligence dossier (S08 + report section)
  app.get("/cases/:id/intel", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const a = currentAnalysis(id);
    const out = intelligence(a.entities, a.relations, a.findings, complaintDomains(complaintsOf(id)));
    return access === "grant" ? maskDeep(out) : out;
  });

  // ------------------------------------------------------------ trail & graph
  app.get("/cases/:id/trails", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const run = currentAnalyzeRun(id);
    const a = analysisOf(run?.id);
    const dir = accountDirectory(id, ingestRunIdsOf(id, run));
    const ids = new Set(a.edges.flatMap((e) => [e.debit_txn_id, e.credit_txn_id]).filter(Boolean) as string[]);
    const txns = transactionsOf(ingestRunIdsOf(id, run)).filter((t) => ids.has(t.txn_id));
    const out = { run: run ? runMeta(run) : null, trails: a.trails, edges: a.edges, accounts: [...dir.values()], risk: a.risk.map((r) => ({ account_id: r.account_id, final_band: r.final_band, band_source: r.band_source, is_victim: r.is_victim })), txns, victims: complaintsOf(id).flatMap((c) => c.victims) };
    return access === "grant" ? maskDeep(out) : out;
  });
  app.get("/cases/:id/graph", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const layers = new Set(String(query(req).layers ?? "money,infrastructure,phones,inferences").split(",").filter(Boolean) as Layer[]);
    const g = buildGraph(id, layers, query(req).run_id);
    return access === "grant" ? maskDeep(g) : g;
  });
  app.post("/edges/:eid/decision", async (req) => {
    const u = me(req);
    const { eid } = params(req);
    const b = body<{ case_id: string; decision: "confirm" | "reject"; reason?: string }>(req);
    requireCaseEdit(u, b.case_id);
    if (!["confirm", "reject"].includes(b.decision)) throw bad("decision must be confirm or reject");
    const e = currentAnalysis(b.case_id).edges.find((x) => x.edge_id === eid);
    if (!e) throw notFound("Unknown edge in the current run");
    const ov = { type: "link_decision" as const, payload: { edge_id: eid, decision: b.decision, officer_id: u.id } };
    addOverride(b.case_id, ov.type, ov.payload, { source: "officer", reason: b.reason ?? `officer ${b.decision}ed against source rows`, by: u.id });
    audit(u, `edge.${b.decision}`, { caseId: b.case_id, target: eid, detail: { reason: b.reason ?? null, debit: e.debit_txn_id, credit: e.credit_txn_id } });
    const before = currentAnalyzeRun(b.case_id)?.id ?? null;
    const after = await rerunFor(b.case_id, [ov], u, `edge ${b.decision}`);
    return { run_id: after, diff: after ? diffRuns(b.case_id, after, before) : null };
  });

  // ------------------------------------------------------------ risk
  app.get("/cases/:id/accounts", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const run = currentAnalyzeRun(id);
    const a = analysisOf(run?.id);
    const dir = accountDirectory(id, ingestRunIdsOf(id, run));
    const flags = q.all<any>("SELECT * FROM review_flags WHERE case_id = ? AND cleared_at IS NULL", id);
    const reviews = q.all<any>("SELECT * FROM officer_reviews WHERE case_id = ? ORDER BY at DESC", id);
    const out = {
      run: run ? runMeta(run) : null,
      accounts: a.risk.map((r) => ({ ...r, info: dir.get(r.account_id) ?? null, flags: flags.filter((f) => f.target === r.account_id), review: reviews.find((x) => x.account_id === r.account_id) ?? null, clusters: a.clusters.filter((c) => c.account_ids.includes(r.account_id)).map((c) => c.cluster_id) })),
      clusters: a.clusters,
    };
    return access === "grant" ? maskDeep(out) : out;
  });
  app.get("/accounts/:aid", async (req) => {
    const u = me(req);
    const { aid } = params(req);
    const caseId = String(query(req).case ?? "");
    const access = requireCaseView(u, caseId);
    const run = currentAnalyzeRun(caseId);
    const a = analysisOf(run?.id);
    const r = a.risk.find((x) => x.account_id === aid);
    const dir = accountDirectory(caseId, ingestRunIdsOf(caseId, run));
    const txns = transactionsOf(ingestRunIdsOf(caseId, run)).filter((t) => t.account_id === aid);
    audit(u, "account.view", { caseId, target: aid });
    const out = {
      run: run ? runMeta(run) : null, account_id: aid, info: dir.get(aid) ?? null, risk: r ?? null, txns,
      edges: a.edges.filter((e) => e.from.account_id === aid || e.to.account_id === aid),
      trails: a.trails.filter((t) => t.first_beneficiary === aid || t.edge_ids.some((id) => a.edges.find((e) => e.edge_id === id && (e.from.account_id === aid || e.to.account_id === aid)))).map((t) => t.victim_id),
      clusters: a.clusters.filter((c) => c.account_ids.includes(aid)),
      flags: q.all("SELECT * FROM review_flags WHERE case_id = ? AND target = ? AND cleared_at IS NULL", caseId, aid),
      reviews: q.all("SELECT * FROM officer_reviews WHERE case_id = ? AND account_id = ? ORDER BY at DESC", caseId, aid),
      alerts: alertsFor(u).filter((al) => al.entity_id.endsWith(aid)),
    };
    return access === "grant" ? maskDeep(out) : out;
  });
  app.post("/accounts/:aid/review", async (req) => {
    const u = me(req);
    const { aid } = params(req);
    const b = body<{ case_id: string; decision: "confirm_flag" | "dismiss"; reason: string }>(req);
    requireCaseEdit(u, b.case_id);
    if (!b.reason?.trim()) throw bad("A reason is required");
    q.run("INSERT INTO officer_reviews (id, case_id, account_id, decision, reason, user_id, at) VALUES (?,?,?,?,?,?,?)", `rev_${Date.now()}`, b.case_id, aid, b.decision, b.reason, u.id, new Date().toISOString());
    audit(u, `account.${b.decision}`, { caseId: b.case_id, target: aid, detail: { reason: b.reason } });
    return { ok: true, note: "Recorded. The officer's review never changes the engine's band." };
  });
  app.get("/cases/:id/clusters", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseView(u, id);
    return currentAnalysis(id).clusters;
  });

  // ------------------------------------------------------------ infrastructure & search
  app.get("/cases/:id/infra", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const a = currentAnalysis(id);
    const out = { run: a.run ? runMeta(a.run) : null, entities: a.entities, relations: a.relations, findings: a.findings, correlations: a.correlations, gateway: gatewayState() };
    return access === "grant" ? maskDeep(out) : out;
  });
  app.get("/entities/:eid", async (req) => {
    const u = me(req);
    const caseId = String(query(req).case ?? "");
    requireCaseView(u, caseId);
    const { eid } = params(req);
    const a = currentAnalysis(caseId);
    const ent = a.entities.find((e) => e.entity_id === eid);
    if (!ent) throw notFound();
    const rels = a.relations.filter((r) => r.from === eid || r.to === eid);
    lookup(u, caseId, ent.type, ent.value);
    return { entity: ent, relations: rels, neighbours: a.entities.filter((e) => rels.some((r) => r.from === e.entity_id || r.to === e.entity_id) && e.entity_id !== eid), findings: a.findings.filter((f) => f.entity_ids.includes(eid)), alerts: alertsFor(u).filter((x) => x.entity_id === eid) };
  });
  app.get("/search", async (req) => {
    const u = me(req);
    const term = String(query(req).q ?? "").trim().toLowerCase();
    if (term.length < 3) return { results: [] };
    const caseIds = listCases(u).map((c) => c.id);
    const results: any[] = [];
    const granted = new Set(caseIds.filter((cid) => caseAccess(u, cid) === "grant"));
    for (const cid of caseIds) {
      const c = getCase(cid)!;
      const a = currentAnalysis(cid);
      for (const e of a.edges) if ((e.utr ?? "").toLowerCase().includes(term)) results.push({ type: "utr", value: e.utr, case_id: cid, case_no: c.case_no, link: `/cases/${cid}/trail?edge=${e.edge_id}` });
      for (const [aid, d] of accountDirectory(cid)) if ((d.number ?? "").includes(term) || aid.toLowerCase().includes(term) || (d.holder ?? "").toLowerCase().includes(term)) results.push({ type: "account", value: `…${(d.number ?? aid).slice(-4)} · ${d.bank ?? ""}`, case_id: cid, case_no: c.case_no, link: `/cases/${cid}/risk/${aid}` });
      for (const e of a.entities) if (e.type !== "account" && (e.value.toLowerCase().includes(term) || e.display.toLowerCase().includes(term))) results.push({ type: e.type, value: e.display, case_id: cid, case_no: c.case_no, link: `/cases/${cid}/infra?entity=${encodeURIComponent(e.entity_id)}` });
      for (const t of a.trails) {
        for (const u of t.victim_utrs?.length ? t.victim_utrs : [t.victim_utr]) if (u.toLowerCase().includes(term)) results.push({ type: "victim UTR", value: `${u} · ${t.victim_id}`, case_id: cid, case_no: c.case_no, link: `/cases/${cid}/trail?utr=${u}` });
        if ((t.ack_no ?? "").includes(term)) results.push({ type: "acknowledgement", value: `${t.ack_no} · ${t.victim_id}`, case_id: cid, case_no: c.case_no, link: `/cases/${cid}/trail?utr=${t.victim_utr}` });
      }
      // UPI IDs and counterparties as they appear in statement rows (relationship discovery across accounts)
      const seenCp = new Set<string>();
      for (const t of transactionsOf(ingestRunIdsOf(cid, a.run))) {
        for (const v of [t.cp_vpa, t.cp_name]) {
          if (!v || seenCp.has(v) || !v.toLowerCase().includes(term)) continue;
          seenCp.add(v);
          results.push({ type: t.cp_vpa === v ? "UPI ID in statements" : "counterparty in statements", value: `${v} · ${t.account_id}`, case_id: cid, case_no: c.case_no, link: `/cases/${cid}/risk/${t.account_id}` });
        }
        if (seenCp.size > 15) break;
      }
    }
    // NCRP lookup (imported portal exports): accounts, acknowledgements and UTRs across all complaints
    if ((NCRP_ROLES as readonly string[]).includes(u.role)) {
      const n = ncrpSearch(String(query(req).q ?? "").trim(), { names: false });   // UTRs are case-sensitive
      for (const a of n.accounts.slice(0, 6)) results.push({ type: "NCRP account", value: `${a.acct} · ${a.acks} complaint${a.acks === 1 ? "" : "s"}`, case_id: null, case_no: "NCRP records", link: `/ncrp?acct=${encodeURIComponent(a.acct)}` });
      for (const a of n.acks.slice(0, 4)) results.push({ type: "NCRP acknowledgement", value: a.ack, case_id: null, case_no: "NCRP records", link: `/ncrp?ack=${a.ack}` });
      for (const a of n.utrs.slice(0, 4)) results.push({ type: "NCRP UTR", value: `${term} · ack ${a.ack}`, case_id: null, case_no: "NCRP records", link: `/ncrp?ack=${a.ack}&utr=${encodeURIComponent(term)}` });
    }
    audit(u, "search", { detail: { q: term, hits: results.length } });
    const shown = results.map((r) => (granted.has(r.case_id) ? maskDeep({ ...r, link: r.link.replace(/[A-Z][A-Z0-9]{1,11}:\d{6,}/g, (m: string) => aliasOf(m)) }) : r));
    const dedup = [...new Map(shown.map((r) => [`${r.type}:${r.value}:${r.case_id}`, r])).values()];
    return { results: dedup.slice(0, 40) };
  });

  // ------------------------------------------------------------ NCRP lookup (bulk portal exports, all complaints)
  app.get("/ncrp/stats", async (req) => {
    requireRole(me(req), ...NCRP_ROLES);
    return { ...ncrpStats(), ...topAccounts(40) };
  });
  app.get("/ncrp/files", async (req) => {
    requireRole(me(req), ...NCRP_ROLES);
    return ncrpFiles();
  });
  app.get("/ncrp/search", async (req) => {
    const u = me(req);
    requireRole(u, ...NCRP_ROLES);
    const term = String(query(req).q ?? "").trim();
    if (term.length < 3) return { accounts: [], utrs: [], acks: [], complainants: [] };
    const r = ncrpSearch(term, { names: true });
    audit(u, "ncrp.search", { target: term.slice(0, 80), detail: { accounts: r.accounts.length, acks: r.acks.length, utrs: r.utrs.length, complainants: r.complainants.length } });
    return maskNcrp(r, false);
  });
  app.get("/ncrp/account", async (req) => {
    const u = me(req);
    requireRole(u, ...NCRP_ROLES);
    const acct = String(query(req).acct ?? "").trim();
    if (!acct) throw bad("acct is required");
    const r: any = ncrpAccount(acct);
    // the same account number in a case the user can see (statement or complaint)
    const digits = (s: string) => s.replace(/\D/g, "").replace(/^0+/, "");
    r.cases = [];
    if (/\d{6,}/.test(r.acct)) for (const c of listCases(u)) for (const [aid, d] of accountDirectory(c.id)) if (d.number && digits(d.number) === digits(r.acct)) r.cases.push({ case_id: c.id, case_no: c.case_no, account_id: aid, holder: d.holder });
    const unmask = ncrpUnmask(u, req);
    audit(u, unmask ? "ncrp.lookup_unmasked" : "ncrp.lookup", { target: r.acct, detail: { found: r.found, complaints: r.complaints.length } });
    return { ...maskNcrp(r, unmask), can_unmask: u.role === "io" || u.role === "supervisor", unmasked: unmask };
  });
  app.get("/ncrp/ack/:ack", async (req) => {
    const u = me(req);
    requireRole(u, ...NCRP_ROLES);
    const { ack } = params(req);
    const r = ncrpAck(String(ack).trim());
    const unmask = ncrpUnmask(u, req);
    audit(u, unmask ? "ncrp.ack_unmasked" : "ncrp.ack", { target: String(ack), detail: { found: r.found, rows: r.total_rows } });
    return { ...maskNcrp(r, unmask), can_unmask: u.role === "io" || u.role === "supervisor", unmasked: unmask };
  });
  /** The Council Chair's verdict on an account (local LLM over a numbered fact brief; AI inference, cached). */
  app.get("/ncrp/chair", async (req) => {
    requireRole(me(req), ...NCRP_ROLES);
    return lastVerdict(String(query(req).acct ?? "").trim());
  });
  app.post("/ncrp/chair", async (req) => {
    const u = me(req);
    requireRole(u, ...NCRP_ROLES);
    const { acct, fresh } = body<{ acct: string; fresh?: boolean }>(req);
    if (!acct?.trim()) throw bad("acct is required");
    const r = await chairVerdict(acct.trim(), u, { fresh: !!fresh });
    if (!r) throw notFound("Account not in the imported NCRP records");
    return r;
  });
  /** Imports a folder on this machine (the app is local-only). Runs in the background; /ncrp/stats shows progress. */
  app.post("/ncrp/import", async (req, reply) => {
    const u = me(req);
    requireRole(u, "supervisor", "administrator");
    const { folder } = body<{ folder: string }>(req);
    if (!folder?.trim()) throw bad("folder is required");
    if (importState.running) throw bad("An import is already running");
    let files: string[];
    try { files = filesIn(folder.trim()); } catch (e) { throw bad((e as Error).message); }
    if (!files.length) throw bad("No .xlsx or .csv files in that folder");
    importNcrp(files, u).catch(() => { /* recorded in importState.error */ });
    reply.code(202);
    return { started: true, files: files.length };
  });

  // ------------------------------------------------------------ timeline
  app.get("/cases/:id/timeline", async (req) => {
    const u = me(req);
    const { id } = params(req);
    const access = requireCaseView(u, id);
    const a = currentAnalysis(id);
    const dir = accountDirectory(id);
    const name = (aid?: string) => (aid ? `…${(dir.get(aid)?.number ?? aid).slice(-4)}` : "");
    const events: any[] = [];
    for (const e of a.edges) events.push({ ts_utc: e.ts_utc, kind: "money", fact: e.status === "fact", title: `${name(e.from.account_id) || e.from.external} → ${name(e.to.account_id) || e.to.external}`, detail: `₹${e.amount.toLocaleString("en-IN")} · ${e.channel}${e.utr ? " · UTR " + e.utr : ""}`, ref: e.edge_id, hop: e.hop_level });
    for (const r of a.relations) if (r.valid_from && r.type === "logged_in_from") events.push({ ts_utc: r.valid_from, kind: "login", fact: r.status === "fact", title: `Login · ${a.entities.find((x) => x.entity_id === r.to)?.display ?? r.to}`, detail: `${r.type.replace(/_/g, " ")} (from lawful reply)`, ref: r.relation_id });
    for (const en of a.entities) {
      const created = (en.attributes as any)?.created;
      // the engine gives the registration time as ISO ("2026-07-15T00:00:00Z"); the timeline shows it as a date
      if (en.type === "domain" && created) events.push({ ts_utc: `${String(created).slice(0, 10)}T00:00:00Z`, kind: "infra", fact: true, title: `Domain registered · ${en.display}`, detail: `${(en.attributes as any).registrar ?? ""}`, ref: en.entity_id, date_only: true });
    }
    for (const c of a.correlations) for (const ev of c.events) events.push({ ts_utc: ev.ts_utc, kind: "correlation", fact: c.strength === "strong", title: `${ev.source} · ${ev.ip}${ev.port ? ":" + ev.port : ""}`, detail: `original ${ev.ts_original} ${ev.tz} · ${c.strength}`, ref: c.correlation_id });
    const timed = events.filter((e) => typeof e.ts_utc === "string" && !Number.isNaN(Date.parse(e.ts_utc)));
    timed.sort((x, y) => x.ts_utc.localeCompare(y.ts_utc));
    const out = { events: timed, correlations: a.correlations, untimed: events.length - timed.length };
    return access === "grant" ? maskDeep(out) : out;
  });
  app.get("/cases/:id/correlations", async (req) => {
    const u = me(req);
    requireCaseView(u, params(req).id);
    return currentAnalysis(params(req).id).correlations;
  });

  // ------------------------------------------------------------ lawful requests
  app.get("/cases/:id/requests", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseView(u, id);
    const a = currentAnalysis(id);
    const filed = requestsOf(id);
    const suggestions = a.requests.map((s, i) => ({ index: i, ...s, filed: filed.find((r) => r.org === s.org && r.identifiers === J.s(s.identifiers))?.id ?? null }));
    const replies = filesOf(id).filter((f) => f.reply_to_request).map((f) => ({ ...f, stored_path: undefined }));
    return { requests: filed.map(requestView), suggestions, provisions: provisions(), replies };
  });
  app.post("/cases/:id/requests", async (req) => requestView(createFromSuggestion(me(req), params(req).id, Number(body(req).suggestion_index))));
  app.put("/requests/:rid", async (req) => requestView(updateDraft(me(req), params(req).rid, body(req))));
  app.post("/requests/:rid/transition", async (req) => {
    const b = body<{ to: ReqStatus; note?: string }>(req);
    return requestView(transition(me(req), params(req).rid, b.to, b.note));
  });
  // reply upload (multipart)
  app.post("/requests/:rid/reply", async (req) => {
    const u = me(req);
    const r = getRequest(params(req).rid);
    if (!r) throw notFound();
    requireCaseEdit(u, r.case_id);
    let ev: any = null;
    if (!req.isMultipart()) throw bad("Upload the reply file (multipart form)");
    let kind = "";
    for await (const part of req.parts()) {
      if (part.type === "field") { if (part.fieldname === "kind") kind = String(part.value); continue; }
      ev = await storeUpload(r.case_id, { filename: part.filename, stream: part.file }, { kind: kind || undefined, source: `${r.org} (reply to ${r.id})`, replyTo: r.id }, u);
    }
    if (!ev) throw bad("No file received");
    markReplyIn(u, r.id, ev.id);
    queueIngest(ev.id, { trigger: "reply", actor: u, analyzeAfter: false });
    return { file: { ...ev, stored_path: undefined }, request: requestView(getRequest(r.id)!) };
  });
  // preview the reply as a diff before attaching (dry analysis including the reply)
  app.post("/requests/:rid/preview", async (req) => {
    const u = me(req);
    const r = getRequest(params(req).rid);
    if (!r?.reply_file_id) throw bad("No reply on this request yet");
    requireCaseView(u, r.case_id);
    const f = fileById(r.reply_file_id);
    if (!f?.ingest_run_id) throw bad("The reply is still being read");
    const before = currentAnalyzeRun(r.case_id)?.id ?? null;
    const prev = await analyzeNow(r.case_id, { trigger: `preview reply ${r.id}`, actor: u, previewFileIds: [f.id] });
    const reply = q.get<{ json: string }>("SELECT json FROM run_items WHERE run_id = ? AND kind = 'reply'", f.ingest_run_id);
    return { diff: prev ? diffRuns(r.case_id, prev, before) : null, reply: J.p(reply?.json, null), preview_run: prev };
  });
  app.post("/requests/:rid/attach", async (req) => {
    const u = me(req);
    const r = transition(u, params(req).rid, "attached");
    const before = currentAnalyzeRun(r.case_id)?.id ?? null;
    const after = await analyzeNow(r.case_id, { trigger: `reply attached ${r.id}`, actor: u });
    return { request: requestView(r), diff: after ? diffRuns(r.case_id, after, before) : null };
  });

  // ------------------------------------------------------------ cross-case
  app.get("/crosscase/alerts", async (req) => {
    const u = me(req);
    return { alerts: alertsFor(u), access_requests: u.role === "r4c_analyst" || u.role === "supervisor" ? pendingAccessRequests() : [] };
  });
  app.get("/crosscase/alerts/:id", async (req) => {
    const u = me(req);
    const row = getAlertRow(params(req).id);
    if (!row) throw notFound();
    const view = alertView(u, row);
    if (u.role === "io" && !view.cases.some((c) => c.visible && c.access)) throw forbidden();
    audit(u, "crosscase.view", { target: row.alert_id, detail: { visible: view.cases.filter((c) => c.visible).map((c) => c.case_id) } });
    if (row.status === "new" && view.cases.some((c) => c.access === "own")) q.run("UPDATE crosscase_alerts SET status = 'seen' WHERE alert_id = ?", row.alert_id);
    const maps = view.cases.map((c) => (c.visible && c.case_id ? { case_id: c.case_id, graph: (() => { const g = buildGraph(c.case_id!, new Set<Layer>(["money", "infrastructure", "phones"])); return c.access === "own" || c.access === "unit" ? g : maskDeep(g); })() } : null));
    // everything else the cases share: exact entity-id overlap of the engine's entities, with its own intermediary flags
    const visibleIds = view.cases.filter((c) => c.visible && c.case_id).map((c) => c.case_id!);
    let shared: any[] = [];
    if (visibleIds.length >= 2) {
      const [x, y] = visibleIds.map((cid) => currentAnalysis(cid).entities);
      shared = x.filter((e) => y.some((f) => f.entity_id === e.entity_id)).map((e) => ({ entity_id: e.entity_id, type: e.type, display: e.display, excluded: e.is_intermediary, why: e.is_intermediary ? `Excluded · ${e.intermediary_kind ?? "intermediary"}` : "Counted", alert: alertsFor(u).find((a) => a.entity_id === e.entity_id)?.recurrence ?? null }));
    }
    return { alert: view, maps, shared, register: recurrenceRegister(u) };
  });
  app.post("/crosscase/alerts/:id/dismiss", async (req) => {
    const u = me(req);
    requireRole(u, "r4c_analyst", "supervisor", "io");
    const reason = String(body(req).reason ?? "").trim();
    if (!reason) throw bad("A reason is required");
    q.run("UPDATE crosscase_alerts SET status = 'dismissed', dismissed_reason = ? WHERE alert_id = ?", reason, params(req).id);
    audit(u, "crosscase.dismiss", { target: params(req).id, detail: { reason } });
    return { ok: true };
  });
  app.post("/crosscase/alerts/:id/request-access", async (req) => {
    const u = me(req);
    const ids = requestAccess(u, params(req).id, String(body(req).reason ?? "Shared entity in my case"));
    audit(u, "crosscase.request_access", { target: params(req).id, detail: { requests: ids } });
    bus.emitEvent({ type: "access_request", data: { alert_id: params(req).id, user: u.id } });
    return { requested: ids.length };
  });
  app.post("/crosscase/grants", async (req) => {
    const u = me(req);
    requireRole(u, "r4c_analyst");
    const b = body<{ case_id: string; user_id: string; days?: number; reason: string; alert_id?: string }>(req);
    if (!b.reason?.trim()) throw bad("A reason is required");
    const g = grantAccess(b.case_id, b.user_id, u, b.reason, Math.min(30, Number(b.days ?? 7)), b.alert_id);
    audit(u, "crosscase.grant", { caseId: b.case_id, target: g.grant_id, detail: { to: b.user_id, expires: g.expires_at, alert: b.alert_id ?? null } });
    return g;
  });
  app.post("/crosscase/link", async (req) => {
    const u = me(req);
    requireRole(u, "r4c_analyst", "supervisor");
    const { alert_id } = body(req);
    const row = getAlertRow(alert_id);
    if (!row) throw notFound();
    const cases = q.all<{ case_id: string }>("SELECT case_id FROM alert_cases WHERE alert_id = ?", alert_id);
    for (const a of cases) for (const b of cases) if (a.case_id !== b.case_id) {
      const owner = q.get<{ owner_id: string }>("SELECT owner_id FROM cases WHERE id = ?", b.case_id)!.owner_id;
      grantAccess(a.case_id, owner, u, `Cases linked through alert ${alert_id}`, 30, alert_id);
    }
    q.run("UPDATE crosscase_alerts SET status = 'linked' WHERE alert_id = ?", alert_id);
    audit(u, "crosscase.link", { target: alert_id, detail: { cases: cases.map((c) => c.case_id) } });
    return { linked: cases.length };
  });
  app.get("/entities/recurrence", async (req) => recurrenceRegister(me(req)));

  // ------------------------------------------------------------ AI Council
  app.get("/council/status", async (req) => { me(req); return { ...(await councilAvailability()), settings: { rounds: config.ollama.rounds, sequential: config.ollama.sequential, temperature: config.ollama.temperature } }; });
  app.post("/cases/:id/council", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseEdit(u, id);
    const scope = body(req).scope ?? { kind: "case" };
    const did = await startDebate(u, id, scope);
    return { debate_id: did };
  });
  app.get("/cases/:id/council", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseView(u, id);
    const debates = q.all<any>("SELECT id, scope, status, started_at, finished_at, started_by, error FROM council_debates WHERE case_id = ? ORDER BY started_at DESC", id).map((d) => ({ ...d, scope: J.p(d.scope, {}) }));
    const actions = q.all<any>("SELECT * FROM council_actions WHERE case_id = ? ORDER BY created_at DESC", id).map(actionView);
    return { debates, actions };
  });
  app.get("/council/:did", async (req) => {
    const u = me(req);
    const d = debateView(params(req).did);
    if (!d) throw notFound();
    requireCaseView(u, d.case_id);
    return d;
  });
  app.post("/council/actions/:aid/preview", async (req) => { const u = me(req); const a = getAction(params(req).aid); if (!a) throw notFound(); requireCaseView(u, a.case_id); return previewAction(u, a.id); });
  app.post("/council/actions/:aid/approve", async (req) => approveAction(me(req), params(req).aid, body(req)));
  app.post("/council/actions/:aid/reject", async (req) => rejectAction(me(req), params(req).aid, String(body(req).reason ?? "")));
  app.post("/council/actions/:aid/rollback", async (req) => rollbackAction(me(req), params(req).aid));
  // officer-run probes (same constrained language)
  app.get("/probes/fields", async () => Object.fromEntries(Object.entries(PROBE_FIELDS).map(([k, v]) => [k, Object.keys(v)])));
  app.post("/cases/:id/probes", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseView(u, id);
    const r = runProbe(id, body(req).spec, { by: u.id, agent: "officer" });
    audit(u, "probe.run", { caseId: id, target: r.probe_id, detail: { ok: r.ok, rows: r.row_count } });
    return r;
  });
  app.post("/probes/:pid/watch", async (req) => {
    const u = me(req);
    const p = q.get<any>("SELECT * FROM probes WHERE id = ?", params(req).pid);
    if (!p) throw notFound();
    requireCaseEdit(u, p.case_id);
    saveWatch(p.id, String(body(req).name ?? "watch pattern"));
    return { ok: true };
  });
  app.get("/cases/:id/probes", async (req) => {
    const u = me(req);
    requireCaseView(u, params(req).id);
    return q.all<any>("SELECT id, debate_id, agent, spec, row_count, error, watch, watch_name, created_at FROM probes WHERE case_id = ? ORDER BY created_at DESC LIMIT 100", params(req).id).map((p) => ({ ...p, spec: J.p(p.spec, {}) }));
  });

  // ------------------------------------------------------------ runs & diffs
  app.get("/cases/:id/runs", async (req) => {
    const u = me(req);
    requireCaseView(u, params(req).id);
    return runsOf(params(req).id).map(runMeta);
  });
  app.post("/cases/:id/analyze", async (req) => {
    const u = me(req);
    requireCaseEdit(u, params(req).id);
    queueAnalyze(params(req).id, { trigger: "manual", actor: u });
    return { queued: true };
  });
  app.get("/runs/:rid/diff/:prev", async (req) => {
    const u = me(req);
    const { rid, prev } = params(req);
    const r = getRun(rid);
    if (!r) throw notFound();
    requireCaseView(u, r.case_id);
    return diffRuns(r.case_id, rid, prev === "prev" ? r.parent_run_id : prev);
  });

  // ------------------------------------------------------------ reports
  app.get("/cases/:id/hash-report", async (req) => {
    const u = me(req);
    requireCaseView(u, params(req).id);
    return { files: await hashReport(params(req).id), can_unmask: canUnmask(u, params(req).id), sections: SECTIONS };
  });
  app.post("/cases/:id/reports", async (req) => {
    const u = me(req);
    const { id } = params(req);
    requireCaseView(u, id);
    const b = body<{ formats?: Array<"pdf" | "xlsx">; sections?: Section[]; masked?: boolean }>(req);
    return buildEvidencePack(u, id, { formats: b.formats ?? ["pdf", "xlsx"], sections: (b.sections ?? ["summary", "trail", "risk", "infra", "intel", "transactions", "timeline", "requests", "fixes", "hash"]).filter((s) => (SECTIONS as readonly string[]).includes(s)) as Section[], masked: b.masked !== false });
  });
  app.get("/cases/:id/reports", async (req) => {
    const u = me(req);
    requireCaseView(u, params(req).id);
    return q.all<any>("SELECT seq, at, user_id, action, target, detail FROM audit_log WHERE case_id = ? AND action LIKE 'report.export%' ORDER BY seq DESC", params(req).id).map((r) => ({ ...r, detail: J.p(r.detail, {}) }));
  });
  app.get("/cases/:id/reports/:pack/:file", async (req, reply) => {
    const u = me(req);
    const { id, pack, file } = params(req);
    requireCaseView(u, id);
    const p = packFile(id, pack, file);
    if (!p) throw notFound();
    audit(u, "report.download", { caseId: id, target: `${pack}/${file}` });
    const ext = path.extname(p);
    reply.header("content-type", ext === ".pdf" ? "application/pdf" : ext === ".zip" ? "application/zip" : ext === ".xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "text/csv");
    reply.header("content-disposition", `${ext === ".pdf" ? "inline" : "attachment"}; filename="${path.basename(p)}"`);
    return reply.send(fs.createReadStream(p));
  });

  // ------------------------------------------------------------ audit
  app.get("/audit", async (req) => {
    const u = me(req);
    requireRole(u, "auditor", "supervisor", "administrator");
    const qs = query(req);
    const limit = Math.min(500, Number(qs.limit ?? 200));
    const rows = q.all<any>(`SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ${qs.case ? "WHERE a.case_id = ?" : ""} ORDER BY seq DESC LIMIT ${limit}`, ...(qs.case ? [qs.case] : []));
    return rows.map((r) => ({ ...r, detail: J.p(r.detail, {}) }));
  });
  app.get("/audit/verify", async (req) => {
    const u = me(req);
    requireRole(u, "auditor", "supervisor", "administrator");
    const r = verifyChain();
    audit(u, "audit.verify", { detail: { ok: r.ok, entries: r.entries } });
    return r;
  });

  // ------------------------------------------------------------ SSE
  app.get("/events", async (req, reply) => {
    const u = me(req);
    const caseFilter = query(req).case as string | undefined;
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    reply.raw.write(`retry: 3000\n\n`);
    const send = (e: AppEvent) => {
      if (e.case_id && !caseAccess(u, e.case_id)) return;
      if (caseFilter && e.case_id && e.case_id !== caseFilter) return;
      reply.raw.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    bus.on("event", send);
    const ping = setInterval(() => reply.raw.write(`: ping\n\n`), 20000);
    req.raw.on("close", () => { bus.off("event", send); clearInterval(ping); });
    return reply;
  });
}

function runMeta(r: any) {
  return { ...r, model_versions: J.p(r.model_versions, {}), overrides: J.p(r.overrides, {}), overrides_applied: J.p(r.overrides_applied, {}), ingest_run_ids: J.p(r.ingest_run_ids, []), warnings: J.p(r.warnings, []), progress: J.p(r.progress, null) };
}

function replyInbox(u: User) {
  return q.all<any>("SELECT r.id, r.case_id, r.org, r.about, c.case_no, f.label, f.rows FROM lawful_requests r JOIN cases c ON c.id = r.case_id LEFT JOIN evidence_files f ON f.id = r.reply_file_id WHERE r.status = 'reply_in'").filter((r) => caseAccess(u, r.case_id));
}

function recurrenceRegister(u: User) {
  const alerts = alertsFor(u);
  return alerts.map((a) => ({ entity_id: a.entity_id, type: a.entity_type, display: a.entity_display, cases: a.cases.length, excluded: false, score: a.recurrence, weights: a.cases.map((c) => c.role_weight) }));
}

function evalReport() {
  const p = path.join(config.engine.dir, "outputs", "eval_report.json");
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}
