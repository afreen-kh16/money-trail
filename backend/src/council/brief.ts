// Case brief (A2.2): a compact, token-budgeted digest of engine findings and data-quality issues.
// Every item carries its ID so agents can cite it. Attacker-controllable text (narrations, complaint text,
// provider replies) is passed only inside the DATA block and is truncated.
import { config } from "../config.ts";
import { q } from "../db/index.ts";
import type { AccountRisk, Transaction } from "../engine-client/types.ts";
import { PROBE_FIELDS } from "../services/probes.ts";
import { accountDirectory, accountLabel, currentAnalyzeRun, analysisOf, complaintsOf, ingestRunIdsOf, statementsOf, transactionsOf } from "../services/state.ts";
import { canonical, sha256Hex } from "../services/util.ts";
import { ACTION_CATALOGUE } from "./actions.ts";

export type Scope = { kind: "case" } | { kind: "stage"; stage: "mapping" | "risk" | "trail" | "infra" } | { kind: "account"; account_id: string };

const cut = (s: string | null | undefined, n = 80) => (s ? (s.length > n ? s.slice(0, n) + "…" : s) : null);

export function buildBrief(caseId: string, scope: Scope) {
  const run = currentAnalyzeRun(caseId);
  const a = analysisOf(run?.id);
  const runIds = ingestRunIdsOf(caseId, run);
  const dir = accountDirectory(caseId, runIds);
  const txns = new Map(transactionsOf(runIds).map((t) => [t.txn_id, t]));
  const c = q.get<{ case_no: string; title: string; fraud_type: string }>("SELECT case_no, title, fraud_type FROM cases WHERE id = ?", caseId)!;
  const want = (k: "mapping" | "risk" | "trail" | "infra") => scope.kind === "case" || (scope.kind === "stage" && scope.stage === k) || (scope.kind === "account" && (k === "risk" || k === "trail"));
  const acctName = (id?: string) => (id ? `${accountLabel(id, dir).short} ${accountLabel(id, dir).bank}`.trim() : null);
  const txnBrief = (id: string | null | undefined) => {
    if (!id) return null;
    const t: Transaction | undefined = txns.get(id);
    if (!t) return { txn_id: id };
    return { txn_id: t.txn_id, account_id: t.account_id, ts_utc: t.ts_utc, dir: t.direction, amount: t.amount, balance: t.balance, channel: t.channel, utr: t.utr_canonical, cp: cut(t.cp_name, 30), balance_ok: t.balance_ok, src: `${t.source_file}${t.page ? " p" + t.page : ""} L${t.line}` };
  };
  const dataBlock: Record<string, string> = {}; // untrusted text keyed by txn_id
  const remember = (id: string | null | undefined) => {
    const t = id ? txns.get(id) : undefined;
    if (t && Object.keys(dataBlock).length < 40) dataBlock[t.txn_id] = cut(t.narration_raw, 90) ?? "";
  };

  const brief: any = {
    case: { case_no: c.case_no, fraud_type: c.fraud_type, run_id: run?.id ?? null, engine_version: run?.engine_version ?? null, model_versions: run?.model_versions ? JSON.parse(run.model_versions) : null },
    scope,
    counts: { statements: 0, transactions: txns.size, edges_fact: a.edges.filter((e) => e.status === "fact").length, edges_candidate: a.edges.filter((e) => e.status === "candidate").length, accounts_scored: a.risk.length, findings: a.findings.length, correlations: a.correlations.length },
  };
  const complaints = complaintsOf(caseId, runIds);
  brief.victims = complaints.flatMap((x) => x.victims).map((v) => ({ victim_id: v.victim_id, account_id: v.account_id, loss: v.loss_amount, utrs: v.utrs.map((u) => u.utr) }));

  if (want("mapping")) {
    const sts = statementsOf(caseId, runIds);
    brief.counts.statements = sts.length;
    brief.data_quality = sts.map((s) => ({
      statement_id: s.statement.statement_id, file: s.label, bank: s.statement.bank, method: s.statement.method, rows: s.statement.rows,
      pass_rate: s.balance.pass_rate, needs_review: s.mapping.needs_review,
      low_confidence_columns: s.mapping.columns.filter((col) => col.confidence < 0.8).map((col) => ({ index: col.index, header: col.header, role: col.role, confidence: col.confidence, alternatives: col.alternatives, sample_values: col.sample_values.slice(0, 3) })),
      balance_failures: s.balance.failures.slice(0, 12).map((f) => { remember(f.txn_id); return { txn_id: f.txn_id, expected: f.expected_balance, read: f.read_balance, delta: f.delta, likely_cause: f.likely_cause, suggested_fix: f.suggested_fix ?? null, row: txnBrief(f.txn_id) }; }),
    })).filter((s) => scope.kind !== "stage" || s.needs_review || s.low_confidence_columns.length || s.balance_failures.length || true);
  }
  if (want("risk")) {
    const pick = (r: AccountRisk) => scope.kind === "account" ? r.account_id === scope.account_id : true;
    brief.accounts = a.risk.filter((r) => !r.is_victim).filter(pick).map((r) => ({
      account_id: r.account_id, name: acctName(r.account_id), band: r.final_band, band_source: r.band_source, rule_score: r.rule_score, fused_p: r.fused?.p ?? null,
      legitimacy: r.legitimacy, taint_share: r.taint_share, recurrence: r.recurrence,
      indicators: r.indicators.filter((i) => i.score > 0 || scope.kind === "account").map((i) => { i.evidence_txn_ids.slice(0, 2).forEach(remember); return { id: i.id, raw: i.raw, unit: i.unit, lo: i.lo, hi: i.hi, weight: i.weight, score: i.score, evidence: i.evidence_txn_ids.slice(0, 3) }; }),
      ml: r.ml ? { p_mule: r.ml.p_mule, reasons: r.ml.reasons.map((x) => ({ text: x.text, shap: x.shap, evidence: x.evidence_txn_ids.slice(0, 3) })) } : null,
      anomaly: r.anomaly, graph: r.graph ? { ppr_z: r.graph.ppr_z, roles: r.graph.roles } : null,
    }));
    brief.sleeper_clusters = a.clusters;
    brief.review_flags = q.all<any>("SELECT target, reason, source FROM review_flags WHERE case_id = ? AND cleared_at IS NULL", caseId);
  }
  if (want("trail")) {
    const rel = (e: (typeof a.edges)[number]) => scope.kind !== "account" || e.from.account_id === scope.account_id || e.to.account_id === scope.account_id;
    brief.trails = a.trails.map((t) => ({ victim_id: t.victim_id, victim_utr: t.victim_utr, amount: t.amount, located_pct: t.traced_pct, exits: t.exits, still_in: t.still_in_accounts }));
    brief.edges = a.edges.filter(rel).map((e) => {
      if (e.status === "candidate") { remember(e.debit_txn_id); remember(e.credit_txn_id); }
      return {
        edge_id: e.edge_id, hop: e.hop_level, from: e.from.account_id ?? e.from.external, to: e.to.account_id ?? e.to.external, amount: e.amount, ts_utc: e.ts_utc,
        channel: e.channel, utr: e.utr, match_type: e.match_type, p_link: e.p_link, status: e.status,
        ...(e.status === "candidate" ? { debit_row: txnBrief(e.debit_txn_id), credit_row: txnBrief(e.credit_txn_id) } : {}),
      };
    });
  }
  if (want("infra")) {
    brief.infra_findings = a.findings.map((f) => ({ finding_id: f.finding_id, kind: f.kind, summary: cut(f.summary, 300), confidence: f.confidence, entity_ids: f.entity_ids }));
    brief.correlations = a.correlations.map((x) => ({ correlation_id: x.correlation_id, strength: x.strength, confidence: x.confidence, summary: x.summary, reason: cut(x.reason, 260), needs: x.needs ?? [] }));
    brief.entities = a.entities.filter((e) => e.type !== "account").slice(0, 40).map((e) => ({ entity_id: e.entity_id, type: e.type, display: e.display, intermediary: e.is_intermediary ? e.intermediary_kind ?? true : false, indicative: e.indicative }));
  }
  brief.allowed_actions = ACTION_CATALOGUE;
  brief.probe_fields = Object.fromEntries(Object.entries(PROBE_FIELDS).map(([k, v]) => [k, Object.keys(v)]));

  // token budget (≈ 4 characters per token): trim the longest lists until it fits
  const budget = config.ollama.briefTokenBudget * 4;
  const lists: Array<[any, string]> = [[brief, "entities"], [brief, "edges"], [brief, "accounts"], [brief, "data_quality"]];
  let guard = 0;
  while (JSON.stringify(brief).length + JSON.stringify(dataBlock).length > budget && guard++ < 60) {
    const [obj, key] = lists.sort((x, y) => JSON.stringify(y[0][y[1]] ?? []).length - JSON.stringify(x[0][x[1]] ?? []).length)[0];
    const arr = obj[key];
    if (Array.isArray(arr) && arr.length > 1) arr.pop();
    else if (Object.keys(dataBlock).length) delete dataBlock[Object.keys(dataBlock).at(-1)!];
    else break;
  }
  brief.truncated = guard > 0;

  // every ID an agent may cite
  const ids = new Set<string>();
  for (const t of txns.keys()) ids.add(t);
  for (const id of dir.keys()) ids.add(id);
  a.risk.forEach((r) => ids.add(r.account_id));
  a.edges.forEach((e) => { ids.add(e.edge_id); if (e.to.account_id) ids.add(e.to.account_id); if (e.from.account_id) ids.add(e.from.account_id); });
  a.findings.forEach((f) => ids.add(f.finding_id));
  a.correlations.forEach((x) => ids.add(x.correlation_id));
  a.entities.forEach((e) => ids.add(e.entity_id));
  a.relations.forEach((r) => ids.add(r.relation_id));
  a.clusters.forEach((x) => ids.add(x.cluster_id));
  a.trails.forEach((t) => ids.add(t.victim_utr));
  statementsOf(caseId, runIds).forEach((s) => ids.add(s.statement.statement_id));
  brief.victims.forEach((v: any) => ids.add(v.victim_id));

  const hash = sha256Hex(canonical({ brief, dataBlock }));
  return { brief, data: dataBlock, ids, hash, run_id: run?.id ?? null };
}
