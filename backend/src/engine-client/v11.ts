// Contract 1.1 adapter: the engine's wire format (backend/contracts/*.schema.json, written to match what
// backend/engine/src/server.py returns) → the app's internal types (types.ts).
//
// Every response is validated against the schema first; a response that fails is rejected with the schema errors.
// The mapping only renames and regroups fields; it never computes a score, band, link or trail (ground rule: the app
// never re-implements analysis).
import { validateRef } from "../services/contracts.ts";
import type {
  AccountRisk, AnalyzeRequest, AnalyzeResult, CaseReport, ComplaintIngestResult, CrossCaseAlert, EngineClient, Entity, Envelope, Health,
  InfraFinding, IngestRequest, IngestResult, NcrpReconciliation, OnStream, Relation, ReportRequest, ReplyIngestResult, Trail, TrailEdge,
} from "./types.ts";
import { EngineError } from "./types.ts";

/** What the HTTP layer returns: raw JSON per endpoint (only ingest and analyze are wrapped in an envelope). */
export interface RawEngine {
  readonly mode: string;
  health(): Promise<any>;
  ingest(req: IngestRequest, on?: OnStream): Promise<any>;
  analyze(caseId: string, req: AnalyzeRequest, on?: OnStream): Promise<any>;
  trail(utr: string, caseId: string, runId: string): Promise<any>;
  accountRisk(accountId: string, caseId: string, runId: string): Promise<any>;
  infra(indicator: string, caseId: string, runId: string): Promise<any>;
  report(caseId: string, req: ReportRequest): Promise<any>;
  crosscase(since?: string): Promise<any>;
  close?(): Promise<void>;
}

const MODELS = ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10"];

function check(op: string, ref: string, data: unknown) {
  const v = validateRef(ref, data);
  if (!v.ok) throw new EngineError(`Engine response for ${op} failed contract validation: ${v.errors.join("; ")}`, "invalid", v.errors);
}

/** Victim id as the engine derives it (trail/attribution.victim_id): V1 from "complaint_<ack>_V1.md", else V-<ack>. */
export function victimIdOf(file: string, ack: string | null | undefined) {
  const v = file.split("_").pop()!.replace(/\.md$/i, "");
  return /^V\d+$/.test(v) ? v : `V-${ack ?? v}`;
}

/** IST wall time "2026-09-18T14:05:00" → UTC ISO. */
function istToUtc(local: string | null | undefined) {
  if (!local) return "";
  const d = new Date(`${local.slice(0, 19)}+05:30`);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace(/\.000Z$/, "Z");
}

// ---------------------------------------------------------------- ingest
function normIngest(kind: string, r: any): IngestResult {
  if (kind === "statement") return { kind: "statement", ...r };
  if (kind === "complaint") {
    const victimTxns: any[] = r.victim_txns ?? [];
    const out: ComplaintIngestResult = {
      kind: "complaint", summary: r.category, fraud_type: r.category, ack_no: r.ack_no, file: r.file,
      victims: [{
        victim_id: victimIdOf(r.file, r.ack_no), name: r.complainant ?? "Complainant", account_id: r.victim_account ?? "", bank: r.victim_bank ?? null,
        loss_amount: r.total_loss ?? victimTxns.reduce((s, v) => s + (v.amount ?? 0), 0), ack_no: r.ack_no,
        utrs: victimTxns.map((v) => ({ utr: v.utr, amount: v.amount ?? 0, ts_utc: istToUtc(v.ts_local), beneficiary: v.beneficiary })),
      }],
      beneficiaries: [...new Set(victimTxns.map((v) => String(v.beneficiary ?? "")).filter(Boolean))],
      indicators: (r.indicators ?? []).map((i: any) => ({ type: i.type, value: i.value, context: i.raw })),
    };
    return out;
  }
  if (kind === "ncrp_workbook" || kind === "ncrp_records") {
    return { kind, file: r.file, victims: [], beneficiaries: [], indicators: [], rows: (r.rows ?? []).length, summary: r.skipped ? `skipped: ${r.skipped}` : undefined };
  }
  const kyc = Object.entries(r.kyc ?? {}).map(([account, v]) => ({ account, ...(v as object) }));
  const out: ReplyIngestResult = { kind: r.kind, label: r.label, records: [...(r.events ?? []), ...kyc], entities: [], relations: [] };
  return out;
}

const INGEST_REF: Record<string, string> = {
  statement: "ingest.schema.json#/$defs/StatementIngestResult",
  complaint: "ingest.schema.json#/$defs/Complaint",
  ncrp_workbook: "ingest.schema.json#/$defs/NcrpWorkbook",
  ncrp_records: "ingest.schema.json#/$defs/NcrpRecords",
};

// ---------------------------------------------------------------- analyze
function normAnalyze(r: any, overridesApplied: any): AnalyzeResult {
  const decisions = new Map<string, string>(((overridesApplied?.link_decisions ?? []) as any[]).map((d) => [d.edge_id, d.decision]));
  const links: any[] = r.trail_edges ?? [];
  const linkById = new Map(links.map((l) => [l.edge_id, l]));
  // the victim's own debit row, when the victim's statement is on file: a link edge with the root's UTR into the same account
  const linkByUtrTo = new Map(links.map((l) => [`${l.utr}|${l.to_account}`, l]));
  const consumed = new Set<string>();
  const hop = new Map<string, TrailEdge>();
  const ackOf = new Map<string, string | null>((r.complaints ?? []).map((c: any) => [victimIdOf(c.file, c.ack_no), c.ack_no]));

  for (const t of r.trails ?? []) {
    for (const e of t.edges ?? []) {
      let from = e.from;
      let debit = e.debit_txn_id ?? null;
      if (String(e.edge_id).startsWith("root_") && e.to?.account_id) {
        const l = linkByUtrTo.get(`${e.utr}|${e.to.account_id}`);
        if (l) { from = { account_id: l.from_account }; debit = l.debit_txn_id; consumed.add(l.edge_id); }
      }
      const prev = hop.get(e.edge_id);
      if (prev) {
        prev.hop_level = Math.min(prev.hop_level, e.hop_level);
        prev.victim_amount = (prev.victim_amount ?? 0) + (e.victim_amount ?? 0);
        prev.prorata_amount += e.prorata_amount ?? 0;
        prev.origin_breakdown.push(...(e.origin_breakdown ?? []));
        continue;
      }
      const link = linkById.get(e.edge_id);
      hop.set(e.edge_id, {
        edge_id: e.edge_id, hop_level: e.hop_level, from, to: e.to, debit_txn_id: debit, credit_txn_id: e.credit_txn_id ?? null,
        utr: e.utr ?? null, amount: e.amount, ts_utc: e.ts_utc ?? "", channel: e.channel ?? "",
        match_type: e.match_type, p_link: link?.p_link ?? e.match_score ?? 1, status: e.status,
        officer_decision: decisionOf(decisions.get(e.edge_id)), origin_breakdown: [...(e.origin_breakdown ?? [])],
        prorata_amount: e.prorata_amount ?? 0, victim_amount: e.victim_amount, provenance: e.provenance,
        credit_provenance: e.credit_provenance ?? link?.credit_provenance, debit_provenance: link?.debit_provenance,
      });
    }
  }
  // links that carry no victim money (or are candidates waiting for the officer) still belong on the map
  const hopOfAcct = new Map<string, number>();
  for (const e of hop.values()) if (e.to.account_id) hopOfAcct.set(e.to.account_id, Math.min(hopOfAcct.get(e.to.account_id) ?? 99, e.hop_level));
  for (const l of links) {
    if (hop.has(l.edge_id) || consumed.has(l.edge_id)) continue;
    const h = hopOfAcct.get(l.from_account);
    hop.set(l.edge_id, {
      edge_id: l.edge_id, hop_level: h !== undefined && h < 99 ? h + 1 : 1, from: { account_id: l.from_account }, to: { account_id: l.to_account },
      debit_txn_id: l.debit_txn_id, credit_txn_id: l.credit_txn_id, utr: l.utr ?? null, amount: l.amount, ts_utc: l.ts_utc ?? "", channel: l.channel ?? "",
      match_type: l.match_type, p_link: l.p_link, status: l.status, officer_decision: decisionOf(decisions.get(l.edge_id)),
      origin_breakdown: [], prorata_amount: 0, debit_provenance: l.debit_provenance, credit_provenance: l.credit_provenance,
    });
  }

  const recon = new Map<string, NcrpReconciliation>((r.ncrp_reconciliation ?? []).map((x: any) => [x.victim_id, x]));
  const trails: Trail[] = (r.trails ?? []).map((t: any) => {
    const roots = (t.edges ?? []).filter((e: any) => String(e.edge_id).startsWith("root_"));
    const rc = recon.get(t.victim_id);
    return {
      case: t.case, victim_id: t.victim_id, victim_utr: t.victim_utrs?.[0] ?? t.victim_id, victim_utrs: t.victim_utrs ?? [],
      ack_no: ackOf.get(t.victim_id) ?? rc?.ack_no ?? null,
      ts_utc: roots.map((e: any) => e.ts_utc).filter(Boolean).sort()[0] ?? "", amount: t.amount,
      first_beneficiary: t.first_beneficiaries?.[0] ?? "", first_beneficiaries: t.first_beneficiaries ?? [],
      edge_ids: t.edge_ids ?? (t.edges ?? []).map((e: any) => e.edge_id), exits: t.exits ?? [], still_in_accounts: t.still_in_accounts ?? [],
      traced_pct: t.traced_pct ?? 0,
      conservation_error_pct: t.conservation_error_pct ?? null, accounts_reached: t.accounts_reached ?? [], max_hop: t.max_hop ?? null,
      ncrp_reconciliation: rc ? { disputed_amount: rc.sum_ncrp_on_matched, traced_amount: rc.sum_ours_on_matched, diff: rc.mean_abs_diff ?? 0, ncrp_rows: rc.ncrp_rows, matched_hops: rc.matched_hops } : undefined,
    };
  });

  const alerts: CrossCaseAlert[] = (r.crosscase_alerts ?? []).map((a: any) => normAlert(a, r.generated_utc));
  const risk: AccountRisk[] = (r.account_risks ?? []).map((a: any) => ({ legitimacy: { L: 0, components: {} }, ml: null, anomaly: null, graph: null, taint_share: null, recurrence: null, fused: null, ...a }));
  return {
    trail_edges: [...hop.values()], trails, account_risk: risk, sleeper_clusters: r.sleeper_clusters ?? [],
    entities: (r.entities ?? []).map(normEntity), relations: (r.relations ?? []).map(normRelation), infra_findings: (r.infra_findings ?? []).map(normFinding),
    correlations: r.correlations ?? [], request_suggestions: r.request_suggestions ?? [], crosscase_alerts: alerts,
    ncrp_reconciliation: r.ncrp_reconciliation ?? [], operator_subscribers: r.operator_subscribers ?? [],
  };
}

const decisionOf = (d?: string) => (d === "confirm" ? "confirmed" : d === "reject" ? "rejected" : undefined) as TrailEdge["officer_decision"];
const normEntity = (e: any): Entity => ({ attributes: {}, is_intermediary: false, indicative: false, sources: [], ...e, display: e.display ?? e.value });
const normRelation = (x: any): Relation => ({ confidence: null, evidence: [], ...x });
const normFinding = (f: any): InfraFinding => ({ relation_ids: [], confidence: null, ...f });
const normAlert = (a: any, fallbackTime?: string): CrossCaseAlert => ({
  ...a, entity_display: a.entity_display ?? undefined, created_utc: a.created_utc ?? fallbackTime ?? new Date().toISOString(),
});

// ---------------------------------------------------------------- envelopes for unwrapped endpoints
function envelopeOf<T>(result: T, ctx: { runId?: string; versions?: Record<string, string>; contract?: string; engine?: string; memory?: string }): Envelope<T> {
  return {
    contract_version: ctx.contract ?? "1.1", engine_version: ctx.engine ?? "unknown", model_versions: ctx.versions ?? {},
    case_memory_version: ctx.memory ?? "unknown", run_id: ctx.runId ?? "", overrides_applied: {}, warnings: [], result,
  };
}

export function v11Client(raw: RawEngine): EngineClient {
  let last: { versions?: Record<string, string>; engine?: string; contract?: string; memory?: string } = {};
  const remember = (env: any) => { last = { versions: env.model_versions, engine: env.engine_version, contract: env.contract_version, memory: env.case_memory_version }; };
  const envCheck = (op: string, env: any) => { check(op, "common.schema.json#/$defs/Envelope", env); remember(env); };
  return {
    mode: raw.mode,
    async health() {
      const h = await raw.health();
      check("health", "common.schema.json#/$defs/Health", h);
      remember(h);
      const loaded = Object.fromEntries(MODELS.map((m) => [m, !!h.model_versions?.[m] && h.model_versions[m] !== "missing"]));
      const missing = MODELS.filter((m) => !loaded[m]);
      const health: Health = {
        status: missing.length ? "degraded" : "ok", models_loaded: loaded, ocr_available: !!(h.ocr?.paddleocr || h.ocr?.tesseract), case_memory_ok: true,
        ocr: h.ocr, model_files: h.models_loaded,
        notes: [
          ...(missing.length ? [`Model files missing for ${missing.join(", ")}: bands fall back to rules only`] : []),
          ...(!h.ocr?.paddleocr && !h.ocr?.tesseract ? ["No OCR engine: scanned statements cannot be read"] : []),
        ],
      };
      return envelopeOf(health, last);
    },
    async ingest(req, on) {
      const env = await raw.ingest(req, on);
      envCheck("ingest", env);
      const ref = INGEST_REF[req.kind] ?? "ingest.schema.json#/$defs/ReplyIngestResult";
      check(`ingest (${req.kind})`, ref, env.result);
      return { ...env, result: normIngest(req.kind, env.result) };
    },
    async analyze(caseId, req, on) {
      const env = await raw.analyze(caseId, req, on);
      envCheck("analyze", env);
      check("analyze", "case.schema.json#/$defs/AnalyzeResult", env.result);
      return { ...env, result: normAnalyze(env.result, env.overrides_applied) };
    },
    async trail(utr, caseId, runId) {
      const r = await raw.trail(utr, caseId, runId);
      check("trail", "trail.schema.json#/$defs/TrailResult", r);
      const a = normAnalyze({ trails: [r.trail], trail_edges: [], complaints: [] }, {});
      return envelopeOf({ trail: a.trails[0], edges: a.trail_edges }, { ...last, runId });
    },
    async accountRisk(id, caseId, runId) {
      const r = await raw.accountRisk(id, caseId, runId);
      check("account_risk", "risk.schema.json#/$defs/AccountRisk", r);
      return envelopeOf(r as AccountRisk, { ...last, runId });
    },
    async infra(ind, caseId, runId) {
      const r = await raw.infra(ind, caseId, runId);
      check("infra", "infra.schema.json#/$defs/InfraResult", r);
      return envelopeOf({ entities: r.entities.map(normEntity), relations: r.relations.map(normRelation), findings: r.infra_findings.map(normFinding) }, { ...last, runId });
    },
    async report(caseId, req) {
      const r = await raw.report(caseId, req);
      check("report", "case.schema.json#/$defs/CaseReport", r);
      return envelopeOf<CaseReport>({ case: r.case, run_id: req.run_id, masked: r.masked, files: r.files }, { ...last, runId: req.run_id });
    },
    async crosscase(since) {
      const r = await raw.crosscase(since);
      check("crosscase", "case.schema.json#/$defs/CrossCaseList", r);
      return envelopeOf(r.alerts.map((a: any) => normAlert(a)), { ...last, memory: r.case_memory_version });
    },
    close: () => raw.close?.() ?? Promise.resolve(),
  };
}
