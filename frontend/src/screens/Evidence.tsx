// S03 Evidence intake: file list with SHA-256, type, stage, rows, balance-check %, drop zone, live progress.
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, authUrl, pct, useEvents } from "../api/client";
import { Empty, Head, Spin, useToast } from "../components/ui";
import { useCaseId } from "../components/Shell";

const STAGES = ["sealed", "queued", "processing", "done"];

export default function Evidence() {
  const id = useCaseId();
  const qc = useQueryClient();
  const toast = useToast();
  const { data, error } = useQuery({ queryKey: ["evidence", id], queryFn: () => api(`/cases/${id}/evidence`) });
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState("");
  const [source, setSource] = useState("");
  const [progress, setProgress] = useState<Record<string, string>>({});
  const input = useRef<HTMLInputElement>(null);
  useEvents((e) => {
    if (e.case_id !== id) return;
    if (e.type === "file_progress") setProgress((p) => ({ ...p, [e.data.file_id]: e.data.detail }));
    if (e.type === "file_stage" && e.data.stage === "done") setProgress((p) => { const n = { ...p }; delete n[e.data.file_id]; return n; });
  }, id);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    const fd = new FormData();
    if (kind) fd.append("kind", kind);
    if (source) fd.append("source", source);
    for (const f of Array.from(files)) fd.append("file", f, f.name);
    try {
      const r = await api(`/cases/${id}/evidence`, { form: fd });
      if (r.files.length) toast(`${r.files.length} file(s) hashed and sealed; processing`);
      for (const e of r.errors) toast(`${e.file}: ${e.error}`);
      qc.invalidateQueries({ queryKey: ["evidence", id] });
    } catch (e: any) { toast(e.message); } finally { setBusy(false); }
  };
  if (error) return <div className="banner bad">{(error as Error).message}</div>;
  if (!data) return <Spin />;
  const needs = data.files.filter((f: any) => f.stage === "needs_mapping");
  return (
    <>
      <Head crumb={<>Evidence › Case</>} title="Evidence files">
        <button className="btn" onClick={() => input.current?.click()}>Add files</button>
        {needs[0] && <Link className="btn acc" to={`/cases/${id}/evidence/fix/${needs[0].id}`}>Fix mapping ({needs.length} file{needs.length > 1 ? "s" : ""})</Link>}
      </Head>
      <div className="g g4" style={{ marginBottom: 14 }}>
        <div className="tile" style={{ gridColumn: "span 2" }}>
          <div className="l">Balance-check pass rate, no manual fix</div>
          <div className="v">{data.balance.rate === null ? "—" : pct(data.balance.rate)}</div>
          <div className="s">of {data.balance.rows.toLocaleString("en-IN")} rows · target ≥ {pct(data.balance.target, 0)}</div>
          <div className={`meter ${data.balance.rate >= 0.95 ? "" : "acc"}`} style={{ marginTop: 8 }}><i style={{ width: `${(data.balance.rate ?? 0) * 100}%` }} /></div>
        </div>
        <div className="tile"><div className="l">Files</div><div className="v">{data.files.length}</div><div className="s">originals sealed in the evidence vault</div></div>
        <div className="tile"><div className="l">Queue</div><div className="v">{data.queue.length}</div><div className="s">{data.queue[0]?.label ?? "idle"}</div></div>
      </div>
      <div className={`drop ${over ? "over" : ""}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); upload(e.dataTransfer.files); }} onClick={() => input.current?.click()} role="button" tabIndex={0} style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 26 }}>⇪</div>
        <div style={{ flex: 1 }}>
          <strong>Drop PDF, scanned PDF, Excel, CSV, complaints or provider replies.</strong>
          <div className="mute">Each file is hashed (SHA-256) before anything is read. A second upload with the same hash is rejected as a duplicate.</div>
        </div>
        <div className="acts" onClick={(e) => e.stopPropagation()}>
          <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="File kind" style={{ width: 170 }}><option value="">Kind: detect</option>{data.kinds.map((k: string) => <option key={k} value={k}>{k}</option>)}</select>
          <input className="inp" placeholder="Received from (e.g. Bank C)" value={source} onChange={(e) => setSource(e.target.value)} style={{ width: 190 }} />
        </div>
        {busy && <Spin />}
        <input ref={input} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
      </div>
      <div className="card">
        <h3>Files in this case <span className="r">originals are read-only; every fix is stored as an override</span></h3>
        {data.balance.rows > 0 && <div className="acts" style={{ marginBottom: 10 }}>
          <span className="mute" style={{ fontSize: 13 }}>All statements in one schema ({data.balance.rows.toLocaleString("en-IN")} rows: date/time, debit/credit, amount, balance, counterparty, account, UTR, narration, source row):</span>
          <a className="btn sm" href={authUrl(`/cases/${id}/transactions.xlsx`)}>Excel</a>
          <a className="btn sm" href={authUrl(`/cases/${id}/transactions.csv`)}>CSV</a>
        </div>}
        {data.files.length ? <div className="scroll"><table>
          <thead><tr><th>File</th><th>From</th><th>Type</th><th>SHA-256</th><th>Stage</th><th className="num">Rows</th><th className="num">Balance check</th><th /></tr></thead>
          <tbody>{data.files.map((f: any) => (
            <tr key={f.id}>
              <td><span className="mono">{f.label}</span> {f.original_name}</td>
              <td>{f.source}</td>
              <td>{f.kind}{f.statement?.method ? <div className="faint" style={{ fontSize: 12 }}>{methodName(f.statement.method)} · {f.statement.bank}</div> : null}</td>
              <td className="mono" title={f.sha256}>{f.sha256.slice(0, 4)}…{f.sha256.slice(-4)}</td>
              <td>{stageChip(f, progress[f.id])}</td>
              <td className="num">{f.rows ?? "—"}</td>
              <td className="num">{f.balance_pass_rate === null ? "—" : <span className={f.balance_pass_rate < 0.95 ? "warnt" : ""}>{pct(f.balance_pass_rate)}</span>}</td>
              <td>{f.stage === "needs_mapping" ? <Link className="btn sm acc" to={`/cases/${id}/evidence/fix/${f.id}`}>Fix mapping</Link> : f.statement_id ? <Link className="btn sm" to={`/cases/${id}/evidence/fix/${f.id}`}>Mapping</Link> : null}</td>
            </tr>))}</tbody>
        </table></div> : <Empty>No files yet. Drop the complaint and the bank statements above.</Empty>}
      </div>
      {data.files.some((f: any) => ["processing", "queued"].includes(f.stage)) && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>Pipeline</h3>
          {data.files.filter((f: any) => ["processing", "queued"].includes(f.stage)).map((f: any) => (
            <div key={f.id} className="steps" style={{ marginBottom: 8 }}>
              <span className="mono">{f.label}</span>
              <span className="st done">SHA-256 sealed</span>
              {STAGES.slice(1).map((s) => <span key={s} className={`st ${f.stage === s ? "on" : STAGES.indexOf(f.stage) > STAGES.indexOf(s) ? "done" : ""}`}>{s === "processing" ? progress[f.id] ?? f.stage_detail ?? "processing" : s}</span>)}
            </div>))}
        </div>
      )}
    </>
  );
}

const methodName = (m: string) => ({ pdf_ocr: "Scan · OCR", pdf_text: "Text PDF", xlsx: "Excel", csv: "CSV" } as Record<string, string>)[m] ?? m;
function stageChip(f: any, live?: string) {
  if (f.stage === "done") return <span className="chip ok">Done</span>;
  if (f.stage === "needs_mapping") return <span className="chip warn">Needs mapping · {f.stage_detail}</span>;
  if (f.stage === "failed") return <span className="chip bad" title={f.stage_detail}>Failed</span>;
  if (f.stage === "waiting_engine") return <span className="chip warn">Waiting for engine</span>;
  return <span className="chip acc"><Spin /> {live ?? f.stage_detail ?? f.stage}</span>;
}
