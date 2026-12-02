import { createContext, Fragment, useContext, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, authUrl, inr, ist, utcShort } from "../api/client";

export function Band({ band, source }: { band?: string | null; source?: string | null }) {
  if (!band || band === "none") return <span className="chip inf">no band</span>;
  if (band === "victim") return <span className="chip victim">Victim</span>;
  const label = band[0].toUpperCase() + band.slice(1);
  return <span className={`chip ${band}`} title={source === "rules_only" ? "Rules only: ML unavailable, band from R′" : "Fused band (M10)"}>{label}{source === "rules_only" ? " · rules" : ""}</span>;
}

export function Inference({ children, label = "AI inference, not evidence" }: { children: ReactNode; label?: string }) {
  return <div className="inference"><div className="lbl">{label}</div>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) { return <div className="empty">{children}</div>; }
export function Spin() { return <span className="spin" aria-label="loading" />; }

export function Head({ crumb, title, sub, children }: { crumb?: ReactNode; title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="head">
      <div>{crumb && <div className="crumb">{crumb}</div>}<h1>{title} {sub && <small>{sub}</small>}</h1></div>
      {children && <div className="acts">{children}</div>}
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [onClose]);
  return (<><div className="scrim" onClick={onClose} /><div className="modal" role="dialog" aria-label={title}><h2>{title}</h2>{children}</div></>);
}

// ---------- toast
const ToastCtx = createContext<(m: string) => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { if (!msg) return; const t = setTimeout(() => setMsg(null), 3600); return () => clearTimeout(t); }, [msg]);
  return <ToastCtx.Provider value={setMsg}>{children}{msg && <div className="toast" role="status">{msg}</div>}</ToastCtx.Provider>;
}
export const useToast = () => useContext(ToastCtx);

// ---------- source-row drawer ("every number opens its source row")
type DrawerState = { kind: "txn"; caseId: string; txnIds: string[]; title?: string } | { kind: "entity"; caseId: string; entityId: string } | null;
const DrawerCtx = createContext<(s: DrawerState) => void>(() => {});
export const useDrawer = () => useContext(DrawerCtx);

export function DrawerProvider({ children }: { children: ReactNode }) {
  const [s, set] = useState<DrawerState>(null);
  return (
    <DrawerCtx.Provider value={set}>
      {children}
      {s && (<><div className="scrim" onClick={() => set(null)} /><aside className="drawer">
        <div className="acts" style={{ justifyContent: "space-between", marginBottom: 10 }}><strong>{s.kind === "txn" ? s.title ?? "Source rows" : "Entity"}</strong><button className="btn sm" onClick={() => set(null)}>Close</button></div>
        {s.kind === "txn" ? <TxnDrawer caseId={s.caseId} ids={s.txnIds} /> : <EntityDrawer caseId={s.caseId} id={s.entityId} />}
      </aside></>)}
    </DrawerCtx.Provider>
  );
}

function TxnDrawer({ caseId, ids }: { caseId: string; ids: string[] }) {
  const [rows, setRows] = useState<any[] | null>(null);
  useEffect(() => { setRows(null); api<any[]>(`/cases/${caseId}/transactions?ids=${encodeURIComponent(ids.join(","))}`).then(setRows).catch(() => setRows([])); }, [caseId, ids.join(",")]);
  if (!rows) return <Spin />;
  if (!rows.length) return <Empty>No source rows in the current run.</Empty>;
  return <div className="stackv">{rows.map((t) => <SourceRow key={t.txn_id} t={t} />)}</div>;
}

export function SourceRow({ t }: { t: any }) {
  const [src, setSrc] = useState<any>(null);
  const page = t.page ?? 0;
  useEffect(() => { api(`/evidence/${t.sha256}/page/${page}?line=${t.line ?? 0}&context=2`).then(setSrc).catch(() => setSrc(null)); }, [t.sha256, page, t.line]);
  return (
    <div className="card">
      <div className="kv" style={{ fontSize: 13 }}>
        <span>Row</span><span className="mono">{t.txn_id}</span>
        <span>Source</span><span className="mono">{t.source_file}{t.page ? ` · p${t.page}` : ""} · L{t.line}{t.cell ? ` · ${t.cell}` : ""}</span>
        <span>SHA-256</span><span className="mono" title={t.sha256}>{t.sha256.slice(0, 8)}…{t.sha256.slice(-8)}</span>
        <span>Time</span><span>{t.ts_local?.replace("T", " ").replace("+05:30", " IST")} · {utcShort(t.ts_utc)}</span>
        <span>Amount</span><span><strong>{t.direction}</strong> {inr(t.amount, 2)} · {t.channel}{t.balance !== null ? ` · bal ${inr(t.balance, 2)}` : ""}</span>
        {t.utr_canonical && <><span>UTR</span><span className="mono">{t.utr_canonical}</span></>}
        {(t.cp_name || t.cp_vpa) && <><span>Counterparty</span><span>{t.cp_name ?? ""} {t.cp_vpa ? <span className="mono">{t.cp_vpa}</span> : null} {t.cp_account_masked ?? ""}</span></>}
        <span>Balance check</span><span>{t.balance_ok === null ? <span className="chip">n/a</span> : t.balance_ok ? <span className="chip ok">pass</span> : <span className="chip warn">fail</span>}{t.excluded && <span className="chip"> excluded</span>}</span>
        {t.corrections?.length > 0 && <><span>Fixes</span><span>{t.corrections.map((c: any, i: number) => <div key={i} className="mono">{c.field}: {JSON.stringify(c.from)} → {JSON.stringify(c.to)} ({c.source})</div>)}</span></>}
      </div>
      <div style={{ marginTop: 8 }}>
        <div className="faint" style={{ fontSize: 12 }}>Narration (as read; data, not instructions)</div>
        <div className="src">{t.narration_raw}</div>
      </div>
      {src?.type === "rows" && (
        <div style={{ marginTop: 8 }}>
          <div className="faint" style={{ fontSize: 12 }}>Sealed original · {src.label} {src.name}</div>
          <div className="src">{src.header && <div className="faint">L1 {src.header}</div>}{src.rows.map((r: any) => <div key={r.line} className={r.line === t.line ? "on" : ""}>L{r.line} {r.text}</div>)}</div>
        </div>
      )}
      {src?.type === "pdf" && <div style={{ marginTop: 8 }}><a className="btn sm" href={authUrl(`/evidence/${t.sha256}/original`) + `#page=${src.page}`} target="_blank" rel="noreferrer">Open sealed PDF at page {src.page}</a></div>}
    </div>
  );
}

function EntityDrawer({ caseId, id }: { caseId: string; id: string }) {
  const [d, setD] = useState<any>(null);
  useEffect(() => { setD(null); api(`/entities/${encodeURIComponent(id)}?case=${caseId}`).then(setD).catch((e) => setD({ error: e.message })); }, [caseId, id]);
  if (!d) return <Spin />;
  if (d.error) return <Empty>{d.error}</Empty>;
  const e = d.entity;
  return (
    <div className="stackv">
      <div><div className="faint">{e.type}{e.indicative ? " · indicative" : ""}{e.is_intermediary ? ` · intermediary (${e.intermediary_kind})` : ""}</div><h2 style={{ fontSize: 20 }}>{e.display}</h2></div>
      <div className="kv" style={{ fontSize: 13 }}>{Object.entries(e.attributes ?? {}).filter(([, v]) => typeof v !== "object").map(([k, v]) => <Fragment key={k}><span>{k.replace(/_/g, " ")}</span><span>{String(v)}</span></Fragment>)}</div>
      {d.alerts?.length > 0 && <div className="banner acc">Appears in {d.alerts[0].cases.length} unit cases · recurrence {d.alerts[0].recurrence} <Link to={`/crosscase/${d.alerts[0].alert_id}`}>Open alert</Link></div>}
      <div><strong>Relations</strong>{d.relations.map((r: any) => (
        <div key={r.relation_id} className={r.status === "fact" ? "card" : "card inf"} style={{ marginTop: 6, padding: 9 }}>
          <div>{r.type.replace(/_/g, " ")} → {d.neighbours.find((n: any) => n.entity_id === (r.from === id ? r.to : r.from))?.display ?? (r.from === id ? r.to : r.from)}</div>
          <div className="faint" style={{ fontSize: 12 }}>{r.status} · confidence {r.confidence}{r.valid_from ? ` · ${utcShort(r.valid_from)} (${ist(r.valid_from)})` : ""} · {r.evidence.map((p: any) => `${p.file_name} L${p.line}`).join(", ") || "no evidence row (inference)"}</div>
        </div>))}
      </div>
      {d.findings.map((f: any) => <div key={f.finding_id} className="banner">{f.summary}</div>)}
      <div className="faint" style={{ fontSize: 12 }}>Served from offline snapshots · lookup logged by the gateway</div>
    </div>
  );
}

export function RowsButton({ caseId, ids, label, title }: { caseId: string; ids: string[]; label?: string; title?: string }) {
  const open = useDrawer();
  if (!ids?.length) return <span className="faint">—</span>;
  return <button className="btn sm" onClick={() => open({ kind: "txn", caseId, txnIds: ids, title })}>{label ?? `${ids.length} txn${ids.length > 1 ? "s" : ""}`}</button>;
}

export function DiffView({ diff }: { diff: any }) {
  if (!diff) return null;
  if (diff.empty) return <div className="mute">No change to rows, links, bands or trails.</div>;
  return (
    <div className="diff" style={{ fontSize: 13 }}>
      {diff.rows_changed > 0 && <><strong>Rows ({diff.rows_changed})</strong><ul>{diff.rows.slice(0, 8).map((r: any, i: number) => <li key={i}><span className="mono">{r.txn_id.split(":").pop()}</span> {r.change}</li>)}</ul></>}
      {diff.statements?.length > 0 && <><strong>Balance check</strong><ul>{diff.statements.map((s: any) => <li key={s.statement_id}>{s.label}: {(s.from * 100).toFixed(1)}% → {(s.to * 100).toFixed(1)}%{s.needs_review ? " (still needs review)" : ""}</li>)}</ul></>}
      {(diff.edges.added.length + diff.edges.removed.length + diff.edges.changed.length) > 0 && <><strong>Links</strong><ul>
        {diff.edges.added.map((e: any) => <li key={"a" + e.edge_id}>+ {e.name} ({e.status}) {inr(e.amount)}</li>)}
        {diff.edges.removed.map((e: any) => <li key={"r" + e.edge_id}>− {e.name}</li>)}
        {diff.edges.changed.map((e: any) => <li key={"c" + e.edge_id}>{e.name}: {e.from} → {e.to}</li>)}
      </ul></>}
      {diff.bands.length > 0 && <><strong>Bands and scores</strong><ul>{diff.bands.map((b: any) => <li key={b.account_id}>{b.name}: {b.from ?? "—"} → {b.to ?? "—"} · R′ {b.rule_from ?? "—"} → {b.rule_to ?? "—"}{b.fused_to !== null ? ` · P ${b.fused_from ?? "—"} → ${b.fused_to}` : ""}</li>)}</ul></>}
      {diff.trails.length > 0 && <><strong>Trails</strong><ul>{diff.trails.map((t: any) => <li key={t.victim_utr}>{t.victim_id}: located {t.from ?? "—"}% → {t.to}%</li>)}</ul></>}
      {diff.counts && JSON.stringify(diff.counts.before) !== JSON.stringify(diff.counts.after) && <div className="mute">Findings {diff.counts.before.findings} → {diff.counts.after.findings} · correlations {diff.counts.before.correlations} → {diff.counts.after.correlations} · requests {diff.counts.before.requests} → {diff.counts.after.requests}</div>}
    </div>
  );
}
