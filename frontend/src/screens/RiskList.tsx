// S07 Risk list and sleeper clusters: all accounts by band (High, Medium, Watch, Low; Victim).
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api, maskNo, utcShort } from "../api/client";
import { Band, Empty, Head, Inference, Spin } from "../components/ui";
import { useCaseId } from "../components/Shell";

const ORDER = ["high", "medium", "watch", "low", null];

export default function RiskList() {
  const id = useCaseId();
  const nav = useNavigate();
  const { data } = useQuery({ queryKey: ["accounts", id], queryFn: () => api(`/cases/${id}/accounts`) });
  if (!data) return <Spin />;
  const rows = [...data.accounts].sort((a: any, b: any) => (a.is_victim ? 1 : 0) - (b.is_victim ? 1 : 0) || ORDER.indexOf(a.final_band) - ORDER.indexOf(b.final_band) || (b.fused?.p ?? b.rule_score) - (a.fused?.p ?? a.rule_score));
  const count = (b: string) => rows.filter((r: any) => r.final_band === b && !r.is_victim).length;
  const rulesOnly = rows.some((r: any) => r.band_source === "rules_only" && !r.is_victim);
  return (
    <>
      <Head crumb="Risk › Ranked accounts" title="Accounts by risk band" sub={`${count("high")} High · ${count("medium")} Medium · ${count("watch")} Watch · ${count("low")} Low`} />
      {rulesOnly && <div className="banner warn">Some bands come from the rules only (R′): a learned model is unavailable for this run.</div>}
      <div className="g g21">
        <div className="card scroll">
          {rows.length ? <table>
            <thead><tr><th>Account</th><th>Band</th><th className="num">Fused P</th><th className="num">Rules R′</th><th className="num">ML</th><th>Top reasons</th><th>Flags</th></tr></thead>
            <tbody>{rows.map((r: any) => {
              const top = [...r.indicators].sort((a: any, b: any) => b.score * b.weight - a.score * a.weight).filter((i: any) => i.score > 0).slice(0, 2);
              return (
                <tr key={r.account_id} className="click" onClick={() => nav(`/cases/${id}/risk/${r.account_id}`)}>
                  <td><strong>{maskNo(r.info?.number)}</strong> · {r.info?.bank}<div className="faint" style={{ fontSize: 12 }}>{r.info?.holder}</div></td>
                  <td>{r.is_victim ? <Band band="victim" /> : <Band band={r.final_band} source={r.band_source} />}</td>
                  <td className="num">{r.fused?.p != null ? r.fused.p.toFixed(2) : "—"}</td>
                  <td className="num">{r.is_victim ? "—" : r.rule_score.toFixed(2)}</td>
                  <td className="num">{r.ml ? r.ml.p_mule.toFixed(2) : "—"}</td>
                  <td style={{ fontSize: 12.5 }}>{r.is_victim ? <span className="faint">Complainant: kept out of mule banding</span> : top.map((i: any) => <div key={i.id}>{i.label}</div>)}{r.legitimacy?.L >= 0.5 && <div className="faint">Look-alike guard L {r.legitimacy.L}</div>}</td>
                  <td>{r.clusters.map((c: string) => <span key={c} className="chip inf">{c}</span>)}{r.flags.length ? <span className="chip warn">review</span> : null}{r.recurrence ? <span className="chip acc">◆ {r.recurrence}</span> : null}</td>
                </tr>);
            })}</tbody>
          </table> : <Empty>No accounts scored yet.</Empty>}
        </div>
        <div className="stackv">
          <div className="card">
            <h3>Sleeper clusters <span className="r">for officer review (M7)</span></h3>
            {data.clusters.length ? data.clusters.map((c: any) => (
              <Inference key={c.cluster_id} label="Model grouping — inference, for review">
                <div><strong>{c.cluster_id}</strong> · {c.account_ids.length} accounts · confidence {c.confidence}</div>
                <div className="steps" style={{ margin: "6px 0" }}>{c.account_ids.map((a: string) => { const r = rows.find((x: any) => x.account_id === a); return <button key={a} className="st" onClick={() => nav(`/cases/${id}/risk/${a}`)}>{maskNo(r?.info?.number) || a}</button>; })}</div>
                {c.wake_windows.map((w: any, i: number) => <div key={i} className="faint" style={{ fontSize: 12 }}>Woke {utcShort(w.from_utc)} → {utcShort(w.to_utc)}</div>)}
                <div style={{ fontSize: 12.5, marginTop: 4 }}>{c.shared_features.join(" · ")}</div>
                <div className="faint" style={{ fontSize: 12 }}>Shared counterparties: {c.shared_counterparties.join(", ")}</div>
              </Inference>)) : <div className="mute">No clusters.</div>}
          </div>
          <div className="card">
            <h3>How bands are set</h3>
            <div style={{ fontSize: 13 }} className="mute">M10 fuses the rule score R′ (11 ramp indicators, noisy-OR, look-alike dampener) with the mule classifier, anomaly and graph scores. High ≥ 0.80, Medium 0.50–0.80, Watch 0.25–0.50, Low below. If a model fails, the band falls back to R′ so the map still colours. The AI Council cannot change a band.</div>
          </div>
        </div>
      </div>
    </>
  );
}
