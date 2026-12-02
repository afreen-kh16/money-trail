// Officer- and council-approved overrides. Never file edits: they are replayed into every engine call (A1.3, A1.4).
import { q, J, nowIso } from "../db/index.ts";
import type { IndicatorId, Overrides } from "../engine-client/types.ts";
import { newId } from "./util.ts";

export type OverrideType = "column_map" | "row_exclusion" | "cell_correction" | "indicator_param" | "matching" | "entity_merge" | "link_decision";

export interface OverrideRow {
  id: string; case_id: string; type: OverrideType; payload: string; source: string; action_id: string | null;
  reason: string | null; created_by: string; created_at: string; active: number;
}

/** Stage the override invalidates: M1 means the statement must be re-ingested. */
export const STAGE_OF: Record<OverrideType, "M1" | "M3" | "M5"> = {
  column_map: "M1", row_exclusion: "M1", cell_correction: "M1", indicator_param: "M5", matching: "M3", entity_merge: "M3", link_decision: "M3",
};

export function addOverride(caseId: string, type: OverrideType, payload: Record<string, unknown>, opts: { source: "officer" | "ai_action"; action_id?: string; reason?: string; by: string }) {
  const id = newId("ovr");
  q.run("INSERT INTO overrides (id, case_id, type, payload, source, action_id, reason, created_by, created_at, active) VALUES (?,?,?,?,?,?,?,?,?,1)",
    id, caseId, type, J.s(payload), opts.source, opts.action_id ?? null, opts.reason ?? null, opts.by, nowIso());
  return id;
}

export function removeOverride(id: string, by: string) {
  q.run("UPDATE overrides SET active = 0, removed_at = ?, removed_by = ? WHERE id = ? AND active = 1", nowIso(), by, id);
}

export const activeOverrides = (caseId: string) => q.all<OverrideRow>("SELECT * FROM overrides WHERE case_id = ? AND active = 1 ORDER BY created_at, rowid", caseId);

export type PendingOverride = { type: OverrideType; payload: Record<string, unknown>; source: "officer" | "ai_action"; action_id?: string; reason?: string; created_by: string };

/** Active overrides (optionally plus pending ones, for a dry-run preview) as the contract's Overrides object. */
export function composeOverrides(caseId: string, extra: PendingOverride[] = []): Overrides {
  const o: Overrides = {};
  const links = new Map<string, { edge_id: string; decision: "confirm" | "reject"; officer_id: string }>();
  const rows = [
    ...activeOverrides(caseId),
    ...extra.map((x) => ({ id: "pending", case_id: caseId, type: x.type, payload: JSON.stringify(x.payload), source: x.source, action_id: x.action_id ?? null, reason: x.reason ?? null, created_by: x.created_by, created_at: "", active: 1 })),
  ];
  for (const r of rows) {
    const p = J.p<any>(r.payload, {});
    const src = r.source === "ai_action" ? "ai_action" : "officer";
    const act = r.action_id ? { action_id: r.action_id } : {};
    switch (r.type) {
      case "column_map":
        ((o.column_map ??= {})[p.statement_id] ??= {})[String(p.index)] = p.role;
        break;
      case "row_exclusion":
        (o.row_exclusions ??= []).push({ txn_id: p.txn_id, reason: r.reason ?? p.reason ?? "", source: src, ...act });
        break;
      case "cell_correction":
        (o.cell_corrections ??= []).push({ txn_id: p.txn_id, field: p.field, value: p.value, reason: r.reason ?? p.reason ?? "", source: src, ...act });
        break;
      case "indicator_param": {
        const cur = ((o.indicator_params ??= {})[p.id as IndicatorId] ??= {});
        for (const k of ["lo", "hi", "weight"] as const) if (typeof p[k] === "number") cur[k] = p[k];
        break;
      }
      case "matching":
        o.matching = { ...(o.matching ?? {}), ...(typeof p.block_window_hours === "number" ? { block_window_hours: p.block_window_hours } : {}), ...(typeof p.link_threshold === "number" ? { link_threshold: p.link_threshold } : {}) };
        break;
      case "entity_merge":
        (o.entity_merges ??= []).push({ entity_ids: p.entity_ids, reason: r.reason ?? p.reason ?? "", source: src, ...act });
        break;
      case "link_decision":
        links.set(p.edge_id, { edge_id: p.edge_id, decision: p.decision, officer_id: p.officer_id ?? r.created_by });
        break;
    }
  }
  if (links.size) o.link_decisions = [...links.values()];
  return o;
}

export const statementOfTxn = (txnId: string) => txnId.slice(0, txnId.lastIndexOf(":"));
