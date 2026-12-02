// Read helpers over stored engine output (copies of engine results; the app never recomputes them).
import { q, J } from "../db/index.ts";
import type {
  AccountRisk, BalanceCheck, CaseFile, ColumnMapping, ComplaintIngestResult, Correlation, CrossCaseAlert, Entity, InfraFinding, Relation,
  RequestSuggestion, SleeperCluster, Statement, Trail, TrailEdge, Transaction,
} from "../engine-client/types.ts";

export interface RunRow {
  id: string; case_id: string; kind: string; file_id: string | null; status: string; trigger: string; parent_run_id: string | null;
  engine_mode: string; contract_version: string | null; engine_version: string | null; model_versions: string | null;
  case_memory_version: string | null; overrides: string; overrides_applied: string | null; ingest_run_ids: string | null;
  warnings: string | null; error: string | null; progress: string | null; started_at: string; finished_at: string | null; created_by: string | null;
}

export const ANALYZE_KINDS = {
  trail_edge: "edge_id", trail: "victim_utr", account_risk: "account_id", sleeper_cluster: "cluster_id", entity: "entity_id",
  relation: "relation_id", infra_finding: "finding_id", correlation: "correlation_id", request_suggestion: "_idx", crosscase_alert: "alert_id",
} as const;
export const RESULT_KEY_TO_KIND: Record<string, keyof typeof ANALYZE_KINDS> = {
  trail_edges: "trail_edge", trails: "trail", account_risk: "account_risk", sleeper_clusters: "sleeper_cluster", entities: "entity",
  relations: "relation", infra_findings: "infra_finding", correlations: "correlation", request_suggestions: "request_suggestion", crosscase_alerts: "crosscase_alert",
};

export function currentAnalyzeRun(caseId: string): RunRow | undefined {
  return q.get<RunRow>("SELECT * FROM pipeline_runs WHERE case_id = ? AND kind = 'analyze' AND status = 'done' ORDER BY started_at DESC, rowid DESC LIMIT 1", caseId);
}
export function previousAnalyzeRun(caseId: string, beforeRunId: string): RunRow | undefined {
  const r = q.get<RunRow>("SELECT * FROM pipeline_runs WHERE id = ?", beforeRunId);
  if (!r) return undefined;
  return q.get<RunRow>("SELECT * FROM pipeline_runs WHERE case_id = ? AND kind = 'analyze' AND status = 'done' AND (started_at < ? OR (started_at = ? AND rowid < (SELECT rowid FROM pipeline_runs WHERE id = ?))) ORDER BY started_at DESC, rowid DESC LIMIT 1", caseId, r.started_at, r.started_at, beforeRunId);
}
export const getRun = (id: string) => q.get<RunRow>("SELECT * FROM pipeline_runs WHERE id = ?", id);

export function items<T>(runId: string | undefined, kind: string): T[] {
  if (!runId) return [];
  return q.all<{ json: string }>("SELECT json FROM run_items WHERE run_id = ? AND kind = ? ORDER BY rowid", runId, kind).map((r) => J.p<T>(r.json));
}
export function item<T>(runId: string | undefined, kind: string, id: string): T | undefined {
  if (!runId) return undefined;
  const r = q.get<{ json: string }>("SELECT json FROM run_items WHERE run_id = ? AND kind = ? AND item_id = ?", runId, kind, id);
  return r ? J.p<T>(r.json) : undefined;
}

export interface Analysis {
  run: RunRow | undefined;
  edges: TrailEdge[]; trails: Trail[]; risk: AccountRisk[]; clusters: SleeperCluster[]; entities: Entity[]; relations: Relation[];
  findings: InfraFinding[]; correlations: Correlation[]; requests: RequestSuggestion[]; alerts: CrossCaseAlert[];
}
export function analysisOf(runId: string | undefined): Analysis {
  return {
    run: runId ? getRun(runId) : undefined,
    edges: items(runId, "trail_edge"), trails: items(runId, "trail"), risk: items(runId, "account_risk"), clusters: items(runId, "sleeper_cluster"),
    entities: items(runId, "entity"), relations: items(runId, "relation"), findings: items(runId, "infra_finding"), correlations: items(runId, "correlation"),
    requests: items(runId, "request_suggestion"), alerts: items(runId, "crosscase_alert"),
  };
}
export const currentAnalysis = (caseId: string) => analysisOf(currentAnalyzeRun(caseId)?.id);

/** Ingest run ids an analyze run used (or the case's current ones). */
export function ingestRunIdsOf(caseId: string, analyzeRun?: RunRow): string[] {
  if (analyzeRun?.ingest_run_ids) return J.p<string[]>(analyzeRun.ingest_run_ids, []);
  return analysisIngestRunIds(caseId);
}

/** Ingest runs that feed the next analysis: every processed file, except lawful replies not yet attached. */
export function analysisIngestRunIds(caseId: string, includeFileIds: string[] = []): string[] {
  return q.all<{ ingest_run_id: string; id: string; reply_to_request: string | null; rstatus: string | null }>(
    `SELECT f.ingest_run_id, f.id, f.reply_to_request, r.status AS rstatus FROM evidence_files f
     LEFT JOIN lawful_requests r ON r.id = f.reply_to_request
     WHERE f.case_id = ? AND f.ingest_run_id IS NOT NULL ORDER BY f.label`, caseId,
  ).filter((f) => !f.reply_to_request || f.rstatus === "attached" || includeFileIds.includes(f.id)).map((f) => f.ingest_run_id);
}

/** The files behind a set of ingest runs, as the engine reads them (absolute path, hash, kind, original name). */
export function caseFilesFor(ingestRunIds: string[]): CaseFile[] {
  if (!ingestRunIds.length) return [];
  const rows = q.all<{ stored_path: string; sha256: string; kind: CaseFile["kind"]; original_name: string; id: string }>(
    `SELECT DISTINCT f.id, f.stored_path, f.sha256, f.kind, f.original_name FROM pipeline_runs r JOIN evidence_files f ON f.id = r.file_id
     WHERE r.id IN (${ingestRunIds.map(() => "?").join(",")}) ORDER BY f.label`, ...ingestRunIds);
  return rows.map((f) => ({ path: f.stored_path, sha256: f.sha256, kind: f.kind, name: f.original_name }));
}

export function transactionsOf(runIds: string[]): Transaction[] {
  if (!runIds.length) return [];
  return q.all<{ json: string }>(`SELECT json FROM transactions WHERE run_id IN (${runIds.map(() => "?").join(",")}) ORDER BY statement_id, rowid`, ...runIds).map((r) => J.p<Transaction>(r.json));
}
export function txnById(caseId: string, txnId: string, runIds?: string[]): Transaction | undefined {
  const ids = runIds ?? ingestRunIdsOf(caseId);
  if (!ids.length) return undefined;
  const r = q.get<{ json: string }>(`SELECT json FROM transactions WHERE txn_id = ? AND run_id IN (${ids.map(() => "?").join(",")})`, txnId, ...ids);
  return r ? J.p<Transaction>(r.json) : undefined;
}

export interface StatementView { file_id: string; label: string; run_id: string; statement: Statement; mapping: ColumnMapping; balance: BalanceCheck }
export function statementsOf(caseId: string, runIds?: string[]): StatementView[] {
  const ids = runIds ?? ingestRunIdsOf(caseId);
  const out: StatementView[] = [];
  for (const rid of ids) {
    const st = items<Statement>(rid, "statement")[0];
    if (!st) continue;
    const f = q.get<{ id: string; label: string }>("SELECT id, label FROM evidence_files WHERE ingest_run_id = ? OR (case_id = ? AND statement_id = ?) LIMIT 1", rid, caseId, st.statement_id);
    out.push({ file_id: f?.id ?? "", label: f?.label ?? "", run_id: rid, statement: st, mapping: items<ColumnMapping>(rid, "column_mapping")[0], balance: items<BalanceCheck>(rid, "balance_check")[0] });
  }
  return out;
}

export function complaintsOf(caseId: string, runIds?: string[]): ComplaintIngestResult[] {
  return (runIds ?? ingestRunIdsOf(caseId)).flatMap((rid) => items<ComplaintIngestResult>(rid, "complaint"));
}

/** account_id -> {number, bank, holder} from statements, plus complaint victims. */
export function accountDirectory(caseId: string, runIds?: string[]) {
  const m = new Map<string, { account_id: string; number: string; bank: string; holder: string; has_statement: boolean; file_label?: string }>();
  for (const s of statementsOf(caseId, runIds)) {
    m.set(s.statement.account.account_id, { account_id: s.statement.account.account_id, number: s.statement.account.number, bank: s.statement.bank, holder: s.statement.account.holder, has_statement: true, file_label: s.label });
  }
  // complaints give the victim's account number only; join it to the statement's engine id when one is on file
  const digits = (s: string) => s.replace(/\D/g, "").replace(/^0+/, "");
  for (const c of complaintsOf(caseId, runIds)) for (const v of c.victims) {
    if (!v.account_id) continue;
    const known = [...m.values()].find((x) => digits(x.number) === digits(v.account_id));
    if (known) continue;
    const id = `VICTIM:${digits(v.account_id)}`;
    m.set(id, { account_id: id, number: v.account_id, bank: v.bank ?? "", holder: v.name, has_statement: false });
  }
  return m;
}

/** Engine account ids look like "HDFC:50200087431926" (bank code : account number). */
export function accountNumberOf(id: string) {
  const i = id.lastIndexOf(":");
  return i >= 0 ? id.slice(i + 1) : id;
}

/** Fallback display for an account id the app knows nothing about. */
export function accountLabel(id: string, dir?: ReturnType<typeof accountDirectory>) {
  const d = dir?.get(id);
  const num = d?.number ?? accountNumberOf(id);
  const bank = d?.bank ?? (id.includes(":") ? id.slice(0, id.indexOf(":")) : "");
  return { short: "…" + num.slice(-4), masked: num.length > 4 ? "X".repeat(Math.max(0, num.length - 4)).slice(0, 6) + num.slice(-4) : num, bank, number: num };
}
