// Action catalogue (A2.4): the only ways the council can "dictate the process". Proposals are validated,
// previewed by a dry run, and applied only when an officer approves. Every step is audited and reversible.
import { q, J, nowIso } from "../db/index.ts";
import type { IndicatorId } from "../engine-client/types.ts";
import { audit } from "../services/audit.ts";
import { requireCaseEdit, type User } from "../services/auth.ts";
import { diffRuns } from "../services/diff.ts";
import { bus } from "../services/events.ts";
import { addOverride, removeOverride, type OverrideType, type PendingOverride } from "../services/overrides.ts";
import { dryRun, rerunFor } from "../services/pipeline.ts";
import { runProbe, saveWatch, type ProbeSpec } from "../services/probes.ts";
import { createFromSuggestion } from "../services/requests.ts";
import { currentAnalyzeRun, analysisOf, statementsOf, txnById } from "../services/state.ts";
import { bad, conflict, newId, notFound } from "../services/util.ts";

export type ActionType = "REMAP_COLUMN" | "EXCLUDE_ROW" | "CORRECT_CELL" | "SET_THRESHOLD" | "SET_MATCH_WINDOW" | "REVIEW_LINK" | "PATTERN_PROBE" | "FLAG_FOR_REVIEW" | "DRAFT_REQUEST" | "MERGE_ENTITIES";

export const ACTION_CATALOGUE: Record<ActionType, { payload: string; effect: string }> = {
  REMAP_COLUMN: { payload: "{statement_id, column_index, new_role}", effect: "engine re-run from M1 (overrides.column_map)" },
  EXCLUDE_ROW: { payload: "{txn_id}", effect: "engine re-run from M1 (overrides.row_exclusions)" },
  CORRECT_CELL: { payload: "{txn_id, field: balance|amount|direction, new_value}", effect: "engine re-run from M1 (overrides.cell_corrections)" },
  SET_THRESHOLD: { payload: "{indicator_id, lo?, hi?, weight?}", effect: "engine re-run from M5 (overrides.indicator_params)" },
  SET_MATCH_WINDOW: { payload: "{block_window_hours?, link_threshold?}", effect: "engine re-run from M3 (overrides.matching)" },
  REVIEW_LINK: { payload: "{edge_id, suggestion: confirm|reject}", effect: "the officer alone decides; the decision becomes overrides.link_decisions" },
  PATTERN_PROBE: { payload: "{probe: {target, filter, group_by, aggregate, having, limit}, name?}", effect: "read-only query; result shown; may be saved as a watch pattern" },
  FLAG_FOR_REVIEW: { payload: "{target: account_id or cluster_id}", effect: "adds a review flag; never changes a band" },
  DRAFT_REQUEST: { payload: "{target_type, org}", effect: "files the engine's draft request for officer approval" },
  MERGE_ENTITIES: { payload: "{entity_ids: [..]}", effect: "engine re-run from M3 (overrides.entity_merges)" },
};
export const ACTION_TYPES = Object.keys(ACTION_CATALOGUE) as ActionType[];
const INDICATORS: IndicatorId[] = ["rapid_in_out", "many_small_credits", "round_figure_layering", "dormant_active", "repeated_counterparties", "out_of_pattern_flow", "victim_proximity", "cash_crypto_exit", "atm_spread", "night_activity", "new_account"];
const ROLES = ["txn_date", "value_date", "datetime", "time", "narration", "ref", "debit", "credit", "amount", "drcr", "balance", "serial", "branch", "unknown"];

export interface ProposedAction { type: string; payload: Record<string, any>; reason: string; cites: string[]; proposed_by: string; excerpt?: string }

/** Validates a proposal against the catalogue and the case's real data. Returns the normalised payload or an error. */
export function validateAction(caseId: string, a: ProposedAction): { ok: true; payload: Record<string, any> } | { ok: false; error: string } {
  const p = a.payload ?? {};
  const run = currentAnalyzeRun(caseId);
  const an = analysisOf(run?.id);
  const err = (e: string) => ({ ok: false as const, error: e });
  switch (a.type as ActionType) {
    case "REMAP_COLUMN": {
      const st = statementsOf(caseId).find((s) => s.statement.statement_id === p.statement_id);
      if (!st) return err(`unknown statement_id ${p.statement_id}`);
      const idx = Number(p.column_index);
      if (!st.mapping.columns.some((c) => c.index === idx)) return err(`statement has no column ${p.column_index}`);
      if (!ROLES.includes(p.new_role)) return err(`new_role must be one of ${ROLES.join(", ")}`);
      return { ok: true, payload: { statement_id: p.statement_id, column_index: idx, new_role: p.new_role } };
    }
    case "EXCLUDE_ROW":
      if (!txnById(caseId, String(p.txn_id))) return err(`unknown txn_id ${p.txn_id}`);
      return { ok: true, payload: { txn_id: String(p.txn_id) } };
    case "CORRECT_CELL": {
      const t = txnById(caseId, String(p.txn_id));
      if (!t) return err(`unknown txn_id ${p.txn_id}`);
      if (!["balance", "amount", "direction"].includes(p.field)) return err("field must be balance, amount or direction");
      if (p.field === "direction" && !["CR", "DR"].includes(String(p.new_value).toUpperCase())) return err("direction must be CR or DR");
      if (p.field !== "direction" && !Number.isFinite(Number(p.new_value))) return err("new_value must be a number");
      return { ok: true, payload: { txn_id: t.txn_id, field: p.field, new_value: p.field === "direction" ? String(p.new_value).toUpperCase() : Number(p.new_value), old_value: (t as any)[p.field] } };
    }
    case "SET_THRESHOLD": {
      if (!INDICATORS.includes(p.indicator_id)) return err(`indicator_id must be one of ${INDICATORS.join(", ")}`);
      const out: Record<string, any> = { indicator_id: p.indicator_id };
      for (const k of ["lo", "hi", "weight"]) if (p[k] !== undefined && p[k] !== null) {
        const n = Number(p[k]);
        if (!Number.isFinite(n)) return err(`${k} must be a number`);
        if (k === "weight" && (n < 0 || n > 1)) return err("weight must be between 0 and 1");
        out[k] = n;
      }
      if (Object.keys(out).length === 1) return err("give at least one of lo, hi, weight");
      return { ok: true, payload: out };
    }
    case "SET_MATCH_WINDOW": {
      const out: Record<string, any> = {};
      if (p.block_window_hours !== undefined) { const n = Number(p.block_window_hours); if (!(n > 0 && n <= 720)) return err("block_window_hours must be 0–720"); out.block_window_hours = n; }
      if (p.link_threshold !== undefined) { const n = Number(p.link_threshold); if (!(n >= 0.5 && n <= 1)) return err("link_threshold must be 0.5–1"); out.link_threshold = n; }
      if (!Object.keys(out).length) return err("give block_window_hours or link_threshold");
      return { ok: true, payload: out };
    }
    case "REVIEW_LINK": {
      const e = an.edges.find((x) => x.edge_id === p.edge_id);
      if (!e) return err(`unknown edge_id ${p.edge_id}`);
      if (e.status === "fact" && !e.officer_decision) return err("this link is already a fact (UTR match); nothing to review");
      if (!["confirm", "reject"].includes(p.suggestion)) return err("suggestion must be confirm or reject");
      return { ok: true, payload: { edge_id: e.edge_id, suggestion: p.suggestion } };
    }
    case "PATTERN_PROBE":
      if (!p.probe || typeof p.probe !== "object") return err("probe spec missing");
      return { ok: true, payload: { probe: p.probe, name: String(p.name ?? "council pattern").slice(0, 60) } };
    case "FLAG_FOR_REVIEW": {
      const t = String(p.target ?? p.account_id ?? p.cluster_id ?? "");
      if (!an.risk.some((r) => r.account_id === t) && !an.clusters.some((c) => c.cluster_id === t)) return err(`unknown account or cluster ${t}`);
      return { ok: true, payload: { target: t } };
    }
    case "DRAFT_REQUEST": {
      const i = an.requests.findIndex((s) => s.target_type === p.target_type && (!p.org || s.org.toLowerCase().includes(String(p.org).toLowerCase().split(" ")[0])));
      if (i < 0) return err("the engine has no draft for this target in the current run");
      return { ok: true, payload: { target_type: p.target_type, org: an.requests[i].org, suggestion_index: i } };
    }
    case "MERGE_ENTITIES": {
      const ids: string[] = Array.isArray(p.entity_ids) ? p.entity_ids.map(String) : [];
      if (ids.length < 2) return err("entity_ids needs at least two ids");
      const unknown = ids.filter((id) => !an.entities.some((e) => e.entity_id === id));
      if (unknown.length) return err(`unknown entity ids ${unknown.join(", ")}`);
      return { ok: true, payload: { entity_ids: ids } };
    }
    default:
      return err(`action type ${a.type} is not in the catalogue`);
  }
}

/** Overrides an action would add (empty for actions that do not re-run the engine). */
function overridesFor(type: ActionType, p: Record<string, any>, reason: string, actionId: string, by: string, decision?: "confirm" | "reject"): PendingOverride[] {
  const base = { source: "ai_action" as const, action_id: actionId, reason, created_by: by };
  const one = (t: OverrideType, payload: Record<string, unknown>): PendingOverride[] => [{ ...base, type: t, payload }];
  switch (type) {
    case "REMAP_COLUMN": return one("column_map", { statement_id: p.statement_id, index: p.column_index, role: p.new_role });
    case "EXCLUDE_ROW": return one("row_exclusion", { txn_id: p.txn_id });
    case "CORRECT_CELL": return one("cell_correction", { txn_id: p.txn_id, field: p.field, value: p.new_value });
    case "SET_THRESHOLD": return one("indicator_param", { id: p.indicator_id, lo: p.lo, hi: p.hi, weight: p.weight });
    case "SET_MATCH_WINDOW": return one("matching", { ...p });
    case "MERGE_ENTITIES": return one("entity_merge", { entity_ids: p.entity_ids });
    case "REVIEW_LINK": return [{ ...base, source: "officer", type: "link_decision", payload: { edge_id: p.edge_id, decision: decision ?? p.suggestion, officer_id: by } }];
    default: return [];
  }
}

export function storeProposal(debateId: string, caseId: string, a: ProposedAction): string | null {
  const v = validateAction(caseId, a);
  const id = newId("act");
  q.run(`INSERT INTO council_actions (id, debate_id, case_id, type, payload, reason, cites, proposed_by, excerpt, grounded, status, preview, result, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, debateId, caseId, a.type, J.s(v.ok ? v.payload : a.payload), String(a.reason ?? "").slice(0, 800), J.s(a.cites ?? []), a.proposed_by, a.excerpt?.slice(0, 600) ?? null,
    1, v.ok ? "proposed" : "invalid", null, v.ok ? null : J.s({ error: v.error }), nowIso());
  return v.ok ? id : null;
}

export const getAction = (id: string) => q.get<any>("SELECT * FROM council_actions WHERE id = ?", id);
export const actionView = (r: any) => r && ({ ...r, payload: J.p(r.payload, {}), cites: J.p(r.cites, []), preview: J.p(r.preview, null), result: J.p(r.result, null), override_ids: J.p(r.override_ids, []), grounded: !!r.grounded });

/** Preview of what will change: a dry run with the action's overrides, diffed against the current run. */
export async function previewAction(user: User, id: string) {
  const r = getAction(id);
  if (!r) throw notFound();
  const type = r.type as ActionType, p = J.p<any>(r.payload, {});
  let preview: any;
  if (type === "PATTERN_PROBE") {
    const res = runProbe(r.case_id, p.probe as ProbeSpec, { debateId: r.debate_id, agent: r.proposed_by, by: user.id });
    preview = { kind: "probe", ...res };
  } else if (type === "FLAG_FOR_REVIEW") {
    preview = { kind: "flag", text: `Adds a review flag on ${p.target}. Bands do not change.` };
  } else if (type === "DRAFT_REQUEST") {
    const s = analysisOf(currentAnalyzeRun(r.case_id)?.id).requests[p.suggestion_index];
    preview = { kind: "request", org: s?.org, identifiers: s?.identifiers, draft: s?.draft?.text?.slice(0, 1600) };
  } else {
    const ov = overridesFor(type, p, r.reason, id, user.id, type === "REVIEW_LINK" ? p.suggestion : undefined);
    const cur = currentAnalyzeRun(r.case_id);
    const prev = await dryRun(r.case_id, ov, user);
    preview = prev ? { kind: "diff", overrides: ov.map((o) => ({ type: o.type, payload: o.payload })), diff: diffRuns(r.case_id, prev, cur?.id ?? null) } : { kind: "none", text: "Nothing to re-run yet" };
  }
  q.run("UPDATE council_actions SET preview = ? WHERE id = ?", J.s(preview), id);
  return actionView(getAction(id));
}

export async function approveAction(user: User, id: string, opts: { decision?: "confirm" | "reject"; note?: string } = {}) {
  const r = getAction(id);
  if (!r) throw notFound();
  requireCaseEdit(user, r.case_id);
  if (r.status !== "proposed") throw conflict(`Action is ${r.status}`);
  const type = r.type as ActionType, p = J.p<any>(r.payload, {});
  if (type === "REVIEW_LINK" && !opts.decision) throw bad("REVIEW_LINK needs the officer's own decision: confirm or reject");
  const before = currentAnalyzeRun(r.case_id)?.id ?? null;
  q.run("UPDATE council_actions SET status = 'applying', decided_by = ?, decided_at = ?, decision_reason = ? WHERE id = ?", user.id, nowIso(), opts.note ?? null, id);
  audit(user, "council.action_approve", { caseId: r.case_id, target: id, detail: { type, payload: p, decision: opts.decision ?? null } });
  bus.emitEvent({ type: "council_action", case_id: r.case_id, data: { action_id: id, status: "applying" } });
  try {
    let result: any = null, after: string | null = before, overrideIds: string[] = [];
    if (type === "PATTERN_PROBE") {
      const res = runProbe(r.case_id, p.probe, { debateId: r.debate_id, agent: r.proposed_by, by: user.id });
      if (res.ok) saveWatch(res.probe_id, p.name);
      result = { kind: "probe", ...res, saved_as_watch: res.ok };
    } else if (type === "FLAG_FOR_REVIEW") {
      const fid = newId("flag");
      q.run("INSERT INTO review_flags (id, case_id, target, reason, source, action_id, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)", fid, r.case_id, p.target, r.reason, "ai_action", id, user.id, nowIso());
      result = { kind: "flag", flag_id: fid };
    } else if (type === "DRAFT_REQUEST") {
      const req = createFromSuggestion(user, r.case_id, p.suggestion_index);
      result = { kind: "request", request_id: req.id };
    } else {
      const ov = overridesFor(type, p, r.reason, id, user.id, opts.decision);
      overrideIds = ov.map((o) => addOverride(r.case_id, o.type, o.payload, { source: o.source, action_id: id, reason: o.reason, by: user.id }));
      after = await rerunFor(r.case_id, ov, user, `action ${id}`);
      result = { kind: "diff", diff: after ? diffRuns(r.case_id, after, before) : null };
    }
    q.run("UPDATE council_actions SET status = 'applied', override_ids = ?, run_before = ?, run_after = ?, result = ? WHERE id = ?", J.s(overrideIds), before, after, J.s(result), id);
    audit(user, "council.action_applied", { caseId: r.case_id, target: id, detail: { run_before: before, run_after: after, overrides: overrideIds } });
  } catch (e) {
    q.run("UPDATE council_actions SET status = 'failed', result = ? WHERE id = ?", J.s({ error: (e as Error).message }), id);
    audit(user, "council.action_failed", { caseId: r.case_id, target: id, detail: { error: (e as Error).message } });
  }
  bus.emitEvent({ type: "council_action", case_id: r.case_id, data: { action_id: id, status: getAction(id).status } });
  return actionView(getAction(id));
}

export function rejectAction(user: User, id: string, reason: string) {
  const r = getAction(id);
  if (!r) throw notFound();
  requireCaseEdit(user, r.case_id);
  if (r.status !== "proposed") throw conflict(`Action is ${r.status}`);
  if (!reason?.trim()) throw bad("Give a reason for rejecting");
  q.run("UPDATE council_actions SET status = 'rejected', decided_by = ?, decided_at = ?, decision_reason = ? WHERE id = ?", user.id, nowIso(), reason, id);
  audit(user, "council.action_reject", { caseId: r.case_id, target: id, detail: { reason } });
  return actionView(getAction(id));
}

export async function rollbackAction(user: User, id: string) {
  const r = getAction(id);
  if (!r) throw notFound();
  requireCaseEdit(user, r.case_id);
  if (r.status !== "applied") throw conflict("Only applied actions can be rolled back");
  const ids = J.p<string[]>(r.override_ids, []);
  const ovs = ids.map((oid) => q.get<any>("SELECT * FROM overrides WHERE id = ?", oid)).filter(Boolean);
  if (!ovs.length && r.type !== "FLAG_FOR_REVIEW") throw conflict("This action changed no engine inputs; nothing to roll back");
  const before = currentAnalyzeRun(r.case_id)?.id ?? null;
  ids.forEach((oid) => removeOverride(oid, user.id));
  if (r.type === "FLAG_FOR_REVIEW") q.run("UPDATE review_flags SET cleared_at = ? WHERE action_id = ?", nowIso(), id);
  const after = ovs.length ? await rerunFor(r.case_id, ovs.map((o) => ({ type: o.type, payload: J.p(o.payload, {}) })), user, `rollback ${id}`) : before;
  const diff = after && before && after !== before ? diffRuns(r.case_id, after, before) : null;
  q.run("UPDATE council_actions SET status = 'rolled_back', result = ? WHERE id = ?", J.s({ ...(J.p<any>(r.result, {}) ?? {}), rollback: { run_before: before, run_after: after, diff } }), id);
  audit(user, "council.action_rollback", { caseId: r.case_id, target: id, detail: { overrides_removed: ids, run_after: after } });
  return actionView(getAction(id));
}
