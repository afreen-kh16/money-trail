// AI Council: debate lanes per agent, streamed messages, Chair verdict, action cards with preview and
// Approve/Reject, history of approved/rejected actions and diffs. Everything here is "AI inference, not evidence".
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, useEvents } from "../api/client";
import { DiffView, Empty, Head, Inference, Modal, Spin, useToast } from "../components/ui";
import { useCaseId } from "../components/Shell";

const AGENTS: Array<[string, string, string]> = [
  ["prosecutor", "Prosecutor", "argues the findings are right; looks for missed links"],
  ["defence", "Defence / Sceptic", "argues for innocent explanations"],
  ["auditor", "Data Auditor", "checks mapping, balance failures, OCR, time zones"],
];

export default function Council() {
  const id = useCaseId();
  const [sp, setSp] = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: st } = useQuery({ queryKey: ["council-status"], queryFn: () => api("/council/status"), refetchInterval: 30000 });
  const { data: hist } = useQuery({ queryKey: ["council", id], queryFn: () => api(`/cases/${id}/council`) });
  const did = sp.get("debate") ?? hist?.debates[0]?.id;
  const { data: d } = useQuery({ queryKey: ["debate", did], queryFn: () => api(`/council/${did}`), enabled: !!did, refetchInterval: (q) => ((q.state.data as any)?.status === "running" ? 2500 : false) });
  const [thinking, setThinking] = useState<Record<string, string>>({});
  const [scope, setScope] = useState(sp.get("account") ? JSON.stringify({ kind: "account", account_id: sp.get("account") }) : '{"kind":"case"}');
  useEvents((e) => {
    if (e.type !== "council" || e.data?.debate_id !== did) return;
    if (e.data.event === "thinking") setThinking((t) => ({ ...t, [e.data.agent]: `${e.data.phase} · round ${e.data.round}` }));
    if (e.data.event === "message") setThinking((t) => { const n = { ...t }; delete n[e.data.agent]; return n; });
    qc.invalidateQueries({ queryKey: ["debate", did] });
  }, id);
  useEffect(() => { if (d?.status !== "running") setThinking({}); }, [d?.status]);
  const start = async () => {
    try { const r = await api(`/cases/${id}/council`, { body: { scope: JSON.parse(scope) } }); setSp({ debate: r.debate_id }); qc.invalidateQueries({ queryKey: ["council", id] }); }
    catch (e: any) { toast(e.message); }
  };
  return (
    <>
      <Head crumb="AI Council › Case" title="AI Council" sub="local models argue about the engine's findings; an officer decides">
        <select value={scope} onChange={(e) => setScope(e.target.value)} style={{ width: 240 }} aria-label="Debate scope">
          <option value='{"kind":"case"}'>Whole case</option>
          <option value='{"kind":"stage","stage":"mapping"}'>Stage: mapping and balance</option>
          <option value='{"kind":"stage","stage":"risk"}'>Stage: risk</option>
          <option value='{"kind":"stage","stage":"trail"}'>Stage: trail</option>
          <option value='{"kind":"stage","stage":"infra"}'>Stage: infrastructure</option>
          {sp.get("account") && <option value={JSON.stringify({ kind: "account", account_id: sp.get("account") })}>Account {sp.get("account")!.slice(-4)}</option>}
        </select>
        <button className="btn pri" onClick={start} disabled={!st?.ready}>Convene the council</button>
      </Head>
      {st && !st.ready && <div className="banner warn" style={{ display: "block" }}>
        <strong>AI Council unavailable.</strong> {st.ollama ? "Ollama is running but these models are not pulled:" : `Ollama is not reachable at ${st.url}.`} The rest of the app works unchanged.
        {st.ollama && <div className="mono" style={{ marginTop: 6, fontSize: 12 }}>{[...new Set(st.roles.filter((r: any) => !r.available).map((r: any) => r.model))].map((m) => `ollama pull ${m}`).join("\n")}</div>}
        <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>Models per role are set in backend/.env (COUNCIL_MODEL_*). Installed: {st.installed.join(", ") || "none"}.</div>
      </div>}
      <div className="banner">All council output is labelled "AI inference, not evidence". Agents cannot confirm links, change bands, send requests or edit evidence; they only propose actions you approve or reject. Every proposal, approval and re-run is audited.</div>
      {!d ? <Empty>No debate on this case yet.</Empty> : <>
        <div className="acts" style={{ marginBottom: 10 }}>
          <strong>Debate {d.id.slice(-6)}</strong><span className={`chip ${d.status === "done" ? "ok" : d.status === "failed" ? "bad" : "acc"}`}>{d.status === "running" ? <><Spin /> running</> : d.status}</span>
          <span className="faint" style={{ fontSize: 12 }}>scope {d.scope.kind}{d.scope.stage ? `: ${d.scope.stage}` : ""}{d.scope.account_id ? `: ${d.scope.account_id.slice(-4)}` : ""} · models {Object.entries(d.models).map(([k, v]) => `${k}=${v}`).join(", ")} · brief {d.brief_hash?.slice(0, 10)}</span>
          {d.error && <span className="badt">{d.error}</span>}
        </div>
        <div className="g g3" style={{ marginBottom: 14 }}>
          {AGENTS.map(([k, l, s]) => (
            <div key={k} className="lane">
              <h4>{l} {thinking[k] && <span className="chip acc"><Spin /> {thinking[k]}</span>}</h4>
              <div className="faint" style={{ fontSize: 12 }}>{s} · {d.models[k]}</div>
              {d.messages.filter((m: any) => m.agent === k && m.phase !== "probes").map((m: any) => <Message key={m.id} m={m} />)}
            </div>))}
        </div>
        {d.messages.filter((m: any) => m.phase === "probes").map((m: any) => (
          <div key={m.id} className="card inf" style={{ marginBottom: 14 }}>
            <h3>Pattern probes <span className="r">read-only queries · results are candidate patterns (inferences)</span></h3>
            {m.content.map((p: any) => <div key={p.probe_id} style={{ marginBottom: 8, fontSize: 13 }}><strong>{p.agent}</strong>{p.why ? ` · ${p.why}` : ""} · {p.ok ? `${p.row_count} rows` : <span className="badt">{p.error}</span>}<div className="mono faint" style={{ fontSize: 11.5 }}>{JSON.stringify(p.spec)}</div>{p.ok && p.rows.length > 0 && <div className="mono" style={{ fontSize: 11.5 }}>{p.rows.slice(0, 5).map((r: any, i: number) => <div key={i}>{JSON.stringify(r)}</div>)}</div>}</div>)}
          </div>))}
        {d.verdict && <Verdict v={d.verdict} />}
        <h2 style={{ marginTop: 16 }}>Proposed actions</h2>
        {d.actions.length ? <div className="g g2">{d.actions.map((a: any) => <ActionCard key={a.id} a={a} caseId={id} />)}</div> : <div className="mute">{d.status === "running" ? "Actions appear when the Chair finishes." : "No actions proposed."}</div>}
      </>}
      {hist && hist.actions.length > 0 && <div className="card" style={{ marginTop: 16 }}>
        <h3>History of actions <span className="r">every action can be rolled back</span></h3>
        <table><thead><tr><th>When</th><th>Action</th><th>By</th><th>Status</th><th>Decided by</th></tr></thead><tbody>{hist.actions.map((a: any) => <tr key={a.id}><td>{a.created_at.slice(0, 16).replace("T", " ")}</td><td>{a.type} <span className="mono faint" style={{ fontSize: 11 }}>{JSON.stringify(a.payload).slice(0, 70)}</span></td><td>{a.proposed_by}</td><td><span className={`chip ${a.status === "applied" ? "ok" : a.status === "invalid" ? "bad" : ""}`}>{a.status}</span></td><td>{a.decided_by ?? "—"}{a.decision_reason ? ` · ${a.decision_reason}` : ""}</td></tr>)}</tbody></table>
      </div>}
    </>
  );
}

function Message({ m }: { m: any }) {
  if (!m.content) return <div className="msg ungrounded"><span className="faint">{m.phase} · round {m.round}</span><div className="badt">{m.note}</div></div>;
  const claims = [...(m.content.claims ?? []), ...(m.content.new_claims ?? [])];
  return (
    <div className={`msg ${m.grounded === false ? "ungrounded" : ""}`}>
      <div className="faint" style={{ fontSize: 11.5 }}>{m.phase} · round {m.round}{m.note ? ` · ${m.note}` : ""}{m.duration_ms ? ` · ${(m.duration_ms / 1000).toFixed(1)} s` : ""}</div>
      {claims.map((c: any) => <div key={c.id} className={`claim ${c.grounded ? "" : "ug"}`} title={c.grounded ? "" : `ungrounded${c.unknown_ids?.length ? ": unknown " + c.unknown_ids.join(", ") : ": cites nothing"}`}><span className="chip">{c.stance}</span> {c.text} <span className="mono faint" style={{ fontSize: 11 }}>[{(c.cites ?? []).map((x: string) => x.split(":").pop()!.slice(-8)).join(", ")}]</span>{!c.grounded && <span className="chip inf">ungrounded</span>}</div>)}
      {(m.content.responses ?? []).map((r: any, i: number) => <div key={i} className={`claim ${r.grounded ? "" : "ug"}`}><span className="chip">{r.position}</span> <span className="faint">{r.claim_ref}</span> {r.text}</div>)}
    </div>
  );
}

function Verdict({ v }: { v: any }) {
  return (
    <Inference label="Chair's verdict — AI inference, not evidence">
      {v.note && <div className="badt">{v.note}</div>}
      <div className="g g2" style={{ marginTop: 6 }}>
        <div>{(v.verdicts ?? []).map((x: any, i: number) => <div key={i} className={x.grounded === false ? "faint" : ""} style={{ marginBottom: 4 }}><span className={`chip ${x.verdict === "agree" ? "ok" : x.verdict === "disagree" ? "bad" : ""}`}>{x.verdict}</span> <span className="mono" style={{ fontSize: 11.5 }}>{x.finding_id}</span> — {x.reason}{x.grounded === false && <span className="chip inf">ungrounded</span>}</div>)}</div>
        <ol style={{ margin: 0, paddingLeft: 18 }}>{(v.suggestions ?? []).map((s: any, i: number) => <li key={i} className={s.grounded === false ? "faint" : ""}>{s.text}</li>)}</ol>
      </div>
    </Inference>
  );
}

function ActionCard({ a }: { a: any; caseId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [card, setCard] = useState(a);
  const [reject, setReject] = useState(false);
  const [reason, setReason] = useState("");
  useEffect(() => setCard(a), [a.status, a.preview]);
  const call = async (path: string, body: any = {}, msg?: string) => {
    setBusy(true);
    try { const r = await api(`/council/actions/${a.id}/${path}`, { body }); setCard(r); if (msg) toast(msg); qc.invalidateQueries(); }
    catch (e: any) { toast(e.message); } finally { setBusy(false); }
  };
  const result = card.result;
  return (
    <div className={`card ${card.status === "proposed" ? "" : "inf"}`}>
      <h3>{card.type} <span className="chip">{card.proposed_by}</span> <span className={`chip ${card.status === "applied" ? "ok" : card.status === "invalid" ? "bad" : card.status === "proposed" ? "acc" : ""}`}>{card.status}</span></h3>
      <div style={{ fontSize: 13 }}>{card.reason}</div>
      {card.excerpt && <div className="faint" style={{ fontSize: 12.5, margin: "4px 0" }}>“{card.excerpt}”</div>}
      <div className="mono" style={{ fontSize: 11.5, margin: "4px 0" }}>{JSON.stringify(card.payload)}</div>
      <div className="faint" style={{ fontSize: 12 }}>Cited: {card.cites.join(", ")}</div>
      {card.status === "invalid" && <div className="badt" style={{ fontSize: 12.5 }}>Rejected by validation: {result?.error}</div>}
      {card.preview && <div className="card" style={{ background: "var(--fill)", marginTop: 8, padding: 10 }}>
        <strong>Preview of what will change</strong>
        {card.preview.kind === "diff" && <DiffView diff={card.preview.diff} />}
        {card.preview.kind === "probe" && <div style={{ fontSize: 12.5 }}>{card.preview.ok ? `${card.preview.row_count} rows (candidate pattern)` : card.preview.error}<div className="mono" style={{ fontSize: 11 }}>{card.preview.rows?.slice(0, 5).map((r: any, i: number) => <div key={i}>{JSON.stringify(r)}</div>)}</div></div>}
        {card.preview.kind === "request" && <div className="mono" style={{ fontSize: 11, whiteSpace: "pre-wrap", maxHeight: 200, overflow: "auto" }}>{card.preview.draft}</div>}
        {(card.preview.kind === "flag" || card.preview.kind === "none") && <div>{card.preview.text}</div>}
      </div>}
      {result?.kind === "diff" && <div style={{ marginTop: 8 }}><strong>Applied — before / after</strong><DiffView diff={result.diff} />{result.rollback && <><strong>Rolled back</strong><DiffView diff={result.rollback.diff} /></>}</div>}
      {result?.kind === "request" && <div style={{ marginTop: 8 }}>Draft request {result.request_id} filed for officer approval.</div>}
      {result?.kind === "probe" && <div style={{ marginTop: 8 }}>Saved as a watch pattern; it re-runs on new uploads.</div>}
      {result?.error && card.status === "failed" && <div className="badt">{result.error}</div>}
      <div className="acts" style={{ marginTop: 10 }}>
        {card.status === "proposed" && <>
          <button className="btn sm" disabled={busy} onClick={() => call("preview")}>{busy ? <Spin /> : null} Preview</button>
          {card.type === "REVIEW_LINK"
            ? <><button className="btn sm pri" disabled={busy} onClick={() => call("approve", { decision: "confirm", note: "officer checked both rows" }, "Link confirmed by the officer")}>I confirm the link</button><button className="btn sm" disabled={busy} onClick={() => call("approve", { decision: "reject", note: "officer rejected after checking rows" }, "Link rejected by the officer")}>I reject the link</button></>
            : <button className="btn sm pri" disabled={busy} onClick={() => call("approve", { note: "approved in AI Council panel" }, "Approved: re-running affected stages")}>Approve</button>}
          <button className="btn sm" disabled={busy} onClick={() => setReject(true)}>Reject</button>
        </>}
        {card.status === "applied" && result?.kind === "diff" && <button className="btn sm" disabled={busy} onClick={() => call("rollback", {}, "Rolled back: override removed and re-run")}>Roll back</button>}
      </div>
      {reject && <Modal title="Reject action" onClose={() => setReject(false)}><textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (logged)" /><div className="acts" style={{ marginTop: 10 }}><button className="btn pri" disabled={!reason.trim()} onClick={() => { setReject(false); call("reject", { reason }, "Rejected"); }}>Reject</button></div></Modal>}
    </div>
  );
}
