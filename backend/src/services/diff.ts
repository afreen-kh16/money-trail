// Run-to-run diff (A1.4): rows changed, edges added/removed/changed, band changes, trail coverage.
import { J } from "../db/index.ts";
import type { AccountRisk, Trail, TrailEdge } from "../engine-client/types.ts";
import { accountDirectory, accountLabel, analysisOf, getRun, ingestRunIdsOf, statementsOf, transactionsOf } from "./state.ts";

export function diffRuns(caseId: string, newRunId: string, oldRunId: string | null) {
  const nr = getRun(newRunId);
  const or = oldRunId ? getRun(oldRunId) : undefined;
  const A = analysisOf(or?.id), B = analysisOf(nr?.id);
  const dir = accountDirectory(caseId, ingestRunIdsOf(caseId, nr));
  const lbl = (id?: string | null) => (id ? accountLabel(id, dir).short : "");
  const edgeName = (e: TrailEdge) => `${lbl(e.from.account_id) || e.from.external} → ${lbl(e.to.account_id) || e.to.external}`;

  const ea = new Map(A.edges.map((e) => [e.edge_id, e])), eb = new Map(B.edges.map((e) => [e.edge_id, e]));
  const edges = {
    added: B.edges.filter((e) => !ea.has(e.edge_id)).map((e) => ({ edge_id: e.edge_id, name: edgeName(e), status: e.status, amount: e.amount })),
    removed: A.edges.filter((e) => !eb.has(e.edge_id)).map((e) => ({ edge_id: e.edge_id, name: edgeName(e), status: e.status, amount: e.amount })),
    changed: B.edges.filter((e) => ea.has(e.edge_id) && (ea.get(e.edge_id)!.status !== e.status || ea.get(e.edge_id)!.match_type !== e.match_type))
      .map((e) => ({ edge_id: e.edge_id, name: edgeName(e), from: `${ea.get(e.edge_id)!.status}/${ea.get(e.edge_id)!.match_type}`, to: `${e.status}/${e.match_type}` })),
  };
  const ra = new Map(A.risk.map((r) => [r.account_id, r])), rb = new Map(B.risk.map((r) => [r.account_id, r]));
  const bands: Array<{ account_id: string; name: string; from: string | null; to: string | null; rule_from: number | null; rule_to: number | null; fused_from: number | null; fused_to: number | null }> = [];
  for (const id of new Set([...ra.keys(), ...rb.keys()])) {
    const x: AccountRisk | undefined = ra.get(id), y = rb.get(id);
    const changedBand = (x?.final_band ?? null) !== (y?.final_band ?? null);
    const changedScore = Math.abs((x?.rule_score ?? 0) - (y?.rule_score ?? 0)) >= 0.005 || Math.abs((x?.fused?.p ?? 0) - (y?.fused?.p ?? 0)) >= 0.005;
    if (changedBand || changedScore) bands.push({ account_id: id, name: lbl(id), from: x?.final_band ?? null, to: y?.final_band ?? null, rule_from: x?.rule_score ?? null, rule_to: y?.rule_score ?? null, fused_from: x?.fused?.p ?? null, fused_to: y?.fused?.p ?? null });
  }
  const ta = new Map(A.trails.map((t) => [t.victim_utr, t])), tb = new Map(B.trails.map((t) => [t.victim_utr, t]));
  const trails = [...tb.values()].filter((t: Trail) => (ta.get(t.victim_utr)?.traced_pct ?? -1) !== t.traced_pct)
    .map((t) => ({ victim_utr: t.victim_utr, victim_id: t.victim_id, from: ta.get(t.victim_utr)?.traced_pct ?? null, to: t.traced_pct }));

  // rows: compare the transactions of the two runs' ingest sets
  const txa = new Map(transactionsOf(ingestRunIdsOf(caseId, or)).map((t) => [t.txn_id, t]));
  const rows: Array<{ txn_id: string; change: string }> = [];
  for (const t of transactionsOf(ingestRunIdsOf(caseId, nr))) {
    const o = txa.get(t.txn_id);
    if (!o) continue;
    if (o.balance_ok !== t.balance_ok) rows.push({ txn_id: t.txn_id, change: `balance check ${fmtOk(o.balance_ok)} → ${fmtOk(t.balance_ok)}` });
    if (o.excluded !== t.excluded) rows.push({ txn_id: t.txn_id, change: t.excluded ? "excluded" : "re-included" });
    for (const c of t.corrections) if (!o.corrections.some((x) => x.field === c.field && J.s(x.to) === J.s(c.to))) rows.push({ txn_id: t.txn_id, change: `${c.field}: ${J.s(c.from)} → ${J.s(c.to)}` });
  }
  const sa = new Map(statementsOf(caseId, ingestRunIdsOf(caseId, or)).map((s) => [s.statement.statement_id, s]));
  const statements = statementsOf(caseId, ingestRunIdsOf(caseId, nr)).filter((s) => sa.has(s.statement.statement_id) && sa.get(s.statement.statement_id)!.balance.pass_rate !== s.balance.pass_rate)
    .map((s) => ({ statement_id: s.statement.statement_id, label: s.label, from: sa.get(s.statement.statement_id)!.balance.pass_rate, to: s.balance.pass_rate, needs_review: s.mapping.needs_review }));

  const counts = (x: typeof A) => ({ findings: x.findings.length, correlations: x.correlations.length, requests: x.requests.length, alerts: x.alerts.length, entities: x.entities.length });
  const oa = J.p<any>(or?.overrides, {}), ob = J.p<any>(nr?.overrides, {});
  return {
    run_id: newRunId, prev_run_id: or?.id ?? null, at: nr?.finished_at ?? nr?.started_at,
    edges, bands, trails, rows: rows.slice(0, 200), rows_changed: rows.length, statements,
    counts: { before: counts(A), after: counts(B) },
    overrides_changed: J.s(oa) !== J.s(ob), overrides_before: oa, overrides_after: ob,
    empty: !edges.added.length && !edges.removed.length && !edges.changed.length && !bands.length && !trails.length && !rows.length && !statements.length,
  };
}
const fmtOk = (v: boolean | null) => (v === null ? "n/a" : v ? "pass" : "fail");
