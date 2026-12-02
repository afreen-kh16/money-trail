// The app's internal view of engine output. backend/contracts/*.schema.json describe the engine's wire format
// (contract 1.1); engine-client/v11.ts validates each response against them and maps it to these types.

export type IndicatorId =
  | "rapid_in_out" | "many_small_credits" | "round_figure_layering" | "dormant_active" | "repeated_counterparties"
  | "out_of_pattern_flow" | "victim_proximity" | "cash_crypto_exit" | "atm_spread" | "night_activity" | "new_account";

export interface Provenance { file_sha256: string | null; file_name: string | null; page: number | null; line: number | null; cell?: string; label?: string; txn_id?: string }

export interface Overrides {
  column_map?: Record<string, Record<string, string>>;
  row_exclusions?: Array<{ txn_id: string; reason: string; source: "officer" | "ai_action"; action_id?: string }>;
  cell_corrections?: Array<{ txn_id: string; field: string; value: unknown; reason: string; source: string; action_id?: string }>;
  indicator_params?: Partial<Record<IndicatorId, { lo?: number; hi?: number; weight?: number }>>;
  matching?: { block_window_hours?: number; link_threshold?: number };
  entity_merges?: Array<{ entity_ids: string[]; reason: string; source: "officer" | "ai_action"; action_id?: string }>;
  link_decisions?: Array<{ edge_id: string; decision: "confirm" | "reject"; officer_id: string }>;
}

export interface Envelope<T> {
  contract_version: string;
  engine_version: string;
  model_versions: Record<string, string>;
  case_memory_version: string;
  run_id: string;
  overrides_applied: Overrides;
  warnings: string[];
  result: T;
}

export interface ColumnMapping {
  statement_id: string;
  amount_mode: "debit_credit" | "amount_drcr" | "signed" | "suffix";
  date_format: string;
  needs_review: boolean;
  columns: Array<{
    index: number; header: string; sample_values: string[]; role: string; confidence: number;
    alternatives: Array<{ role: string; confidence: number }>; overridden: boolean;
  }>;
}

export interface Statement {
  statement_id: string; file_sha256: string; bank: string; layout_family: string;
  account: { account_id: string; number: string; holder: string; ifsc?: string };
  period: { from: string; to: string }; opening_balance: number | null; closing_balance: number | null;
  method: string; rows: number; ocr_engine?: string | null;
}

export interface Transaction {
  txn_id: string; statement_id: string; account_id: string; posting_order: number; display_row: number;
  source_file: string; sha256: string; page: number | null; line: number | null; cell?: string;
  account_no: string; bank: string; ifsc: string | null; holder: string;
  ts_local: string; ts_utc: string | null; ts_precision: "second" | "minute" | "date" | "decoded_hour";
  value_date: string | null; direction: "DR" | "CR"; amount: number; balance: number | null;
  channel: string; utr_raw: string | null; utr_canonical: string | null; utr_decoded_date: string | null;
  cp_name: string | null; cp_account_masked: string | null; cp_ifsc: string | null; cp_vpa: string | null; cp_bank: string | null;
  atm_id?: string; cp_internal_account_id?: string; narration_raw: string; parse_confidence: number;
  balance_ok: boolean | null; excluded: boolean;
  corrections: Array<{ field: string; from: unknown; to: unknown; source: "officer" | "ai_action"; action_id?: string }>;
}

export interface BalanceFailure {
  txn_id: string; expected_balance: number; read_balance: number; delta: number;
  likely_cause: "ocr_digit" | "column_shift" | "wrapped_narration" | "missing_row" | "unknown";
  suggested_fix?: { field: string; from: unknown; to: unknown; explanation: string };
}
export interface BalanceCheck {
  statement_id: string; rows_total: number; rows_pass: number; pass_rate: number; failures: BalanceFailure[];
  pass_rate_before_ocr_repair?: number; ocr_repairs?: number; closing_balance_matches?: boolean;
}

export interface Victim {
  /** account_id: the complaint gives only the account number (digits); state.accountDirectory joins it to the engine id. */
  victim_id: string; name: string; account_id: string; bank?: string | null; loss_amount: number; ack_no?: string | null;
  utrs: Array<{ utr: string; amount: number; ts_utc: string; beneficiary?: string }>;
}

export type IngestKind = "statement" | "complaint" | "ncrp_workbook" | "ncrp_records" | "bank_kyc" | "bank_login" | "isp_cgnat" | "hosting" | "registrar";

export interface StatementIngestResult { kind: "statement"; statement: Statement; column_mapping: ColumnMapping; transactions: Transaction[]; balance_check: BalanceCheck; mapping_review?: unknown }
export interface ComplaintIngestResult {
  kind: "complaint" | "ncrp_workbook" | "ncrp_records"; summary?: string; fraud_type?: string; ack_no?: string | null; file?: string;
  victims: Victim[]; beneficiaries: string[]; indicators: Array<{ type: string; value: string; context?: string }>;
  /** NCRP exports and records: number of rows read. */
  rows?: number;
}
export interface ReplyIngestResult { kind: "bank_kyc" | "bank_login" | "isp_cgnat" | "hosting" | "registrar"; label?: string; records: Record<string, unknown>[]; entities: Entity[]; relations: Relation[] }
export type IngestResult = StatementIngestResult | ComplaintIngestResult | ReplyIngestResult;

export type Band = "high" | "medium" | "watch" | "low";
export interface Indicator {
  id: IndicatorId; group: "behavioural" | "evidence"; label: string; raw: number; unit?: string;
  lo: number; hi: number; weight: number; score: number; explanation: string; evidence_txn_ids: string[];
}
export interface AccountRisk {
  account_id: string; holder?: string | null; is_victim: boolean; indicators: Indicator[];
  legitimacy: { L: number; components: Record<string, number> }; rule_score: number; rule_band?: Band | null;
  ml: { p_mule: number; model: string; reasons: Array<{ feature: string; text: string; shap: number; value?: number; evidence_txn_ids: string[] }> } | null;
  anomaly: { score: number; z: number } | null;
  graph: { ppr: number; ppr_z: number | null; roles: Record<string, number> | null } | null;
  taint_share: number | null; recurrence: number | null;
  fused: { p: number | null; terms: Record<string, number> } | null;
  final_band: Band | null; band_source: "fusion" | "rules_only" | "victim"; band_reason: string;
  victim_hop?: number | null; lawful_fact?: boolean; kyc?: Record<string, unknown> | null;
}
export interface SleeperCluster {
  cluster_id: string; account_ids: string[]; wake_windows: Array<{ from_utc: string; to_utc: string }>;
  shared_counterparties: string[]; shared_features: string[]; confidence: number;
}

export interface Endpoint { account_id?: string; external?: string; exit_type?: string }
export interface TrailEdge {
  edge_id: string; hop_level: number; from: Endpoint; to: Endpoint;
  debit_txn_id: string | null; credit_txn_id: string | null; utr: string | null; amount: number; ts_utc: string; channel: string;
  /** exit / external: the money left the case accounts (exit_type set, or a counterparty with no statement). */
  match_type: "utr_exact" | "matched_amount_time" | "suggested" | "exit" | "external"; p_link: number; status: "fact" | "candidate";
  victim_amount?: number; provenance?: Provenance; credit_provenance?: Provenance; debit_provenance?: Provenance;
  officer_decision?: "confirmed" | "rejected";
  origin_breakdown: Array<{ case: string; victim_utr: string; amount: number }>; prorata_amount: number;
}
export interface Trail {
  case: string; victim_id: string; victim_utr: string; victim_utrs: string[]; ack_no: string | null; ts_utc: string; amount: number;
  first_beneficiary: string; first_beneficiaries: string[]; edge_ids: string[]; exits: Array<{ type: string; amount: number; prorata_amount?: number }>;
  still_in_accounts: Array<{ account_id: string; amount: number; holder?: string | null; prorata_amount?: number }>; traced_pct: number;
  conservation_error_pct?: number | null; accounts_reached?: string[]; max_hop?: number | null;
  ncrp_reconciliation?: { disputed_amount: number; traced_amount: number; diff: number; ncrp_rows?: number; matched_hops?: number };
}

export interface Entity {
  entity_id: string; type: string; value: string; display: string; attributes: Record<string, unknown>;
  is_intermediary: boolean; intermediary_kind?: string | null; indicative: boolean; sources: Provenance[];
}
export interface Relation {
  relation_id: string; from: string; to: string; type: string; status: "fact" | "inference"; confidence: number | null;
  valid_from?: string | null; valid_to?: string | null; evidence: Provenance[]; note?: string | null;
}
export interface InfraFinding { finding_id: string; kind: string; summary: string; entity_ids: string[]; relation_ids: string[]; confidence: number | null; indicative?: boolean; evidence?: unknown }
export interface Correlation {
  correlation_id: string; strength: "strong" | "supporting" | "not_attributable" | "rejected"; confidence: number | null;
  summary: string; reason: string; label?: string;
  events: Array<{ source: string; ts_utc: string; ts_original: string; tz: string; ip: string; port: number | null; actor?: string; what?: string; provenance: Provenance }>;
  needs?: string[] | null;
}
export interface RequestSuggestion {
  target_type: "bank" | "registrar" | "hosting" | "isp" | "telecom"; org: string; identifiers: Record<string, string>; status?: string;
  period?: { from: string; to: string }; utr_table?: Array<{ utr: string; ts: string; amount: number }>;
  reason: string; related_entity_ids: string[]; draft: { template: string; text: string };
}
export interface CrossCaseAlert {
  alert_id: string; entity_id: string; entity_type: string; entity_display?: string;
  cases: Array<{ case: string; role: string; role_weight: number }>; recurrence: number; created_utc: string; trigger_case?: string | null;
}
export interface CaseReport { case: string; run_id: string; masked: boolean; files: Array<{ format: "pdf" | "xlsx"; path: string; sha256: string }> }

export interface NcrpReconciliation {
  victim_id: string; ack_no: string | null; ncrp_rows: number; our_hops_with_utr: number; matched_hops: number; ncrp_only_hops: number; ours_only_hops: number;
  sum_ours_on_matched: number; sum_ncrp_on_matched: number; mean_abs_diff: number | null; within_1pct_of_loss: number | null;
}

export interface AnalyzeResult {
  trail_edges: TrailEdge[]; trails: Trail[]; account_risk: AccountRisk[]; sleeper_clusters: SleeperCluster[];
  entities: Entity[]; relations: Relation[]; infra_findings: InfraFinding[]; correlations: Correlation[];
  request_suggestions: RequestSuggestion[]; crosscase_alerts: CrossCaseAlert[];
  ncrp_reconciliation: NcrpReconciliation[]; operator_subscribers: string[];
}
export interface Health {
  status: "ok" | "degraded"; models_loaded: Record<string, boolean>; ocr_available: boolean; case_memory_ok: boolean; notes?: string[];
  ocr?: { paddleocr: boolean; tesseract: boolean }; model_files?: string[];
}

export type AnalyzeStage = "link" | "trail" | "infra" | "risk" | "sleepers";

/** A case file the engine reads by absolute path (read-only). */
export interface CaseFile { path: string; sha256: string; kind: IngestKind; name: string }

export interface IngestRequest { run_id: string; overrides: Overrides; case: string; file_path: string; file_sha256: string; kind: IngestKind; file_name?: string }
export interface AnalyzeRequest {
  run_id: string; overrides: Overrides; ingest_run_ids: string[]; stages?: AnalyzeStage[];
  /** The case's analysis-ready files (statements, complaints, NCRP exports, attached replies). */
  files: CaseFile[];
  /** Preview only: compute everything but do not update case memory or raise alerts. */
  dry_run?: boolean;
}
export interface ReportRequest { run_id: string; overrides: Overrides; masked: boolean; formats: Array<"pdf" | "xlsx">; out_dir: string }

export type StreamLine =
  | { type: "progress"; stage: string; done?: number; total?: number; message?: string }
  | { type: "stage"; stage: string; data: Partial<AnalyzeResult> }
  | ({ type: "result" } & Envelope<unknown>);

export type OnStream = (line: StreamLine) => void;

export interface EngineClient {
  readonly mode: string;
  health(): Promise<Envelope<Health>>;
  ingest(req: IngestRequest, on?: OnStream): Promise<Envelope<IngestResult>>;
  analyze(caseId: string, req: AnalyzeRequest, on?: OnStream): Promise<Envelope<AnalyzeResult>>;
  trail(utr: string, caseId: string, runId: string): Promise<Envelope<{ trail: Trail; edges: TrailEdge[] }>>;
  accountRisk(accountId: string, caseId: string, runId: string): Promise<Envelope<AccountRisk>>;
  infra(indicator: string, caseId: string, runId: string): Promise<Envelope<{ entities: Entity[]; relations: Relation[]; findings: InfraFinding[] }>>;
  report(caseId: string, req: ReportRequest): Promise<Envelope<CaseReport>>;
  crosscase(since?: string): Promise<Envelope<CrossCaseAlert[]>>;
  close?(): Promise<void>;
}

export class EngineError extends Error {
  constructor(message: string, public kind: "offline" | "invalid" | "failed" | "timeout", public detail?: unknown) {
    super(message);
  }
}
