// S05 Money trail and evidence graph (hero): hop-by-hop graph, hop table, timeline replay, layers,
// selected-link panel, candidates awaiting confirmation.
import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, inr, inrShort, ist, short, utcShort } from "../api/client";
import Graph from "../components/Graph";
import { Band, DiffView, Empty, Head, Modal, RowsButton, Spin, useDrawer, useToast } from "../components/ui";
import { useCaseId } from "../components/Shell";

const EXIT: Record<string, string> = { cash_atm: "ATM cash-out", pos: "POS spend", gold_jeweller: "Jeweller", crypto_p2p: "Crypto P2P", self_cheque: "Self cheque", aeps: "AePS", external_needs_bank_request: "Needs bank request" };
const LAYERS = [["money", "Money"], ["infrastructure", "Infrastructure"], ["phones", "Phones"], ["inferences", "Inferences"]] as const;

export default function MoneyTrail() {
  const id = useCaseId();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const drawer = useDrawer();
  const [layers, setLayers] = useState<string[]>(["money", "infrastructure", "phones", "inferences"]);
  const [view, setView] = useState<"graph" | "table">("graph");
  const [sel, setSel] = useState<{ kind: "node" | "edge"; data: any } | null>(sp.get("edge") ? { kind: "edge", data: { id: sp.get("edge") } } : null);
  const [trailSel, setTrailSel] = useState<string | null>(sp.get("utr"));
  const [replay, setReplay] = useState<number | null>(null);
  const [decide, setDecide] = useState<{ edge: any; decision: "confirm" | "reject" } | null>(null);
  const [lastDiff, setLastDiff] = useState<any>(null);
  const { data: t } = useQuery({ queryKey: ["trails", id], queryFn: () => api(`/cases/${id}/trails`) });
  const { data: g } = useQuery({ queryKey: ["graph", id, layers.join(",")], queryFn: () => api(`/cases/${id}/graph?layers=${layers.join(",")}`) });
  const edges: any[] = t?.edges ?? [];
  const times = useMemo(() => [...new Set(edges.map((e) => e.ts_utc))].sort(), [edges]);
  if (!t || !g) return <Spin />;
  const txn = (tid: string | null) => t.txns.find((x: any) => x.txn_id === tid);
  const acct = (aid?: string) => t.accounts.find((a: any) => a.account_id === aid);
  const name = (ep: any) => ep.account_id ? `${short(ep.account_id)}${acct(ep.account_id) ? " " + acct(ep.account_id).bank : ""}` : ep.external;
  const totalLoss = t.victims.reduce((s: number, v: any) => s + v.loss_amount, 0);
  const located = t.trails.reduce((s: number, x: any) => s + (x.amount * x.traced_pct) / 100, 0);
  const exits = t.trails.reduce((s: number, x: any) => s + x.exits.reduce((a: number, e: any) => a + e.amount, 0), 0);
  const candidates = edges.filter((e) => e.status === "candidate");
  const accounts = new Set(edges.flatMap((e) => [e.from.account_id, e.to.account_id]).filter(Boolean));
  const maxHop = Math.max(0, ...edges.map((e) => e.hop_level));
  const selEdge = sel?.kind === "edge" ? edges.find((e) => e.edge_id === sel.data.id) : null;
  const selGraphEdge = sel?.kind === "edge" && !selEdge ? g.edges.find((e: any) => e.data.id === sel.data.id)?.data : null;
  const selGroup = selGraphEdge?.edge_ids ? selGraphEdge : null;
  const selRel = selGroup ? null : selGraphEdge;
  const trail = t.trails.find((x: any) => x.victim_utr === trailSel || (x.victim_utrs ?? []).includes(trailSel));
  const hideAfter = replay !== null ? times[replay] : null;
  const toggle = (l: string) => setLayers((ls) => (ls.includes(l) ? ls.filter((x) => x !== l) : [...ls, l]));
  const doDecide = async (reason: string) => {
    if (!decide) return;
    try {
      const r = await api(`/edges/${decide.edge.edge_id}/decision`, { body: { case_id: id, decision: decide.decision, reason } });
      setLastDiff(r.diff);
      toast(decide.decision === "confirm" ? "Link confirmed against source rows: now a fact" : "Link rejected and dropped from the trail");
      setDecide(null);
      qc.invalidateQueries();
    } catch (e: any) { toast(e.message); }
  };
  if (!edges.length) return (<><Head crumb="Money trail" title="Money trail" /><Empty>No trail yet. Ingest the complaint (victim UTRs) and the statements; the map builds as files are processed.</Empty></>);
  return (
    <>
      <Head crumb={<>Money trail › Case · {t.trails.length} victim UTRs</>} title={<>{inrShort(Math.round(located))} of {inrShort(totalLoss)} located</>} sub={`${totalLoss ? Math.round((located / totalLoss) * 100) : 0}% · ${inrShort(exits)} to exits · ${accounts.size} accounts · ${maxHop} hops`}>
        <div className="layer"><button className={`tog ${view === "graph" ? "on" : ""}`} onClick={() => setView("graph")}>Graph</button><button className={`tog ${view === "table" ? "on" : ""}`} onClick={() => setView("table")}>Hop table</button></div>
        <Link className="btn" to={`/cases/${id}/timeline`}>Timeline</Link>
        <Link className="btn" to={`/cases/${id}/reports`}>Export trail</Link>
      </Head>
      {t.run?.warnings?.some((w: string) => /rules_only|unavailable/.test(w)) && <div className="banner warn">Risk colour: rules only — a model is unavailable, bands fall back to the rule score R′.</div>}
      {lastDiff && <div className="banner acc" style={{ display: "block" }}><strong>What changed</strong> <button className="btn sm ghost" onClick={() => setLastDiff(null)}>dismiss</button><DiffView diff={lastDiff} /></div>}
      <div className="g gside">
        <div className="stackv">
          <div className="g g3">
            {t.trails.map((x: any) => {
              const cand = x.edge_ids.filter((eid: string) => edges.find((e) => e.edge_id === eid)?.status === "candidate").length;
              const open = x.still_in_accounts.some((s: any) => !acct(s.account_id)?.has_statement);
              return (
                <button key={x.victim_utr} className={`trail ${trailSel === x.victim_utr ? "on" : ""}`} onClick={() => setTrailSel(trailSel === x.victim_utr ? null : x.victim_utr)}>
                  <div><strong>Trail {x.victim_id}</strong> · {cand ? `${cand} link to confirm` : open ? "open end" : "all facts"}</div>
                  <div className="faint" style={{ fontSize: 12 }}>Victim → {short(x.first_beneficiary)} · {inrShort(x.amount)} · located {x.traced_pct}%</div>
                  <div className="faint" style={{ fontSize: 12 }}>{x.exits.map((e: any) => `${EXIT[e.type] ?? e.type} ${inrShort(e.amount)}`).join(" · ") || (open ? "statement missing" : "—")}</div>
                </button>
              );
            })}
          </div>
          {view === "graph" ? (
            <div className="card" style={{ padding: 10 }}>
              <div className="acts" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                <div className="layer">Layers: {LAYERS.map(([k, l]) => <button key={k} className={`tog ${layers.includes(k) ? "on" : ""}`} onClick={() => toggle(k)}>{l}</button>)}</div>
                <div className="legend"><span><i />fact</span><span><i className="d" />inference</span><span>fill = band</span><span>◆ recurrence</span></div>
              </div>
              <Graph data={g} selected={sel?.data?.id} hideAfter={hideAfter} highlight={trail ? trail.edge_ids : null} onSelect={(kind, data) => setSel({ kind, data })} />
              <div className="acts" style={{ marginTop: 8 }}>
                <button className="btn sm" onClick={() => setReplay(replay === null ? 0 : null)}>{replay === null ? "▶ Replay" : "■ Stop"}</button>
                {replay !== null && <>
                  <input type="range" min={0} max={times.length - 1} value={replay} onChange={(e) => setReplay(Number(e.target.value))} style={{ flex: 1 }} aria-label="Replay time" />
                  <span className="mono" style={{ fontSize: 12 }}>{ist(times[replay])}</span>
                </>}
                {replay === null && <span className="faint" style={{ fontSize: 12 }}>{ist(times[0])} → {ist(times.at(-1))}</span>}
              </div>
            </div>
          ) : (
            <div className="card scroll">
              <table>
                <thead><tr><th>Hop</th><th>From</th><th>To</th><th className="num">₹</th><th>Channel · UTR</th><th>Time (IST / UTC)</th><th>Match</th><th>Evidence</th></tr></thead>
                <tbody>{[...edges].sort((a, b) => a.hop_level - b.hop_level || a.ts_utc.localeCompare(b.ts_utc)).map((e) => (
                  <tr key={e.edge_id} className={`click ${selEdge?.edge_id === e.edge_id ? "sel" : ""}`} onClick={() => setSel({ kind: "edge", data: { id: e.edge_id } })}>
                    <td>{e.hop_level}</td><td>{name(e.from)}</td><td>{name(e.to)}</td><td className="num">{inr(e.amount)}</td>
                    <td>{e.channel}<div className="mono faint" style={{ fontSize: 11.5 }}>{e.utr ?? "—"}</div></td>
                    <td>{ist(e.ts_utc)}<div className="faint" style={{ fontSize: 11.5 }}>{utcShort(e.ts_utc)}</div></td>
                    <td>{e.status === "fact" ? <span className="chip ok">{e.officer_decision ? "officer-confirmed" : e.match_type.replace(/_/g, " ")}</span> : <span className="chip inf">{e.match_type.replace(/_/g, " ")} · p {e.p_link}</span>}</td>
                    <td><RowsButton caseId={id} ids={[e.debit_txn_id, e.credit_txn_id].filter(Boolean)} label="rows" /></td>
                  </tr>))}</tbody>
              </table>
            </div>
          )}
        </div>
        <div className="stackv">
          {selEdge ? <EdgePanel e={selEdge} txn={txn} name={name} caseId={id} onDecide={(d) => setDecide({ edge: selEdge, decision: d })} onRequest={() => nav(`/cases/${id}/requests`)} />
            : selGroup ? <GroupPanel g={selGroup} edges={edges.filter((e) => selGroup.edge_ids.includes(e.edge_id))} name={name} caseId={id} onPick={(eid) => setSel({ kind: "edge", data: { id: eid } })} />
            : sel?.kind === "node" ? <NodePanel n={sel.data} caseId={id} risk={t.risk} onOpen={() => sel.data.kind === "account" ? nav(`/cases/${id}/risk/${sel.data.id}`) : sel.data.entity_id && drawer({ kind: "entity", caseId: id, entityId: sel.data.entity_id })} />
            : selRel ? <div className={`card ${selRel.dashed ? "inf" : ""}`}><h3>{selRel.label}</h3><div className="kv"><span>Status</span><span>{selRel.status}</span><span>Confidence</span><span>{selRel.confidence}</span><span>Evidence</span><span>{(selRel.evidence ?? []).map((p: any) => `${p.file_name} L${p.line}`).join(", ") || "none (inference)"}</span></div></div>
            : <div className="card"><h3>Selected link</h3><div className="mute">Click a link or an account in the graph.</div></div>}
          <div className="card">
            <h3>Awaiting your confirmation <span className="badge">{candidates.length}</span></h3>
            {candidates.length ? candidates.map((e) => (
              <div key={e.edge_id} className="inference" style={{ marginBottom: 8 }}>
                <div className="lbl">Inference · kept out of the trail until confirmed</div>
                <div><strong>{name(e.from)} → {name(e.to)}</strong> · {inr(e.amount)}</div>
                <div className="mute" style={{ fontSize: 12.5 }}>{e.match_type === "matched_amount_time" ? `Same amount, credit ${lagText(txn(e.debit_txn_id), txn(e.credit_txn_id))} after debit, no shared UTR.` : "Counterparty named in the narration; the other side's statement is missing."} p(link) {e.p_link}</div>
                <div className="acts" style={{ marginTop: 6 }}>
                  <button className="btn sm" onClick={() => setSel({ kind: "edge", data: { id: e.edge_id } })}>Compare rows</button>
                  <button className="btn sm pri" onClick={() => setDecide({ edge: e, decision: "confirm" })}>Confirm against rows</button>
                  <button className="btn sm" onClick={() => setDecide({ edge: e, decision: "reject" })}>Reject</button>
                </div>
              </div>)) : <div className="mute">No candidate links.</div>}
          </div>
        </div>
      </div>
      {decide && <DecideModal decide={decide} txn={txn} onClose={() => setDecide(null)} onSubmit={doDecide} caseId={id} />}
    </>
  );
}

function lagText(a: any, b: any) {
  if (!a?.ts_utc || !b?.ts_utc) return "?";
  const m = Math.round((Date.parse(b.ts_utc) - Date.parse(a.ts_utc)) / 60000);
  return m < 120 ? `${m} min` : `${Math.round(m / 60)} h`;
}

function EdgePanel({ e, txn, name, caseId, onDecide, onRequest }: { e: any; txn: (id: string | null) => any; name: (ep: any) => string; caseId: string; onDecide: (d: "confirm" | "reject") => void; onRequest: () => void }) {
  const d = txn(e.debit_txn_id), c = txn(e.credit_txn_id);
  return (
    <div className={`card ${e.status === "fact" ? "sel" : "inf"}`}>
      <h3>Selected link · hop {e.hop_level} {e.status === "fact" ? <span className="chip ok">fact</span> : <span className="chip inf">inference</span>}</h3>
      <div style={{ marginBottom: 6 }}><strong>{name(e.from)} → {name(e.to)}</strong></div>
      <div className="kv" style={{ fontSize: 13 }}>
        <span>Amount</span><span>{inr(e.amount, 2)} · {e.channel}</span>
        <span>UTR</span><span className="mono">{e.utr ?? "—"}</span>
        <span>Debit</span><span>{d ? <>{d.ts_local.slice(5, 19).replace("T", " ")} IST<div className="mono faint" style={{ fontSize: 11.5 }}>{d.source_file}{d.page ? ` · p${d.page}` : ""} · L{d.line}</div></> : "no statement on file"}</span>
        <span>Credit</span><span>{c ? <>{c.ts_local.slice(5, 19).replace("T", " ")} IST<div className="mono faint" style={{ fontSize: 11.5 }}>{c.source_file}{c.page ? ` · p${c.page}` : ""} · L{c.line}</div></> : e.to.exit_type ? `exit: ${e.to.exit_type.replace(/_/g, " ")}` : "no statement on file"}</span>
        <span>Match</span><span>{e.match_type.replace(/_/g, " ")} → {e.status}{e.officer_decision ? ` (officer ${e.officer_decision})` : ""} · p {e.p_link}</span>
        <span>Origin (FIFO)</span><span>{e.origin_breakdown.map((o: any) => `${o.victim_utr.slice(-4)}: ${inrShort(o.amount)}`).join(" · ")}<div className="faint" style={{ fontSize: 11.5 }}>pro-rata {inrShort(e.prorata_amount)}</div></span>
        <span>Hashes</span><span>{[d, c].filter(Boolean).map((x: any) => <span key={x.txn_id} className="mono" style={{ fontSize: 11.5 }}>{x.sha256.slice(0, 6)}… </span>)}{(d || c) ? <span className="chip ok">sealed</span> : null}</span>
      </div>
      <div className="acts" style={{ marginTop: 10 }}>
        <RowsButton caseId={caseId} ids={[e.debit_txn_id, e.credit_txn_id].filter(Boolean)} label="Open source rows" title="Both source rows" />
        {e.status === "candidate" && <><button className="btn sm pri" onClick={() => onDecide("confirm")}>Confirm</button><button className="btn sm" onClick={() => onDecide("reject")}>Reject</button></>}
        {e.status === "fact" && e.officer_decision && <button className="btn sm" onClick={() => onDecide("reject")}>Reject</button>}
        <button className="btn sm" onClick={onRequest}>Request to bank</button>
      </div>
    </div>
  );
}

function GroupPanel({ g, edges, name, caseId, onPick }: { g: any; edges: any[]; name: (ep: any) => string; caseId: string; onPick: (edgeId: string) => void }) {
  const sorted = [...edges].sort((a, b) => a.ts_utc.localeCompare(b.ts_utc));
  return (
    <div className="card sel">
      <h3>{edges.length} transfers · {inr(g.amount)} <span className="chip ok">facts</span></h3>
      {edges[0] && <div style={{ marginBottom: 6 }}><strong>{name(edges[0].from)} → {name(edges[0].to)}</strong></div>}
      <div className="scroll" style={{ maxHeight: 320 }}><table>
        <thead><tr><th>Time (IST)</th><th className="num">₹</th><th>UTR</th></tr></thead>
        <tbody>{sorted.map((e) => <tr key={e.edge_id} className="click" onClick={() => onPick(e.edge_id)}><td>{ist(e.ts_utc)}</td><td className="num">{inr(e.amount)}</td><td className="mono" style={{ fontSize: 11.5 }}>{e.utr ?? "—"}</td></tr>)}</tbody>
      </table></div>
      <div className="acts" style={{ marginTop: 10 }}><RowsButton caseId={caseId} ids={sorted.flatMap((e) => [e.debit_txn_id, e.credit_txn_id]).filter(Boolean)} label="Open all source rows" title="Source rows" /></div>
    </div>
  );
}

function NodePanel({ n, caseId, risk, onOpen }: { n: any; caseId: string; risk: any[]; onOpen: () => void }) {
  const r = risk.find((x) => x.account_id === n.id);
  return (
    <div className="card sel">
      <h3>{n.label} <span className="faint">{n.kind}</span> {n.kind === "account" && <Band band={n.band} source={r?.band_source} />}</h3>
      <div className="kv" style={{ fontSize: 13 }}>
        {n.sub && <><span>Detail</span><span>{n.sub}</span></>}
        {n.holder && <><span>Holder</span><span>{n.holder}</span></>}
        {n.kind === "account" && <><span>Statement</span><span>{n.has_statement ? "on file" : "missing — request it"}</span></>}
        {n.recurrence && <><span>Recurrence</span><span>{n.recurrence} across unit cases</span></>}
        {n.intermediary && <><span>Intermediary</span><span>{n.intermediary} (excluded from recurrence)</span></>}
        {n.indicative && <><span>Note</span><span>indicative</span></>}
      </div>
      <div className="acts" style={{ marginTop: 10 }}>
        <button className="btn sm" onClick={onOpen}>{n.kind === "account" ? "Open risk profile" : "Open entity"}</button>
        {n.kind === "account" && <Link className="btn sm" to={`/cases/${caseId}/council?account=${n.id}`}>AI second opinion</Link>}
      </div>
    </div>
  );
}

function DecideModal({ decide, txn, onClose, onSubmit, caseId }: { decide: { edge: any; decision: "confirm" | "reject" }; txn: (id: string | null) => any; onClose: () => void; onSubmit: (reason: string) => void; caseId: string }) {
  const [reason, setReason] = useState(decide.decision === "confirm" ? "Checked both source rows: same amount and counterparty, credit minutes after debit" : "");
  const e = decide.edge;
  return (
    <Modal title={decide.decision === "confirm" ? "Confirm link against source rows" : "Reject link"} onClose={onClose}>
      <p className="mute" style={{ marginTop: 0 }}>{decide.decision === "confirm" ? "A confirmed link becomes a fact and enters the trail and the court report. Check both rows first." : "A rejected link is dropped from the trail. The decision is logged."}</p>
      <div className="g g2" style={{ marginBottom: 10 }}>
        {[e.debit_txn_id, e.credit_txn_id].map((tid: string | null, i: number) => { const t = txn(tid); return <div key={i} className="card" style={{ padding: 9, fontSize: 12.5 }}><strong>{i ? "Credit" : "Debit"}</strong>{t ? <><div>{inr(t.amount, 2)} · {t.ts_local.slice(5, 19).replace("T", " ")} IST</div><div className="mono faint">{t.source_file} L{t.line}</div><div className="mono" style={{ fontSize: 11 }}>{t.narration_raw.slice(0, 60)}</div></> : <div className="faint">no row</div>}</div>; })}
      </div>
      <RowsButton caseId={caseId} ids={[e.debit_txn_id, e.credit_txn_id].filter(Boolean)} label="Open both source rows" />
      <label style={{ display: "block", marginTop: 10 }}>Reason (logged)<textarea value={reason} onChange={(x) => setReason(x.target.value)} /></label>
      <div className="acts" style={{ marginTop: 10 }}><button className="btn pri" disabled={!reason.trim()} onClick={() => onSubmit(reason)}>{decide.decision === "confirm" ? "Confirm — make it a fact" : "Reject link"}</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </Modal>
  );
}
