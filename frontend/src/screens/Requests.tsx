// S10 Legal requests and replies: engine drafts, provision picker, approval state, tracker, reply ingestion.
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { DiffView, Empty, Head, Spin, useToast } from "../components/ui";
import { useCaseId, useMe } from "../components/Shell";

const STEPS: Array<[string, string]> = [["draft", "Draft · IO"], ["submitted", "Submitted"], ["approved", "Approved · supervisor"], ["sent", "Sent"], ["reply_in", "Reply in"], ["attached", "Attached"]];

export default function Requests() {
  const id = useCaseId();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: me } = useMe();
  const { data } = useQuery({ queryKey: ["requests", id], queryFn: () => api(`/cases/${id}/requests`) });
  const [selId, setSelId] = useState<string | null>(null);
  if (!data) return <Spin />;
  const sel = data.requests.find((r: any) => r.id === selId) ?? data.requests.find((r: any) => r.status !== "attached") ?? data.requests[0];
  const refresh = () => qc.invalidateQueries({ queryKey: ["requests", id] });
  const create = async (i: number) => { try { const r = await api(`/cases/${id}/requests`, { body: { suggestion_index: i } }); setSelId(r.id); refresh(); toast(`${r.id} drafted from the engine's template`); } catch (e: any) { toast(e.message); } };
  return (
    <>
      <Head crumb="Requests › Case" title="Legal requests and replies" />
      <div className="g g21">
        <div className="stackv">
          {sel ? <RequestEditor key={sel.id + sel.updated_at} r={sel} provisions={data.provisions} me={me} caseId={id} onChange={refresh} /> : <Empty>No requests filed yet. Pick an engine-drafted request on the right.</Empty>}
          <div className="card scroll">
            <h3>Tracker <span className="r">reminders at 7 and 14 days</span></h3>
            {data.requests.length ? <table><thead><tr><th>ID</th><th>To</th><th>About</th><th>Status</th><th className="num">Age</th></tr></thead>
              <tbody>{data.requests.map((r: any) => <tr key={r.id} className={`click ${sel?.id === r.id ? "sel" : ""}`} onClick={() => setSelId(r.id)}><td className="mono">{r.id}</td><td>{r.org}</td><td style={{ fontSize: 12.5 }}>{r.about}</td><td><span className={`chip ${r.status === "returned" ? "warn" : r.status === "attached" ? "ok" : ""}`}>{r.status.replace("_", " ")}</span>{r.reminder && <span className="chip warn">{r.reminder}</span>}</td><td className="num">{r.age_days} d</td></tr>)}</tbody></table> : <div className="mute">Nothing filed.</div>}
          </div>
        </div>
        <div className="card">
          <h3>Drafts suggested by the engine <span className="r">from 07_request_templates/</span></h3>
          {data.suggestions.length ? data.suggestions.map((s: any) => (
            <div key={s.index} className="alertitem" style={{ cursor: "default" }}>
              <div><strong>{s.org}</strong> <span className="chip">{s.target_type}</span></div>
              <div style={{ fontSize: 13 }}>{s.reason}</div>
              <div className="mono faint" style={{ fontSize: 11.5 }}>{Object.entries(s.identifiers).map(([k, v]) => `${k}: ${v}`).join(" · ")}</div>
              <div style={{ marginTop: 6 }}>{s.filed ? <button className="btn sm" onClick={() => setSelId(s.filed)}>Open {s.filed}</button> : <button className="btn sm pri" onClick={() => create(s.index)}>Create draft</button>}</div>
            </div>)) : <div className="mute">The engine suggests requests once the trail has gaps or infrastructure findings.</div>}
        </div>
      </div>
    </>
  );
}

function RequestEditor({ r, provisions, me, caseId, onChange }: { r: any; provisions: string[]; me: any; caseId: string; onChange: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [text, setText] = useState(r.draft_text);
  const [prov, setProv] = useState(r.provision ?? "");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const editable = ["draft", "returned"].includes(r.status);
  const act = async (fn: () => Promise<any>, ok: string) => { setBusy(true); try { await fn(); toast(ok); onChange(); } catch (e: any) { toast(e.message); } finally { setBusy(false); } };
  const save = () => act(() => api(`/requests/${r.id}`, { method: "PUT", body: { draft_text: text, provision: prov } }), "Draft saved");
  const go = (to: string, msg: string) => act(async () => { if (editable) await api(`/requests/${r.id}`, { method: "PUT", body: { draft_text: text, provision: prov } }); await api(`/requests/${r.id}/transition`, { body: { to, note } }); }, msg);
  const uploadReply = async (files: FileList | null) => {
    if (!files?.length) return;
    const fd = new FormData();
    fd.append("kind", /cgnat|isp/i.test(files[0].name) ? "isp_cgnat" : "bank_login");
    fd.append("file", files[0], files[0].name);
    await act(() => api(`/requests/${r.id}/reply`, { form: fd }), "Reply sealed and being read by the same ingestion");
  };
  const doPreview = async () => { setBusy(true); try { setPreview(await api(`/requests/${r.id}/preview`, { body: {} })); } catch (e: any) { toast(e.message); } finally { setBusy(false); } };
  const attach = () => act(async () => { const x = await api(`/requests/${r.id}/attach`, { body: {} }); setPreview({ diff: x.diff, attached: true }); qc.invalidateQueries(); }, "Reply attached to the trail as sourced facts");
  const idx = STEPS.findIndex(([s]) => s === r.status);
  return (
    <div className="card">
      <h3><span className="mono">{r.id}</span> · {r.status.replace("_", " ")} <span className="r">created from {r.suggestion?.draft?.template ?? "engine draft"}</span></h3>
      <div className="steps" style={{ marginBottom: 10 }}>{STEPS.map(([s, l], i) => <span key={s} className={`st ${i < idx ? "done" : i === idx ? "on" : ""}`}>{l}</span>)}{r.status === "returned" && <span className="st on" style={{ borderColor: "var(--warn)", color: "var(--warn)" }}>Returned</span>}</div>
      {r.supervisor_note && <div className="banner warn">Supervisor's note: {r.supervisor_note}</div>}
      <div className="kv" style={{ marginBottom: 10 }}><span>To</span><span>{r.org}</span><span>About</span><span>{r.about}</span></div>
      <div className="faint" style={{ fontSize: 12 }}>Identifiers, filled from evidence and locked</div>
      <div className="steps" style={{ margin: "4px 0 10px" }}>{Object.entries(r.identifiers).map(([k, v]: any) => <span key={k} className="st"><span className="faint">{k}</span> <span className="mono">{v}</span></span>)}</div>
      <label>Legal provision <span className="faint">(officer's decision, from the legal cell's list; the system never picks one)</span>
        <select value={prov} onChange={(e) => setProv(e.target.value)} disabled={!editable}><option value="">Choose…</option>{provisions.map((p) => <option key={p}>{p}</option>)}</select>
      </label>
      <label style={{ display: "block", marginTop: 8 }}>Letter{editable ? " (editable)" : ""}<textarea value={text} onChange={(e) => setText(e.target.value)} readOnly={!editable} className="mono" style={{ minHeight: 220, fontSize: 12 }} /></label>
      {(r.status === "submitted" && me?.role === "supervisor") && <label style={{ display: "block", marginTop: 8 }}>Note to the officer (required to return)<input className="inp" value={note} onChange={(e) => setNote(e.target.value)} /></label>}
      <div className="acts" style={{ marginTop: 10 }}>
        {editable && <><button className="btn" onClick={save} disabled={busy}>Save draft</button><button className="btn pri" onClick={() => go("submitted", "Submitted for supervisor approval")} disabled={busy || !prov}>Submit for approval</button></>}
        {r.status === "submitted" && (me?.role === "supervisor" ? <><button className="btn pri" onClick={() => go("approved", "Approved")} disabled={busy}>Approve</button><button className="btn" onClick={() => go("returned", "Returned to the officer")} disabled={busy || !note.trim()}>Return with note</button></> : <span className="mute">Waiting for supervisor approval. Only supervisor-approved requests can be sent.</span>)}
        {r.status === "approved" && <button className="btn pri" onClick={() => go("sent", "Marked as sent")} disabled={busy}>Mark as sent</button>}
        {r.status === "sent" && <>
          <button className="btn" onClick={() => file.current?.click()} disabled={busy}>Upload reply file</button>
          <input ref={file} type="file" hidden onChange={(e) => uploadReply(e.target.files)} />
        </>}
        {r.status === "reply_in" && <><button className="btn" onClick={doPreview} disabled={busy}>{busy ? <Spin /> : null} Review as a diff</button><button className="btn pri" onClick={attach} disabled={busy}>Attach to trail</button></>}
      </div>
      {preview && <div className="card" style={{ marginTop: 12, background: "var(--fill)" }}>
        <h3>{preview.attached ? "Attached — what changed" : "Adds to the trail (preview, nothing changed yet)"}</h3>
        {preview.reply?.records && <div className="scroll" style={{ marginBottom: 8 }}><table><thead><tr>{Object.keys(preview.reply.records[0] ?? {}).filter((k) => !["account_id", "label"].includes(k)).map((k) => <th key={k}>{k}</th>)}</tr></thead><tbody>{preview.reply.records.slice(0, 8).map((x: any, i: number) => <tr key={i}>{Object.entries(x).filter(([k]) => !["account_id", "label"].includes(k)).map(([k, v]: any) => <td key={k} className="mono" style={{ fontSize: 12 }}>{String(v ?? "")}</td>)}</tr>)}</tbody></table><div className="faint" style={{ fontSize: 12 }}>obtained via legal process (simulated)</div></div>}
        <DiffView diff={preview.diff} />
      </div>}
      {r.events?.length > 0 && <div className="faint" style={{ fontSize: 12, marginTop: 10 }}>{r.events.map((e: any) => <div key={e.id}>{e.at.slice(0, 16).replace("T", " ")} UTC · {e.from_status ?? "—"} → {e.to_status} · {e.user_name}{e.note ? ` · ${e.note}` : ""}</div>)}</div>}
    </div>
  );
}
