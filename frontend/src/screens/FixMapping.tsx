// S04 Fix mapping: original page beside parsed rows, failed rows with likely cause and suggested fix, column role editor.
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, authUrl, inr, pct } from "../api/client";
import { Empty, Head, Modal, SourceRow, Spin, useToast } from "../components/ui";

const ROLES = ["txn_date", "value_date", "datetime", "time", "narration", "ref", "debit", "credit", "amount", "drcr", "balance", "serial", "branch", "unknown"];
const CAUSE: Record<string, string> = { ocr_digit: "OCR digit misread", column_shift: "Column shift", wrapped_narration: "Wrapped narration read as a row", missing_row: "Missing row", unknown: "Unknown" };

export default function FixMapping() {
  const { id, fileId } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: ev } = useQuery({ queryKey: ["evidence", id], queryFn: () => api(`/cases/${id}/evidence`) });
  const file = ev?.files.find((f: any) => f.id === fileId);
  const sid = file?.statement_id;
  const { data: m, isLoading } = useQuery({ queryKey: ["mapping", id, sid], queryFn: () => api(`/statements/${encodeURIComponent(sid)}/mapping?case_id=${id}`), enabled: !!sid });
  const [roles, setRoles] = useState<Record<string, string>>({});
  const [sel, setSel] = useState<any>(null);
  const [fix, setFix] = useState<any>(null);
  if (!ev || isLoading) return <Spin />;
  if (!file) return <Empty>File not found.</Empty>;
  if (!m) return <Empty>This file has no parsed statement.</Empty>;
  const isPdf = file.original_name.toLowerCase().endsWith(".pdf");
  const page = sel?.txn?.page ?? m.failures[0]?.txn?.page ?? 1;
  const saveRoles = async () => {
    try {
      const r = await api(`/statements/${encodeURIComponent(sid)}/mapping?case_id=${id}`, { method: "PUT", body: { columns: roles, reason: "officer remap in S04" } });
      toast(r.changed ? `${r.changed} column(s) remapped; re-running from M1` : "No change");
      setRoles({});
      setTimeout(() => qc.invalidateQueries(), 800);
    } catch (e: any) { toast(e.message); }
  };
  const acceptAll = async () => {
    for (const f of m.failures) {
      const s = f.suggested_fix;
      if (!s || s.from === s.to) continue;
      await api(`/transactions/${encodeURIComponent(f.txn_id)}/fix`, { body: { case_id: id, action: s.field === "excluded" ? "exclude" : "correct", field: s.field, value: s.to, reason: `Accepted suggestion: ${s.explanation}` } });
    }
    toast("Suggested fixes stored as overrides; re-running");
    setTimeout(() => qc.invalidateQueries(), 900);
  };
  return (
    <>
      <Head crumb={<><Link to={`/cases/${id}/evidence`}>Evidence</Link> › Fix mapping</>} title={`${file.label} ${file.original_name}`} sub={`${m.statement.bank} · ${m.statement.method} · ${m.statement.rows} rows`}>
        {m.failures.some((f: any) => f.suggested_fix && f.suggested_fix.from !== f.suggested_fix.to) && <button className="btn acc" onClick={acceptAll}>Accept all suggested fixes</button>}
      </Head>
      <div className={`banner ${m.mapping.needs_review ? "warn" : ""}`}>
        <strong>{m.balance.failures.length} of {m.balance.rows_total} rows failed</strong> · previous balance ± amount must equal next balance · pass rate {pct(m.balance.pass_rate)} (target 95%)
        <span className="sp" /><span className="faint">Every fix stores old → new value, reason, officer and time. The original file never changes.</span>
      </div>
      <div className="g g2">
        <div className="card">
          <h3>Original {isPdf ? `page ${page}` : "file"} <span className="r">from the sealed file · SHA-256 {file.sha256.slice(0, 8)}…</span></h3>
          {isPdf ? <iframe title="Original page" src={authUrl(`/evidence/${file.sha256}/original`) + `#page=${page}`} style={{ width: "100%", height: 560, border: "1px solid var(--line)", borderRadius: 6 }} />
            : sel?.txn ? <SourceRow t={sel.txn} /> : <div className="mute">Select a failed row to see it in the sealed original.</div>}
        </div>
        <div className="stackv">
          <div className="card">
            <h3>Rows that failed the balance check</h3>
            {m.failures.length ? <div className="scroll"><table>
              <thead><tr><th>Ref</th><th>Date</th><th className="num">Amount</th><th className="num">Read</th><th className="num">Expected</th><th>Likely cause</th><th /></tr></thead>
              <tbody>{m.failures.map((f: any) => (
                <tr key={f.txn_id} className={`click ${sel?.txn_id === f.txn_id ? "sel" : ""}`} onClick={() => setSel(f)}>
                  <td className="mono">{f.txn?.page ? `p${f.txn.page}·` : ""}L{f.txn?.line}</td>
                  <td>{f.txn?.ts_local?.slice(5, 16).replace("T", " ")}</td>
                  <td className="num">{f.txn ? `${f.txn.direction} ${inr(f.txn.amount, 2)}` : "—"}</td>
                  <td className="num">{inr(f.read_balance, 2)}</td><td className="num">{inr(f.expected_balance, 2)}</td>
                  <td>{CAUSE[f.likely_cause]}<div className="faint" style={{ fontSize: 12 }}>{f.suggested_fix?.explanation}</div></td>
                  <td>{f.suggested_fix && f.suggested_fix.from !== f.suggested_fix.to
                    ? <button className="btn sm" onClick={(e) => { e.stopPropagation(); setFix({ f, action: f.suggested_fix.field === "excluded" ? "exclude" : "correct", field: f.suggested_fix.field, value: f.suggested_fix.to, reason: f.suggested_fix.explanation }); }}>{f.suggested_fix.field === "excluded" ? "Merge with previous" : f.suggested_fix.field === "direction" ? "Move to credit" : `Accept ${inr(f.suggested_fix.to, 2)}`}</button>
                    : <span className="faint">Clears with the row above</span>}</td>
                </tr>))}</tbody>
            </table></div> : <div className="mute">All rows pass. Nothing to fix.</div>}
          </div>
          <div className="card">
            <h3>Column roles <span className="r">mapping model reads header and values</span></h3>
            <div className="scroll"><table>
              <thead><tr><th>#</th><th>Header</th><th>Samples</th><th>Role</th><th className="num">Confidence</th></tr></thead>
              <tbody>{m.mapping.columns.map((c: any) => (
                <tr key={c.index}>
                  <td>{c.index}</td><td>{c.header}</td><td className="mono faint" style={{ fontSize: 11.5 }}>{c.sample_values.slice(0, 2).join(" · ")}</td>
                  <td><select value={roles[c.index] ?? c.role} onChange={(e) => setRoles({ ...roles, [c.index]: e.target.value })} style={{ width: 130, padding: 4 }}>{ROLES.map((r) => <option key={r}>{r}</option>)}</select>{c.overridden && <span className="chip acc">officer</span>}</td>
                  <td className={`num ${c.confidence < 0.8 ? "warnt" : ""}`}>{c.confidence.toFixed(2)}{c.alternatives.length ? <div className="faint" style={{ fontSize: 11 }}>alt {c.alternatives.map((a: any) => `${a.role} ${a.confidence}`).join(", ")}</div> : null}</td>
                </tr>))}</tbody>
            </table></div>
            {Object.keys(roles).length > 0 && <div className="acts" style={{ marginTop: 8 }}><button className="btn pri" onClick={saveRoles}>Save remap and re-run</button><button className="btn" onClick={() => setRoles({})}>Discard</button></div>}
          </div>
          {m.overrides.length > 0 && <div className="card">
            <h3>Fixes on this statement <span className="r">evidence too: listed in the hash report</span></h3>
            {m.overrides.map((o: any) => <div key={o.id} style={{ fontSize: 13, marginBottom: 6 }}><span className="chip">{o.type}</span> <span className="mono">{JSON.stringify(o.payload)}</span><div className="faint" style={{ fontSize: 12 }}>{o.reason} · {o.created_by} · {o.source}{o.action_id ? ` · council ${o.action_id}` : ""} · {o.created_at.slice(0, 16).replace("T", " ")} UTC <button className="btn sm ghost" onClick={async () => { await api(`/overrides/${o.id}`, { method: "DELETE" }); toast("Override removed; re-running"); setTimeout(() => qc.invalidateQueries(), 800); }}>Undo</button></div></div>)}
          </div>}
        </div>
      </div>
      {fix && <Modal title="Store this fix as an override" onClose={() => setFix(null)}>
        <div className="kv" style={{ marginBottom: 10 }}><span>Row</span><span className="mono">{fix.f.txn_id}</span><span>Change</span><span>{fix.action === "exclude" ? "Exclude row (wrapped narration)" : `${fix.field}: ${JSON.stringify(fix.f.suggested_fix.from)} → ${JSON.stringify(fix.value)}`}</span></div>
        <label>Reason (logged, shown in the hash report)<textarea value={fix.reason} onChange={(e) => setFix({ ...fix, reason: e.target.value })} /></label>
        <div className="acts" style={{ marginTop: 10 }}>
          <button className="btn pri" disabled={!fix.reason.trim()} onClick={async () => {
            try { await api(`/transactions/${encodeURIComponent(fix.f.txn_id)}/fix`, { body: { case_id: id, action: fix.action, field: fix.field, value: fix.value, reason: fix.reason } }); toast("Fix stored; re-running from M1"); setFix(null); setTimeout(() => qc.invalidateQueries(), 800); } catch (e: any) { toast(e.message); }
          }}>Apply fix</button>
          <button className="btn" onClick={() => setFix(null)}>Cancel</button>
        </div>
      </Modal>}
    </>
  );
}
