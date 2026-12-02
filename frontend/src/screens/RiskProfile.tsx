// S06 Account risk profile: fused band with each model's term, 11 indicators (score, raw, evidence rows),
// legitimacy, mule probability with top-3 SHAP reasons, anomaly, graph role and PPR, activity chart, AI second opinion.
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, inr, maskNo } from "../api/client";
import { Band, Empty, Head, Modal, RowsButton, Spin, useToast } from "../components/ui";

export default function RiskProfile() {
  const { id, aid } = useParams() as { id: string; aid: string };
  const nav = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["account", id, aid], queryFn: () => api(`/accounts/${aid}?case=${id}`) });
  const [review, setReview] = useState<null | "confirm_flag" | "dismiss">(null);
  const [reason, setReason] = useState("");
  if (!data) return <Spin />;
  const r = data.risk;
  if (!r) return <Empty>No risk profile for this account in the current run.</Empty>;
  const info = data.info ?? {};
  const triggered = r.indicators.filter((i: any) => i.score >= 0.5).length;
  const askCouncil = async () => {
    try { const d = await api(`/cases/${id}/council`, { body: { scope: { kind: "account", account_id: aid } } }); nav(`/cases/${id}/council?debate=${d.debate_id}`); }
    catch (e: any) { toast(e.message); nav(`/cases/${id}/council`); }
  };
  const submitReview = async () => {
    try { const x = await api(`/accounts/${aid}/review`, { body: { case_id: id, decision: review, reason } }); toast(x.note); setReview(null); setReason(""); qc.invalidateQueries({ queryKey: ["account", id, aid] }); } catch (e: any) { toast(e.message); }
  };
  return (
    <>
      <Head crumb={<><Link to={`/cases/${id}/risk`}>Risk</Link> › Ranked accounts</>} title={<>{maskNo(info.number)} · {info.bank} {r.is_victim ? <Band band="victim" /> : <Band band={r.final_band} source={r.band_source} />}</>}
        sub={r.is_victim ? "Complainant account" : `rules ${triggered} of ${r.indicators.length} indicators ≥ 0.5`}>
        {!r.is_victim && <><Link className="btn" to={`/cases/${id}/requests`}>Request KYC and logins</Link><button className="btn" onClick={() => setReview("dismiss")}>Dismiss with reason</button><button className="btn pri" onClick={() => setReview("confirm_flag")}>Confirm flag</button></>}
      </Head>
      <div className="banner">
        {info.holder} · {data.trails.length ? `on trail ${data.trails.join(", ")}` : "not on a victim trail"}{data.alerts.length ? ` · appears in ${data.alerts[0].cases.length} unit cases` : ""}{data.clusters.length ? ` · member of sleeper cluster ${data.clusters.map((c: any) => c.cluster_id).join(", ")}` : ""}
        {data.reviews[0] && <span className="chip acc">Officer: {data.reviews[0].decision.replace("_", " ")} — {data.reviews[0].reason}</span>}
      </div>
      {r.is_victim ? <Empty>{r.band_reason}</Empty> : (
        <div className="g g21">
          <div className="stackv">
            <div className="card">
              <h3>Band <span className="r">{r.band_source === "fusion" ? "M10 fusion" : "rules only (fallback to R′)"}</span></h3>
              <div style={{ marginBottom: 8 }}>{r.band_reason}</div>
              {r.fused && <div className="g g4">{Object.entries(r.fused.terms).map(([k, v]: any) => <div key={k}><div className="faint" style={{ fontSize: 12 }}>{k}</div><div className="meter"><i style={{ width: `${v * 100}%` }} /></div><div className="mono" style={{ fontSize: 12 }}>{(v * 100).toFixed(0)}% of P</div></div>)}</div>}
            </div>
            <div className="card scroll">
              <h3>Rule indicators, always on <span className="r">M5 · 11 ramp indicators · weighted noisy-OR</span></h3>
              <table>
                <thead><tr><th>Indicator</th><th className="num">Measured</th><th>Ramp (0 → 1)</th><th className="num">Weight</th><th style={{ width: 120 }}>Score</th><th>Evidence</th></tr></thead>
                <tbody>{r.indicators.map((i: any) => (
                  <tr key={i.id}>
                    <td>{i.label}<div className="faint" style={{ fontSize: 11.5 }}>{i.group}</div></td>
                    <td className="num">{i.raw} <span className="faint">{i.unit}</span></td>
                    <td className="mono" style={{ fontSize: 12 }}>{i.lo} → {i.hi}</td>
                    <td className="num">{i.weight}</td>
                    <td><div className="meter"><i style={{ width: `${i.score * 100}%` }} /></div><span className="mono" style={{ fontSize: 11.5 }}>{i.score.toFixed(2)}{i.score >= 0.5 ? " triggered" : ""}</span></td>
                    <td><RowsButton caseId={id} ids={i.evidence_txn_ids} title={i.label} /></td>
                  </tr>))}</tbody>
              </table>
              <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>Rule score R′ = {r.rule_score.toFixed(3)} after the look-alike dampener (γ = 0.5 × L {r.legitimacy.L}).</div>
            </div>
            <div className="card">
              <h3>Activity <span className="r">{data.txns.length} transactions in the current run</span></h3>
              <Activity txns={data.txns} />
            </div>
          </div>
          <div className="stackv">
            <div className="card">
              <h3>ML layer <span className="r">{r.ml ? `${r.ml.model} · M6` : "unavailable"}</span></h3>
              {r.ml ? <>
                <div style={{ fontSize: 30, fontWeight: 650 }}>{r.ml.p_mule.toFixed(2)} <small className="mute" style={{ fontSize: 13 }}>mule probability</small></div>
                <div className="faint" style={{ fontSize: 12, margin: "4px 0" }}>What pushed the score, in plain words (top three SHAP)</div>
                {r.ml.reasons.map((x: any) => <div key={x.feature} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}><span style={{ flex: 1 }}>{x.shap >= 0 ? "▲" : "▼"} {x.text}</span><RowsButton caseId={id} ids={x.evidence_txn_ids} label="rows" /></div>)}
              </> : <div className="mute">No ML term for this run: the band uses the rules only.</div>}
              {r.anomaly && <div className="kv" style={{ marginTop: 8 }}><span>Anomaly (M7)</span><span>{r.anomaly.score.toFixed(2)} · z {r.anomaly.z}</span></div>}
              {r.graph && <div className="kv" style={{ marginTop: 4 }}><span>Graph (M8)</span><span>PPR {r.graph.ppr}{r.graph.ppr_z != null ? ` · z ${r.graph.ppr_z}` : ""}{r.graph.roles ? ` · role ${Object.entries(r.graph.roles).sort((a: any, b: any) => b[1] - a[1])[0]?.[0]}` : ""}</span></div>}
              {r.taint_share !== null && <div className="kv" style={{ marginTop: 4 }}><span>Taint share (M4)</span><span>{(r.taint_share * 100).toFixed(0)}% of inflow traced to victims</span></div>}
            </div>
            <div className="card">
              <h3>Look-alike guard <span className="r">legitimacy L = {r.legitimacy.L}</span></h3>
              {Object.entries(r.legitimacy.components).map(([k, v]: any) => <div key={k} style={{ display: "flex", justifyContent: "space-between" }}><span>{({ coverage: "Statement coverage (months of normal activity)", business_hours_share: "Share of activity in business hours", retention: "Money kept in the account (not passed on)", cp_tenure: "Long-standing counterparties", salary_regular: "Regular monthly salary credit", merchant_settlement: "Merchant settlement narration", aggregator_nodal: "Known payment aggregator or nodal account", business_current: "Business current-account pattern" } as any)[k] ?? k}</span><span className={v >= 0.5 ? "" : "faint"}>{v >= 0.5 ? `Found (${v})` : v > 0 ? `weak (${v})` : "Not found"}</span></div>)}
            </div>
            <div className="card">
              <h3>AI second opinion</h3>
              <p className="mute" style={{ marginTop: 0, fontSize: 13 }}>Convene the AI Council on this account. It argues both sides and may propose actions; it can never change the band.</p>
              <button className="btn" onClick={askCouncil}>Ask the AI Council</button>
            </div>
            {data.flags.length > 0 && <div className="card"><h3>Review flags</h3>{data.flags.map((f: any) => <div key={f.id}>{f.reason} <span className="chip inf">{f.source}</span></div>)}</div>}
          </div>
        </div>
      )}
      {review && <Modal title={review === "confirm_flag" ? "Confirm flag" : "Dismiss with reason"} onClose={() => setReview(null)}>
        <p className="mute" style={{ marginTop: 0 }}>Your review is recorded and audited. It never changes the engine's band.</p>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason" />
        <div className="acts" style={{ marginTop: 10 }}><button className="btn pri" disabled={!reason.trim()} onClick={submitReview}>Save</button><button className="btn" onClick={() => setReview(null)}>Cancel</button></div>
      </Modal>}
    </>
  );
}

function Activity({ txns }: { txns: any[] }) {
  if (!txns.length) return <div className="mute">No rows.</div>;
  const days = new Map<string, { cr: number; dr: number }>();
  for (const t of txns) { const d = t.ts_local.slice(0, 10); const x = days.get(d) ?? { cr: 0, dr: 0 }; t.direction === "CR" ? (x.cr += t.amount) : (x.dr += t.amount); days.set(d, x); }
  const keys = [...days.keys()].sort();
  const first = Date.parse(keys[0]), last = Date.parse(keys.at(-1)!);
  const span = Math.max(1, (last - first) / 86400000);
  const max = Math.max(...[...days.values()].map((v) => Math.max(v.cr, v.dr)));
  const W = 640, H = 120;
  return (
    <svg viewBox={`0 0 ${W} ${H + 20}`} style={{ width: "100%", height: "auto" }} role="img" aria-label="Daily credits and debits">
      <line x1={0} x2={W} y1={H / 2} y2={H / 2} stroke="var(--line)" />
      {keys.map((k) => { const v = days.get(k)!; const x = ((Date.parse(k) - first) / 86400000 / span) * (W - 6) + 3; const hc = (v.cr / max) * (H / 2 - 4), hd = (v.dr / max) * (H / 2 - 4); return <g key={k}><title>{k}: +{inr(v.cr)} / −{inr(v.dr)}</title><rect x={x - 2} y={H / 2 - hc} width={4} height={hc} fill="var(--ink2)" /><rect x={x - 2} y={H / 2} width={4} height={hd} fill="var(--mute)" /></g>; })}
      <text x={0} y={H + 16} fontSize={11} fill="var(--mute)">{keys[0]}</text>
      <text x={W} y={H + 16} fontSize={11} fill="var(--mute)" textAnchor="end">{keys.at(-1)}</text>
      <text x={W} y={12} fontSize={11} fill="var(--mute)" textAnchor="end">credits ↑ · debits ↓</text>
    </svg>
  );
}
