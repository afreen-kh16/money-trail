// Graph assembly for S05 (A1.5): trail edges + infrastructure entities/relations + phones + inferences.
// Solid = fact with an evidence reference; dashed = inference. Node colour comes from the engine's final_band.
import { q, J } from "../db/index.ts";
import type { Analysis } from "./state.ts";
import { accountDirectory, accountLabel, analysisOf, currentAnalyzeRun, ingestRunIdsOf } from "./state.ts";

export type Layer = "money" | "infrastructure" | "phones" | "inferences";
const PHONE_TYPES = new Set(["phone"]);
const INFRA_TYPES = new Set(["domain", "subdomain", "ip", "asn", "hosting_customer", "registrar", "nameserver", "certificate", "device", "email", "person", "org", "vpa"]);

export function buildGraph(caseId: string, layers: Set<Layer>, runId?: string) {
  const run = runId ? q.get<any>("SELECT * FROM pipeline_runs WHERE id = ?", runId) : currentAnalyzeRun(caseId);
  const a: Analysis = analysisOf(run?.id);
  const dir = accountDirectory(caseId, ingestRunIdsOf(caseId, run));
  const band = new Map(a.risk.map((r) => [r.account_id, r]));
  const rec = new Map<string, number>();
  for (const al of q.all<{ json: string }>("SELECT json FROM crosscase_alerts WHERE status != 'dismissed'").map((r) => J.p<any>(r.json))) {
    if (al.cases.some((c: any) => c.case === caseId)) rec.set(al.entity_id, al.recurrence);
  }
  const nodes = new Map<string, any>();
  const edges: any[] = [];
  const hopOf = new Map<string, number>();
  const victimAccts = new Set(a.risk.filter((r) => r.is_victim).map((r) => r.account_id));
  for (const t of a.trails) hopOf.set(t.first_beneficiary, 1);
  for (const e of a.edges) {
    if (e.from.account_id && !hopOf.has(e.from.account_id)) hopOf.set(e.from.account_id, e.hop_level - 1);
    if (e.to.account_id) hopOf.set(e.to.account_id, Math.min(hopOf.get(e.to.account_id) ?? 99, e.hop_level));
  }
  // entity id -> node id for accounts
  const acctNodeOfEntity = (entId: string) => {
    const ent = a.entities.find((x) => x.entity_id === entId);
    if (ent?.type !== "account") return null;
    const aid = (ent.attributes as any)?.account_id as string | undefined;
    if (aid) return aid;
    for (const [id, d] of dir) if (d.number === ent.value) return id;
    return null;
  };
  const accountNode = (id: string) => {
    if (nodes.has(id)) return;
    const d = dir.get(id);
    const lbl = accountLabel(id, dir);
    const r = band.get(id);
    const isVictim = r?.is_victim || victimAccts.has(id) || a.trails.some((t) => a.edges.some((e) => e.utr === t.victim_utr && e.hop_level === 1 && e.from.account_id === id));
    const entId = a.entities.find((x) => x.type === "account" && ((x.attributes as any)?.account_id === id || x.value === d?.number))?.entity_id;
    nodes.set(id, {
      data: {
        id, kind: "account", layer: "money", label: lbl.short, sub: `${lbl.bank}${isVictim ? " · Victim" : r?.final_band ? " · " + cap(r.final_band) : d?.has_statement === false || !d ? " · no statement" : ""}`,
        band: isVictim ? "victim" : r?.final_band ?? "none", band_source: r?.band_source ?? null, has_statement: !!d?.has_statement,
        hop: isVictim ? 0 : hopOf.get(id) ?? 1, recurrence: (entId && rec.get(entId)) ?? r?.recurrence ?? null, entity_id: entId ?? null,
        masked: lbl.masked, holder: d?.holder ?? null,
      },
    });
  };
  if (layers.has("money")) {
    // Real statements carry many transfers between the same two accounts. For display, fact transfers between one
    // pair are drawn as one edge (count + total); candidates stay single so each can be confirmed or rejected.
    // The hop table and the selected-link panel still list every transfer.
    const groups = new Map<string, any>();
    for (const e of a.edges) {
      if (e.status === "candidate" && !layers.has("inferences")) continue;
      const from = e.from.account_id ?? `X:${e.from.external}`;
      let to: string;
      if (e.from.account_id) accountNode(e.from.account_id);
      else nodes.set(from, { data: { id: from, kind: "external", layer: "money", label: e.from.external, hop: 0 } });
      if (e.to.account_id) { to = e.to.account_id; accountNode(to); }
      else {
        to = `X:${e.to.external}`;
        if (!nodes.has(to)) nodes.set(to, { data: { id: to, kind: "exit", layer: "money", label: e.to.external, exit_type: e.to.exit_type ?? null, hop: e.hop_level, amount: 0 } });
        nodes.get(to).data.amount += e.amount;
      }
      const one = {
        id: e.edge_id, source: from, target: to, layer: e.status === "fact" ? "money" : "inferences", kind: "money", amount: e.amount,
        label: inrShort(e.amount), status: e.status, dashed: e.status !== "fact", match_type: e.match_type, p_link: e.p_link, hop: e.hop_level,
        utr: e.utr, channel: e.channel, ts_utc: e.ts_utc, officer_decision: e.officer_decision ?? null, debit_txn_id: e.debit_txn_id, credit_txn_id: e.credit_txn_id,
      };
      if (e.status !== "fact") { edges.push({ data: one }); continue; }
      const key = `${from}>${to}`;
      const g = groups.get(key);
      if (!g) { groups.set(key, { ...one, edge_ids: [e.edge_id] }); continue; }
      g.edge_ids.push(e.edge_id);
      g.amount += e.amount;
      g.hop = Math.min(g.hop, e.hop_level);
      if (e.ts_utc && (!g.ts_utc || e.ts_utc < g.ts_utc)) g.ts_utc = e.ts_utc;
    }
    for (const [key, g] of groups) {
      if (g.edge_ids.length === 1) { delete g.edge_ids; edges.push({ data: g }); continue; }
      edges.push({ data: { ...g, id: `grp:${key}`, label: `${inrShort(g.amount)} · ${g.edge_ids.length}×`, utr: null, debit_txn_id: null, credit_txn_id: null, count: g.edge_ids.length } });
    }
  }
  const wantInfra = layers.has("infrastructure"), wantPhones = layers.has("phones");
  if (wantInfra || wantPhones) {
    const entNodeId = (id: string) => acctNodeOfEntity(id) ?? id;
    const include = new Set<string>();
    for (const ent of a.entities) {
      if (ent.type === "account") continue;
      if ((PHONE_TYPES.has(ent.type) && wantPhones) || (INFRA_TYPES.has(ent.type) && wantInfra)) include.add(ent.entity_id);
    }
    for (const id of include) {
      const ent = a.entities.find((x) => x.entity_id === id)!;
      nodes.set(id, {
        data: { id, kind: ent.type, layer: PHONE_TYPES.has(ent.type) ? "phones" : "infrastructure", label: ent.display, entity_id: id, indicative: ent.indicative,
                intermediary: ent.is_intermediary ? ent.intermediary_kind ?? "intermediary" : null, recurrence: rec.get(id) ?? null, hop: 5 },
      });
    }
    for (const r of a.relations) {
      const s = entNodeId(r.from), t = entNodeId(r.to);
      const sOk = nodes.has(s) || include.has(r.from), tOk = nodes.has(t) || include.has(r.to);
      if (!sOk || !tOk) continue;
      if (r.status === "inference" && !layers.has("inferences")) continue;
      const phone = [r.from, r.to].some((x) => a.entities.find((e) => e.entity_id === x)?.type === "phone");
      edges.push({ data: { id: r.relation_id, source: s, target: t, kind: r.type, layer: r.status === "inference" ? "inferences" : phone ? "phones" : "infrastructure",
        label: r.type.replace(/_/g, " "), status: r.status, dashed: r.status !== "fact", confidence: r.confidence, evidence: r.evidence } });
    }
  }
  // drop isolated infra nodes only when nothing links to them and the layer is off
  return {
    run_id: run?.id ?? null, layers: [...layers],
    nodes: [...nodes.values()], edges,
    legend: { solid: "fact with evidence reference", dashed: "inference — officer must confirm against source rows" },
  };
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
export function inrShort(n: number) {
  if (n >= 1e7) return `₹${(n / 1e7).toFixed(2)} Cr`;
  if (n >= 1e5) return `₹${(n / 1e5).toFixed(2).replace(/0$/, "")} L`;
  return `₹${n.toLocaleString("en-IN")}`;
}
