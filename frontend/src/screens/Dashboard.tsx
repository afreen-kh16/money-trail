// S01 Unit dashboard: what needs my action now, across my cases.
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api, inr, inrShort } from "../api/client";
import { Band, Empty, Head, Modal, Spin, useToast } from "../components/ui";
import { useMe } from "../components/Shell";

export default function Dashboard() {
  const { data: me } = useMe();
  const { data, isLoading } = useQuery({ queryKey: ["dashboard"], queryFn: () => api("/dashboard"), refetchInterval: 20000 });
  const [newCase, setNewCase] = useState(false);
  const nav = useNavigate();
  if (isLoading || !data) return <Spin />;
  const t = data.tiles;
  const hello = new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 17 ? "Good afternoon" : "Good evening";
  const canCase = me?.role === "io" || me?.role === "supervisor";
  return (
    <>
      <Head crumb={`${me?.unit ?? ""} · ${new Date().toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" })}`} title={`${hello}, ${me?.name ?? ""}`}>
        {canCase && <button className="btn pri" onClick={() => setNewCase(true)}>New case</button>}
      </Head>
      {(me?.role === "administrator" || me?.role === "auditor") && <div className="banner">{me.role === "administrator" ? "Administrators manage users and the system; case data is not visible to this role." : "Auditors see the audit log only."} <Link to={me.role === "auditor" ? "/audit" : "/system"}>Open {me.role === "auditor" ? "audit log" : "system"}</Link></div>}
      <div className="g g4" style={{ marginBottom: 14 }}>
        <Link className="tile" to={data.cases[0] ? `/cases/${data.cases[0].id}` : "/"}><div className="l">My open cases</div><div className="v">{t.open_cases}</div><div className="s">{t.untraced} with an untraced hop</div></Link>
        <Link className="tile" to={data.cases.find((c: any) => c.files_needing_mapping)?.next_link ?? "/"}><div className="l">Files needing mapping</div><div className="v">{t.files_needing_mapping}</div><div className="s">{t.failed_rows} rows failed the balance check</div></Link>
        <Link className="tile" to={data.cases[0] ? `/cases/${data.cases[0].id}/requests` : "/"}><div className="l">Requests awaiting reply</div><div className="v">{t.requests_awaiting}</div><div className="s">{t.requests_overdue} overdue</div></Link>
        <Link className={`tile ${data.alerts.some((a: any) => a.status === "new") ? "acc" : ""}`} to="/crosscase"><div className="l">Cross-case alerts</div><div className="v">{data.alerts.length}</div><div className="s">{data.alerts.filter((a: any) => a.status === "new").length} new · {data.alerts.filter((a: any) => a.entity_type === "account").length} shared account(s)</div></Link>
      </div>
      <div className="g g21">
        <div className="card">
          <h3>My cases <span className="r">sorted by next action</span></h3>
          {data.cases.length ? (
            <div className="scroll"><table>
              <thead><tr><th>Case</th><th>Fraud type</th><th className="num">Victim loss</th><th>Trail</th><th>Top risk</th><th>Next action</th></tr></thead>
              <tbody>{data.cases.map((c: any) => (
                <tr key={c.id} className="click" onClick={() => nav(c.next_link)}>
                  <td><Link to={`/cases/${c.id}`} onClick={(e) => e.stopPropagation()}>…/{c.case_no.split("/").pop()}</Link><div className="faint" style={{ fontSize: 12 }}>{c.owner_name}</div></td>
                  <td>{c.fraud_type}</td><td className="num">{c.loss ? inrShort(c.loss) : "—"}</td>
                  <td>{c.hops ? `${c.hops} hops${c.candidates ? ` · ${c.candidates} open` : ""}` : c.files ? "Processing" : "Not started"}</td>
                  <td>{c.top_band ? <Band band={c.top_band} /> : "—"}</td>
                  <td>{c.next_action}</td>
                </tr>))}</tbody>
            </table></div>
          ) : <Empty>No cases yet. Create a case, then upload its bank statements, complaint and NCRP exports on the Evidence page.</Empty>}
        </div>
        <div className="stackv">
          <div className="card">
            <h3>Alerts <span className="r">{data.alerts.length + data.replies.length}</span></h3>
            {data.alerts.slice(0, 4).map((a: any) => <Link key={a.alert_id} to={`/crosscase/${a.alert_id}`} className={`alertitem ${a.status === "new" ? "acc" : ""}`}><strong>Cross-case</strong><div>{a.entity_display} appears in {a.cases.length} unit cases</div><div className="faint" style={{ fontSize: 12 }}>recurrence {a.recurrence}</div></Link>)}
            {data.replies.map((r: any) => <Link key={r.id} to={`/cases/${r.case_id}/requests`} className="alertitem"><strong>Reply</strong><div>{r.org} replied · {r.rows ?? "?"} rows ready to attach</div><div className="faint" style={{ fontSize: 12 }}>{r.case_no}</div></Link>)}
            {data.cases.filter((c: any) => c.files_needing_mapping).map((c: any) => <Link key={c.id} to={c.next_link} className="alertitem"><strong>Mapping</strong><div>{c.next_action}</div><div className="faint" style={{ fontSize: 12 }}>{c.failed_rows} rows failed the balance check</div></Link>)}
            {!data.alerts.length && !data.replies.length && <div className="mute">Nothing waiting.</div>}
          </div>
          <div className="card">
            <h3>Ingestion queue <span className="r">processing continues in the background</span></h3>
            {data.queue.length ? data.queue.map((f: any) => <div key={f.id} style={{ marginBottom: 6 }}><span className="mono">{f.label}</span> · {f.source} · {f.original_name}<div className="faint" style={{ fontSize: 12 }}>{f.stage_detail ?? f.stage}</div></div>) : <div className="mute">Idle.</div>}
          </div>
          <div className="card">
            <h3>Lookup gateway</h3>
            <div className="kv"><span>Mode</span><span>{data.gateway.mode}</span><span>Today</span><span>{data.gateway.lookups_today} lookups · {data.gateway.cache_pct ?? 0}% from cache</span></div>
          </div>
        </div>
      </div>
      {newCase && <NewCase onClose={() => setNewCase(false)} />}
    </>
  );
}

function NewCase({ onClose }: { onClose: () => void }) {
  const [f, setF] = useState({ title: "", fraud_type: 'UPI "refund" fraud', case_no: "", summary: "" });
  const nav = useNavigate();
  const toast = useToast();
  const save = async () => {
    try { const c = await api("/cases", { body: f }); onClose(); nav(`/cases/${c.id}/evidence`); } catch (e: any) { toast(e.message); }
  };
  return (
    <Modal title="New case" onClose={onClose}>
      <div className="stackv">
        <label>Title<input className="inp" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
        <label>Fraud type<select value={f.fraud_type} onChange={(e) => setF({ ...f, fraud_type: e.target.value })}>{['UPI "refund" fraud', "Investment app", "KYC update", "Courier parcel", "Job task scam", "Other"].map((x) => <option key={x}>{x}</option>)}</select></label>
        <label>Case number (optional)<input className="inp" placeholder="DS/CYB/2026/…" value={f.case_no} onChange={(e) => setF({ ...f, case_no: e.target.value })} /></label>
        <div className="acts"><button className="btn pri" disabled={!f.title} onClick={save}>Create and add evidence</button><button className="btn" onClick={onClose}>Cancel</button></div>
      </div>
    </Modal>
  );
}
void inr;
