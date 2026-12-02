// S11 Cross-case alert: both case maps side by side, bridged by the shared entity; shared-entity table; recurrence register.
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ago } from "../api/client";
import Graph from "../components/Graph";
import { Empty, Head, Modal, Spin, useToast } from "../components/ui";
import { useMe } from "../components/Shell";

export default function CrossCase() {
  const { alertId } = useParams();
  const nav = useNavigate();
  const { data: me } = useMe();
  const { data: list } = useQuery({ queryKey: ["crosscase"], queryFn: () => api("/crosscase/alerts") });
  if (!list) return <Spin />;
  const id = alertId ?? list.alerts[0]?.alert_id;
  return (
    <>
      <Head crumb="Cross-case" title="Cross-case alerts" sub="unit case memory · exact match only" />
      {me?.role === "r4c_analyst" && list.access_requests.length > 0 && <AccessRequests reqs={list.access_requests} />}
      <div className="g glist">
        <div className="card">
          <h3>Alerts <span className="r">{list.alerts.length}</span></h3>
          {list.alerts.map((a: any) => <button key={a.alert_id} className={`alertitem ${a.alert_id === id ? "acc" : ""}`} onClick={() => nav(`/crosscase/${a.alert_id}`)}><strong>{a.entity_display ?? a.entity_type}</strong><div className="faint" style={{ fontSize: 12 }}>{a.entity_type} · {a.cases.length} cases · recurrence {a.recurrence} · {a.status}</div></button>)}
          {!list.alerts.length && <div className="mute">No cross-case alerts.</div>}
        </div>
        <div>{id ? <AlertView id={id} /> : <Empty>Alerts are raised silently in the background when a file or identifier is added.</Empty>}</div>
      </div>
    </>
  );
}

function AlertView({ id }: { id: string }) {
  const { data: me } = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const { data, error } = useQuery({ queryKey: ["crosscase", id], queryFn: () => api(`/crosscase/alerts/${id}`) });
  const [dismiss, setDismiss] = useState(false);
  const [reason, setReason] = useState("");
  if (error) return <div className="banner bad">{(error as Error).message}</div>;
  if (!data) return <Spin />;
  const a = data.alert;
  const hidden = a.cases.filter((c: any) => !c.visible);
  const mine = a.cases.find((c: any) => c.access === "own");
  const requestAccess = async () => { try { await api(`/crosscase/alerts/${id}/request-access`, { body: { reason: `Shared ${a.entity_type} ${a.entity_display}` } }); toast("Access requested from the R4C analyst"); } catch (e: any) { toast(e.message); } };
  const link = async () => { try { await api("/crosscase/link", { body: { alert_id: id } }); toast("Cases linked; both IOs granted access for 30 days"); qc.invalidateQueries(); } catch (e: any) { toast(e.message); } };
  return (
    <div className="stackv">
      <div className="head" style={{ marginBottom: 0 }}>
        <div><div className="crumb">Alert {a.alert_id} · raised {ago(a.created_utc)}</div><h2 style={{ fontSize: 22, margin: 0 }}>One {a.entity_type}, {a.cases.length} cases</h2></div>
        <div className="acts">
          <button className="btn" onClick={() => setDismiss(true)}>Dismiss with reason</button>
          {(me?.role === "r4c_analyst" || me?.role === "supervisor") && <button className="btn pri" onClick={link}>Link cases</button>}
          {hidden.length > 0 && <button className="btn acc" onClick={requestAccess}>Request access</button>}
        </div>
      </div>
      {hidden.length > 0
        ? <div className="banner">{mine ? `You own ${mine.case_no}. ` : ""}The other case is visible only under an access grant. Without one you see "appears in another unit case".</div>
        : a.cases.some((c: any) => c.access === "grant") && <div className="banner acc">{mine ? `You own ${mine.case_no}. ` : ""}The other case is shown under an R4C access grant. Identifiers are masked. This view is logged.</div>}
      <div className="g" style={{ gridTemplateColumns: "minmax(0,1fr) 220px minmax(0,1fr)", alignItems: "stretch" }}>
        {[0, 1].map((i) => { const c = a.cases[i]; const m = data.maps[i]; return (
          <div key={i} className="card" style={{ order: i === 0 ? 0 : 2 }}>
            <h3>{c?.visible ? <>Case {c.case_no} <span className="r">{c.fraud_type} · {c.owner}</span></> : "Appears in another unit case"}</h3>
            {c?.visible && m ? <Graph data={m.graph} height={300} highlight={m.graph.nodes.filter((n: any) => n.data.entity_id === a.entity_id || a.entity_id.endsWith(n.data.id)).map((n: any) => n.data.id)} /> : <Empty>Hidden (need-to-know). Request access to see this case's map.</Empty>}
          </div>); })}
        <div className="card sel" style={{ order: 1, textAlign: "center", display: "flex", flexDirection: "column", justifyContent: "center" }}>
          <div className="faint" style={{ fontSize: 11, letterSpacing: ".06em" }}>SHARED ENTITY · EXACT MATCH</div>
          <div style={{ fontSize: 18, fontWeight: 650, margin: "6px 0" }}>{a.entity_display}</div>
          {a.cases.map((c: any, i: number) => <div key={i} style={{ fontSize: 12.5 }}>{c.visible ? `In ${c.case_no?.split("/").pop()}` : "In another case"}: {c.role ?? "—"} · w {c.role_weight}</div>)}
          <div style={{ marginTop: 8 }}>Recurrence score <strong>{a.recurrence}</strong></div>
          <div className="faint" style={{ fontSize: 12 }}>{a.cases.map((c: any) => c.role_weight).join(" + ")}</div>
        </div>
      </div>
      <div className="g g2">
        <div className="card">
          <h3>Everything else the cases share <span className="r">engine entities, exact match</span></h3>
          {data.shared.length ? <table><thead><tr><th>Entity</th><th>Type</th><th>Counted</th></tr></thead><tbody>{data.shared.map((s: any) => <tr key={s.entity_id}><td>{s.display}</td><td>{s.type}</td><td className={s.excluded ? "faint" : ""}>{s.why}{s.alert ? ` · ${s.alert}` : ""}</td></tr>)}</tbody></table> : <div className="mute">{hidden.length ? "Visible once both cases are accessible." : "Nothing else shared."}</div>}
        </div>
        <div className="card">
          <h3>Unit recurrence register <span className="r">role-weighted; intermediaries never counted</span></h3>
          <table><thead><tr><th>Entity</th><th className="num">Cases</th><th className="num">Score</th></tr></thead><tbody>{data.register.map((e: any) => <tr key={e.entity_id} className={e.excluded ? "faint" : ""}><td>{e.display}</td><td className="num">{e.cases}</td><td className="num">{e.excluded ? "excluded" : `${e.score} (${e.weights.join(" + ")})`}</td></tr>)}</tbody></table>
        </div>
      </div>
      {mine && <Link className="btn" to={`/cases/${mine.case_id}/trail`}>Open my case's trail</Link>}
      {dismiss && <Modal title="Dismiss alert" onClose={() => setDismiss(false)}><textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this not a meaningful link?" /><div className="acts" style={{ marginTop: 10 }}><button className="btn pri" disabled={!reason.trim()} onClick={async () => { await api(`/crosscase/alerts/${id}/dismiss`, { body: { reason } }); setDismiss(false); qc.invalidateQueries(); toast("Alert dismissed (logged)"); }}>Dismiss</button></div></Modal>}
    </div>
  );
}

function AccessRequests({ reqs }: { reqs: any[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const grant = async (r: any) => { try { const g = await api("/crosscase/grants", { body: { case_id: r.case_id, user_id: r.user_id, days: 7, reason: r.reason, alert_id: r.alert_id } }); toast(`Grant ${g.grant_id} until ${g.expires_at.slice(0, 10)}`); qc.invalidateQueries(); } catch (e: any) { toast(e.message); } };
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <h3>Access requests <span className="badge">{reqs.length}</span></h3>
      {reqs.map((r) => <div key={r.id} className="acts" style={{ marginBottom: 6 }}><span>{r.user_name} asks for {r.case_no} · alert {r.alert_id} · "{r.reason}"</span><button className="btn sm pri" onClick={() => grant(r)}>Grant 7 days</button></div>)}
    </div>
  );
}
