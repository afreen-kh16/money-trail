// S02 Case overview: complaint summary, victims, victim UTRs, totals traced, status.
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api, inr, inrShort, ist, short, utcShort } from "../api/client";
import { Band, Empty, Head, Spin } from "../components/ui";
import { useCaseId } from "../components/Shell";

export default function CaseOverview() {
  const id = useCaseId();
  const { data: c, error } = useQuery({ queryKey: ["case", id], queryFn: () => api(`/cases/${id}`) });
  const { data: runs } = useQuery({ queryKey: ["runs", id], queryFn: () => api<any[]>(`/cases/${id}/runs`) });
  if (error) return <div className="banner bad">{(error as Error).message}</div>;
  if (!c) return <Spin />;
  const located = c.trails.reduce((s: number, t: any) => s + (t.amount * t.traced_pct) / 100, 0);
  return (
    <>
      <Head crumb={<><Link to="/">Dashboard</Link> › Case</>} title={c.case_no} sub={`${c.title} · ${c.owner_name}`}>
        <Link className="btn" to={`/cases/${id}/evidence`}>Evidence</Link>
        <Link className="btn pri" to={`/cases/${id}/trail`}>Money trail</Link>
      </Head>
      {c.access === "grant" && <div className="banner acc">You see this case under a time-limited access grant (expires {c.grant?.expires_at?.slice(0, 10)}). Identifiers are masked. This view is logged.</div>}
      <div className="g g4" style={{ marginBottom: 14 }}>
        <div className="tile"><div className="l">Victim loss</div><div className="v">{c.loss ? inrShort(c.loss) : "—"}</div><div className="s">{c.victims.length} victims</div></div>
        <div className="tile"><div className="l">Located (facts only)</div><div className="v">{c.loss ? `${Math.round((located / c.loss) * 100)}%` : "—"}</div><div className="s">{inrShort(Math.round(located))} in accounts or at an exit</div></div>
        <div className="tile"><div className="l">Trail</div><div className="v">{c.hops || "—"}</div><div className="s">hops · {c.candidates} link(s) to confirm</div></div>
        <div className="tile"><div className="l">Top risk</div><div className="v" style={{ fontSize: 22, paddingTop: 6 }}>{c.top_band ? <Band band={c.top_band} /> : "—"}</div><div className="s">Next: {c.next_action}</div></div>
      </div>
      <div className="g g21">
        <div className="stackv">
          <div className="card">
            <h3>Complaint</h3>
            {c.complaint ? <>
              <p style={{ marginTop: 0 }}>{c.complaint.summary}</p>
              <div className="faint" style={{ fontSize: 12 }}>Suspect identifiers reported</div>
              <div className="steps" style={{ marginTop: 4 }}>{c.complaint.indicators.map((i: any) => <span key={i.value} className="st" title={i.context}>{i.type}: <span className="mono">{i.value}</span></span>)}</div>
            </> : <Empty>No complaint ingested yet. Upload the NCRP complaint so trails can start from the victim UTRs.</Empty>}
          </div>
          <div className="card">
            <h3>Victims and their UTRs</h3>
            <div className="scroll"><table>
              <thead><tr><th>Victim</th><th>Ack. no.</th><th>UTR</th><th>Time</th><th className="num">Amount</th><th className="num">Located</th></tr></thead>
              <tbody>{c.victims.flatMap((v: any) => v.utrs.map((u: any) => {
                const t = c.trails.find((x: any) => (x.victim_utrs ?? [x.victim_utr]).includes(u.utr));
                return (<tr key={u.utr}><td>{v.victim_id} · {v.name}</td><td className="mono">{v.ack_no}</td><td><Link className="mono" to={`/cases/${id}/trail?utr=${u.utr}`}>{u.utr}</Link></td><td>{ist(u.ts_utc)}<div className="faint" style={{ fontSize: 12 }}>{utcShort(u.ts_utc)}</div></td><td className="num">{inr(u.amount)}</td><td className="num">{t ? `${t.traced_pct}%` : "—"}{t?.ncrp_reconciliation ? <div className="faint" style={{ fontSize: 12 }}>NCRP diff {inr(t.ncrp_reconciliation.diff)}</div> : null}</td></tr>);
              }))}</tbody>
            </table></div>
          </div>
        </div>
        <div className="stackv">
          <div className="card">
            <h3>People on this case</h3>
            {c.members.map((m: any) => <div key={m.user_id}>{m.name} <span className="faint">· {m.member_role}</span></div>)}
          </div>
          <div className="card">
            <h3>Review flags <span className="r">never change a band</span></h3>
            {c.flags.length ? c.flags.map((f: any) => <div key={f.id} style={{ marginBottom: 6 }}><Link to={`/cases/${id}/risk/${f.target}`}>{short(f.target)}</Link> · {f.reason} <span className="chip inf">{f.source}</span></div>) : <div className="mute">None.</div>}
          </div>
          <div className="card">
            <h3>Runs <span className="r">reproducible: inputs, overrides and versions stored</span></h3>
            {(runs ?? []).filter((r) => r.kind === "analyze").slice(0, 6).map((r) => <div key={r.id} style={{ fontSize: 13, marginBottom: 4 }}><span className="mono">{r.id.slice(-8)}</span> · {r.status} · {r.trigger}<div className="faint" style={{ fontSize: 12 }}>{r.engine_version} · contract {r.contract_version} · {r.case_memory_version}</div></div>)}
          </div>
        </div>
      </div>
    </>
  );
}
