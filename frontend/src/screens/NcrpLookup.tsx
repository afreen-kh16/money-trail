// NCRP lookup: every imported NCRP money-trail workbook and complaint-register row, searchable by account, UPI ID,
// UTR, acknowledgement number or complainant. Shows where an account sits in each complaint's trail: who paid it,
// whom it paid, what the banks did (hold, ATM, cheque, AEPS …) and the plain-count indicators. Every view is logged.
import { useEffect, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, inr, inrShort } from "../api/client";
import { Empty, Head, Spin, useToast } from "../components/ui";
import { useMe } from "../components/Shell";

const acctLink = (a?: string | null) => (a ? <Link className="mono" to={`/ncrp?acct=${encodeURIComponent(a)}`}>{a}</Link> : <span className="faint">—</span>);
const ackLink = (a?: string | null) => (a ? <Link className="mono" to={`/ncrp?ack=${a}`}>{a}</Link> : <span className="faint">—</span>);
const d = (s?: string | null) => (s ? <span className="mono" style={{ fontSize: 12 }}>{s}</span> : <span className="faint">—</span>);
const LEVEL: Record<string, string> = { high: "bad", watch: "warn", info: "inf" };

export default function NcrpLookup() {
  const [sp, setSp] = useSearchParams();
  const acct = sp.get("acct"), ack = sp.get("ack"), q = sp.get("q");
  const [text, setText] = useState(q ?? acct ?? ack ?? "");
  useEffect(() => { setText(q ?? acct ?? ack ?? ""); }, [q, acct, ack]);
  const go = () => { const t = text.trim(); if (t.length >= 3) setSp({ q: t }); };
  return (
    <>
      <Head crumb={<Link to="/ncrp">NCRP lookup</Link>} title="NCRP lookup" sub="imported NCRP money-trail exports and complaint register · search across every complaint · every lookup is logged">
        <form onSubmit={(e) => { e.preventDefault(); go(); }} style={{ display: "flex", gap: 8 }}>
          <input className="inp" style={{ width: 340 }} placeholder="Account no., UPI ID, UTR, acknowledgement, mobile" value={text} onChange={(e) => setText(e.target.value)} aria-label="NCRP search" />
          <button className="btn pri" type="submit">Search</button>
        </form>
      </Head>
      {acct ? <Account acct={acct} /> : ack ? <Ack ack={ack} utr={sp.get("utr")} /> : q ? <Results q={q} /> : <Overview />}
    </>
  );
}

// ---------------------------------------------------------------- overview
function Overview() {
  const { data, error } = useQuery({ queryKey: ["ncrp", "stats"], queryFn: () => api("/ncrp/stats"), refetchInterval: (qq) => (qq.state.data?.import?.running ? 3000 : false) });
  const { data: me } = useMe();
  const [showFiles, setShowFiles] = useState(false);
  if (error) return <div className="banner bad">{(error as Error).message}</div>;
  if (!data) return <Spin />;
  const im = data.import;
  return (
    <div className="stackv">
      {im?.running && <div className="banner acc">Importing… {im.done} of {im.total} files{im.current ? ` · ${im.current}` : ""}</div>}
      {!data.files && <Empty>No NCRP exports imported yet. Run <span className="mono">npm --prefix backend run ncrp:import -- "&lt;folder&gt;"</span>{(me?.role === "supervisor" || me?.role === "administrator") ? " or use the import box below." : "."}</Empty>}
      <div className="g g4">
        <div className="tile"><div className="l">Complaints with a money trail</div><div className="v">{data.trail_acks.toLocaleString("en-IN")}</div><div className="s">{data.trail_rows.toLocaleString("en-IN")} bank-action rows</div></div>
        <div className="tile"><div className="l">Complaint-register rows</div><div className="v">{data.register_rows.toLocaleString("en-IN")}</div><div className="s">{data.register_acks.toLocaleString("en-IN")} acknowledgements</div></div>
        <div className="tile"><div className="l">Accounts and UPI IDs</div><div className="v">{data.accounts.toLocaleString("en-IN")}</div><div className="s">searchable by any part of the number</div></div>
        <div className={`tile ${data.multi_complaint_accounts ? "acc" : ""}`}><div className="l">In 2 or more complaints</div><div className="v">{(data.multi_complaint_accounts ?? 0).toLocaleString("en-IN")}</div><div className="s">cross-complaint accounts · {(data.nodal_accounts ?? 0).toLocaleString("en-IN")} nodal accounts set apart</div></div>
      </div>
      <div className="banner">Amounts are the <strong>disputed amount</strong> the bank attributed to the complaint (the transaction amount where none is given). Accounts the portal flags as <strong>nodal</strong> (payment-aggregator or merchant settlement pools) are listed separately: they appear in many complaints because they serve many merchants.</div>
      <div className="card scroll">
        <h3>Accounts that appear in the most complaints <span className="r">a lead to check, not a finding</span></h3>
        {data.top.length ? <table>
          <thead><tr><th>Account / UPI ID</th><th>Bank</th><th className="num">Complaints</th><th className="num">Received</th><th className="num">Sent on</th><th className="num">Cash / crypto out</th><th className="num">On hold</th><th className="num">Senders</th><th className="num">Layers</th></tr></thead>
          <tbody>{data.top.map((a: any) => <tr key={a.acct}><td>{acctLink(a.acct)}</td><td>{a.bank ?? ""}</td><td className="num"><strong>{a.acks}</strong></td><td className="num">{inr(a.received)}</td><td className="num">{inr(a.sent)}</td><td className="num">{inr(a.cash_out)}</td><td className="num">{inr(a.held)}</td><td className="num">{a.senders}</td><td className="num">{a.min_layer ?? "—"}–{a.max_layer ?? "—"}</td></tr>)}</tbody>
        </table> : <Empty>No account appears in more than one complaint yet.</Empty>}
      </div>
      {data.nodal?.length > 0 && <div className="card scroll">
        <h3>Nodal / merchant pool accounts <span className="r">intermediaries: trace the merchant behind them</span></h3>
        <table><thead><tr><th>Account</th><th>Bank</th><th className="num">Complaints</th><th className="num">Received (disputed)</th><th className="num">Senders</th><th className="num">Nodal-flagged transfers in</th></tr></thead>
          <tbody>{data.nodal.map((a: any) => <tr key={a.acct}><td>{acctLink(a.acct)}</td><td>{a.bank ?? ""}</td><td className="num">{a.acks}</td><td className="num">{inr(a.received)}</td><td className="num">{a.senders}</td><td className="num">{a.nodal_in} of {a.recv_rows}</td></tr>)}</tbody></table>
      </div>}
      <div className="card">
        <h3>Imported files <span className="r">{data.imported} imported · {data.failed} failed · last {data.last_import?.slice(0, 16).replace("T", " ") ?? "—"} UTC</span></h3>
        <button className="btn sm" onClick={() => setShowFiles(!showFiles)}>{showFiles ? "Hide" : "Show"} file list with SHA-256</button>
        {showFiles && <Files />}
        {(me?.role === "supervisor" || me?.role === "administrator") && <ImportBox running={im?.running} />}
      </div>
    </div>
  );
}

function Files() {
  const { data } = useQuery({ queryKey: ["ncrp", "files"], queryFn: () => api<any[]>("/ncrp/files") });
  if (!data) return <Spin />;
  return (
    <div className="scroll" style={{ maxHeight: 360, marginTop: 8 }}>
      <table><thead><tr><th>File</th><th>Type</th><th>Status</th><th className="num">Rows</th><th>SHA-256</th></tr></thead>
        <tbody>{data.map((f) => <tr key={f.id}><td className="mono">{f.name}</td><td>{f.kind === "register" ? "complaint register" : "money-trail workbook"}</td><td>{f.status === "imported" ? "imported" : <span className="chip bad" title={f.error}>failed</span>}{f.error && <div className="faint" style={{ fontSize: 11.5 }}>{f.error}</div>}</td><td className="num">{f.rows.toLocaleString("en-IN")}</td><td className="mono faint" style={{ fontSize: 11 }} title={f.sha256}>{f.sha256.slice(0, 16)}…</td></tr>)}</tbody></table>
    </div>
  );
}

function ImportBox({ running }: { running?: boolean }) {
  const [folder, setFolder] = useState("");
  const toast = useToast();
  const qc = useQueryClient();
  const start = async () => {
    try { const r = await api("/ncrp/import", { body: { folder } }); toast(`Import started: ${r.files} files`); qc.invalidateQueries({ queryKey: ["ncrp"] }); }
    catch (e: any) { toast(e.message); }
  };
  return (
    <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <span className="faint">Import a folder on this computer (.xlsx trail exports, records_*.csv registers; files already imported are skipped):</span>
      <input className="inp" style={{ flex: 1, minWidth: 260 }} placeholder="C:\path\to\folder" value={folder} onChange={(e) => setFolder(e.target.value)} />
      <button className="btn pri" disabled={running || !folder.trim()} onClick={start}>Import</button>
    </div>
  );
}

// ---------------------------------------------------------------- search results
function Results({ q }: { q: string }) {
  const { data, error } = useQuery({ queryKey: ["ncrp", "search", q], queryFn: () => api(`/ncrp/search?q=${encodeURIComponent(q)}`) });
  if (error) return <div className="banner bad">{(error as Error).message}</div>;
  if (!data) return <Spin />;
  const none = !data.accounts.length && !data.acks.length && !data.utrs.length && !data.complainants.length;
  if (none) return <Empty>Nothing in the imported NCRP records matches “{q}”.</Empty>;
  return (
    <div className="stackv">
      {data.accounts.length > 0 && <div className="card scroll"><h3>Accounts and UPI IDs <span className="r">{data.accounts.length}{data.accounts.length >= 25 ? "+ (narrow the search)" : ""}</span></h3>
        <table><thead><tr><th>Account / UPI ID</th><th>Bank</th><th className="num">Complaints</th><th className="num">Received</th><th className="num">Sent on</th><th className="num">Cash out</th><th className="num">On hold</th></tr></thead>
          <tbody>{data.accounts.map((a: any) => <tr key={a.acct}><td>{acctLink(a.acct)}{a.is_nodal ? <span className="chip inf" style={{ marginLeft: 6 }}>nodal</span> : null}{a.in_register ? <span className="chip inf" style={{ marginLeft: 6 }}>in register</span> : null}</td><td>{a.bank ?? ""}</td><td className="num">{a.acks}</td><td className="num">{inr(a.received)}</td><td className="num">{inr(a.sent)}</td><td className="num">{inr(a.cash_out)}</td><td className="num">{inr(a.held)}</td></tr>)}</tbody></table></div>}
      {data.acks.length > 0 && <div className="card"><h3>Acknowledgements</h3>{data.acks.map((a: any) => <div key={a.ack}>{ackLink(a.ack)} <span className="faint">{a.rows} rows</span></div>)}</div>}
      {data.utrs.length > 0 && <div className="card"><h3>UTR found in</h3>{data.utrs.map((a: any, i: number) => <div key={i}><Link className="mono" to={`/ncrp?ack=${a.ack}&utr=${encodeURIComponent(q)}`}>{a.ack}</Link> <span className="faint">{a.source === "register" ? "complaint register" : "money trail"}</span></div>)}</div>}
      {data.complainants.length > 0 && <div className="card scroll"><h3>Complainants</h3>
        <table><thead><tr><th>Acknowledgement</th><th>Complainant</th><th>District / PS</th><th className="num">Amount</th><th>Status</th></tr></thead>
          <tbody>{data.complainants.map((c: any, i: number) => <tr key={i}><td>{ackLink(c.ack)}</td><td>{c.complainant_name} <span className="mono faint">{c.complainant_mobile}</span></td><td>{c.district_ps}</td><td className="num">{inr(c.total)}</td><td>{c.status}</td></tr>)}</tbody></table></div>}
    </div>
  );
}

// ---------------------------------------------------------------- account
function UnmaskToggle({ data, unmask, setUnmask }: { data: any; unmask: boolean; setUnmask: (v: boolean) => void }) {
  if (!data.can_unmask) return null;
  return <button className="btn sm" onClick={() => setUnmask(!unmask)} title="Complainant mobiles and bank-staff contacts; showing them is logged">{unmask ? "Mask contacts" : "Show contacts (logged)"}</button>;
}

function Section({ title, right, children, empty }: { title: ReactNode; right?: ReactNode; children: ReactNode; empty?: boolean }) {
  return <div className="card scroll"><h3>{title} {right && <span className="r">{right}</span>}</h3>{empty ? <div className="mute">None.</div> : children}</div>;
}

function Account({ acct }: { acct: string }) {
  const [unmask, setUnmask] = useState(false);
  const { data, error } = useQuery({ queryKey: ["ncrp", "acct", acct, unmask], queryFn: () => api(`/ncrp/account?acct=${encodeURIComponent(acct)}${unmask ? "&unmask=1" : ""}`) });
  if (error) return <div className="banner bad">{(error as Error).message}</div>;
  if (!data) return <Spin />;
  if (!data.found) return <Empty>Account {acct} is not in the imported NCRP records. <Link to={`/ncrp?q=${encodeURIComponent(acct)}`}>Search for a partial match</Link>.</Empty>;
  const s = data.summary ?? { acks: data.complaints.length, received: 0, sent: 0, cash_out: 0, held: 0, senders: 0, receivers: 0 };
  return (
    <div className="stackv">
      <div className="banner" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <span className="mono" style={{ fontSize: 16, fontWeight: 650 }}>{data.acct}</span>
        {data.summary?.is_nodal ? <span className="chip warn">nodal / merchant pool account</span> : null}
        {data.banks.slice(0, 4).map((b: any, i: number) => <span key={i} className="chip">{b.bank}{b.ifsc ? ` · ${b.ifsc}` : ""}</span>)}
        {data.cases.map((c: any) => <Link key={c.case_id} className="chip acc" to={`/cases/${c.case_id}/risk/${c.account_id}`}>also in case {c.case_no} · {c.holder}</Link>)}
        <span style={{ flex: 1 }} /><UnmaskToggle data={data} unmask={unmask} setUnmask={setUnmask} />
      </div>
      <div className="g g4">
        <div className={`tile ${s.acks >= 2 ? "acc" : ""}`}><div className="l">NCRP complaints</div><div className="v">{s.acks}</div><div className="s">layers {s.min_layer ?? "—"}–{s.max_layer ?? "—"}</div></div>
        <div className="tile"><div className="l">Received in trails</div><div className="v">{inrShort(s.received)}</div><div className="s">from {s.senders} account(s)</div></div>
        <div className="tile"><div className="l">Sent on</div><div className="v">{inrShort(s.sent)}</div><div className="s">to {s.receivers} account(s)</div></div>
        <div className="tile"><div className="l">Cash / crypto out · on hold</div><div className="v">{inrShort(s.cash_out)}</div><div className="s">{inr(s.held)} put on hold</div></div>
      </div>
      {data.signals.length > 0 && <div className="card"><h3>Indicators <span className="r">counts from the rows below · leads for the officer, not findings</span></h3>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>{data.signals.map((g: any, i: number) => <div key={i}><span className={`chip ${LEVEL[g.level]}`}>{g.label}</span> <span className="faint">{g.detail}</span></div>)}</div></div>}
      <ChairPanel acct={data.acct} />
      <Section title="Complaints this account appears in" right={`${data.complaints.length}`} empty={!data.complaints.length}>
        <table><thead><tr><th>Acknowledgement</th><th>Layer</th><th className="num">Received</th><th className="num">Sent on</th><th className="num">Cash out</th><th className="num">On hold</th><th>First seen</th><th>District / PS</th><th>Status</th></tr></thead>
          <tbody>{data.complaints.map((c: any) => <tr key={c.ack}><td>{ackLink(c.ack)}</td><td>{c.min_layer === c.max_layer ? c.min_layer : `${c.min_layer}–${c.max_layer}`}</td><td className="num">{inr(c.received)}</td><td className="num">{inr(c.sent)}</td><td className="num">{inr(c.cash_out)}</td><td className="num">{inr(c.held)}</td><td>{d(c.first_seen)}</td><td>{c.register?.district_ps ?? <span className="faint">not in register</span>}</td><td>{c.register?.status ?? ""}</td></tr>)}</tbody></table>
      </Section>
      <div className="g g2">
        <Section title="Paid by (senders)" right="top 25 by amount" empty={!data.senders.length}>
          <table><thead><tr><th>Account</th><th className="num">Txns</th><th className="num">Amount</th><th className="num">Complaints</th></tr></thead>
            <tbody>{data.senders.map((x: any) => <tr key={x.acct}><td>{acctLink(x.acct)}</td><td className="num">{x.n}</td><td className="num">{inr(x.amount)}</td><td className="num">{x.acks}</td></tr>)}</tbody></table>
        </Section>
        <Section title="Paid to (receivers)" right="top 25 by amount" empty={!data.receivers.length}>
          <table><thead><tr><th>Account</th><th>Bank</th><th className="num">Txns</th><th className="num">Amount</th></tr></thead>
            <tbody>{data.receivers.map((x: any) => <tr key={x.acct}><td>{acctLink(x.acct)}</td><td>{x.bank}</td><td className="num">{x.n}</td><td className="num">{inr(x.amount)}</td></tr>)}</tbody></table>
        </Section>
      </div>
      <TrailTable title="Money in (credited to this account)" rows={data.inflows} side="from" />
      <TrailTable title="Money out (transferred on by this account)" rows={data.outflows} side="to" />
      <ActionTable title="Bank actions on this account (hold, withdrawals, refunds …)" rows={data.actions} />
      {data.register.length > 0 && <RegisterTable title="Complaint-register rows naming this account" rows={data.register} />}
    </div>
  );
}

// ---------------------------------------------------------------- the Council Chair's verdict
const VERDICT_CHIP: Record<string, string> = { likely_mule: "bad", watch: "warn", victim: "ok", intermediary: "inf", insufficient_data: "inf" };

function ChairPanel({ acct }: { acct: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: last } = useQuery({ queryKey: ["ncrp", "chair", acct], queryFn: () => api(`/ncrp/chair?acct=${encodeURIComponent(acct)}`) });
  const [busy, setBusy] = useState(false);
  const [showFacts, setShowFacts] = useState(false);
  const ask = async (fresh: boolean) => {
    setBusy(true);
    try { const r = await api("/ncrp/chair", { body: { acct, fresh } }); qc.setQueryData(["ncrp", "chair", acct], r); }
    catch (e: any) { toast(e.message); }
    finally { setBusy(false); }
  };
  const v = last?.verdict;
  const facts = new Map<string, string>((last?.facts ?? []).map((f: any) => [f.id, f.text]));
  const cite = (ids: string[]) => ids.map((c) => <span key={c} className="chip" title={facts.get(c)} style={{ marginLeft: 4, fontSize: 11 }}>{c}</span>);
  const reason = (x: any, i: number) => <li key={i} style={{ opacity: x.grounded ? 1 : 0.5 }} title={x.grounded ? "" : "Cites no fact in the brief: ungrounded"}>{x.text}{cite(x.cites)}{!x.grounded && <span className="chip inf" style={{ marginLeft: 4 }}>ungrounded</span>}</li>;
  return (
    <div className="card">
      <h3>Council Chair's verdict <span className="r">{last ? `${last.model} · ${last.created_at.slice(0, 16).replace("T", " ")} UTC${last.duration_ms ? ` · ${Math.round(last.duration_ms / 1000)} s` : ""}` : "local AI · second opinion"}</span></h3>
      {!last && !busy && <div className="mute" style={{ marginBottom: 8 }}>The Chair reads the numbered facts about this account (built from the rows on this page) and says whether it looks like a mule, with reasons that cite those facts.</div>}
      {busy && <div className="banner acc"><span className="spin" /> The Chair is reviewing the facts (a local 3B model: about 20–90 seconds)…</div>}
      {last?.error && !v && <div className="banner bad">The Chair gave no valid verdict: {last.error}</div>}
      {v && <div className="stackv">
        <div className="banner warn" style={{ margin: 0 }}>AI inference, not evidence. {last.note}</div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <span className={`chip ${VERDICT_CHIP[v.verdict]}`} style={{ fontSize: 15, padding: "4px 10px" }}>{v.label}</span>
          <span className="faint">confidence {v.confidence}</span>
          {last.ungrounded > 0 && <span className="chip inf">{last.ungrounded} ungrounded point(s) greyed</span>}
        </div>
        <div>{v.summary}</div>
        {last.rule && <div className={`banner ${last.rule.agrees ? "" : "warn"}`} style={{ margin: 0 }}>
          Rule check (same checklist computed in code, step {last.rule.step}): <strong>{last.rule.label}</strong>, {last.rule.why}. {last.rule.agrees ? "The Chair agrees." : "The Chair departs from the rule check: read its summary for why, and weigh both."}
        </div>}
        {last.first_verdict && <div className="faint" style={{ fontSize: 12.5 }}>First answer was “{last.first_verdict}”; it failed a hard-fact check and the Chair reconsidered.</div>}
        {last.contradictions.map((c: string, i: number) => <div key={i} className="banner bad" style={{ margin: 0 }}>Check failed: {c}</div>)}
        <div className="g g2">
          <div><strong>Reasons</strong><ul style={{ margin: "4px 0 0 18px" }}>{v.reasons.map(reason)}</ul></div>
          <div><strong>Against this verdict</strong><ul style={{ margin: "4px 0 0 18px" }}>{v.against.length ? v.against.map(reason) : <li className="mute">none given</li>}</ul></div>
        </div>
        {v.next_steps?.length > 0 && <div><strong>Next steps for the officer</strong><ol style={{ margin: "4px 0 0 18px" }}>{v.next_steps.map((s: string, i: number) => <li key={i}>{s}</li>)}</ol></div>}
        {last.removed_steps?.length > 0 && <div className="faint" style={{ fontSize: 12.5 }}>Removed {last.removed_steps.length} suggested step(s) that would alert the account holder: “{last.removed_steps.join("”, “")}”</div>}
        <div><button className="btn sm" onClick={() => setShowFacts(!showFacts)}>{showFacts ? "Hide" : "Show"} the {facts.size} facts the Chair was given</button>
          {showFacts && <ol style={{ margin: "6px 0 0 18px", fontSize: 13 }}>{[...facts].map(([id, t]) => <li key={id} value={Number(id.slice(1))}><span className="mono faint">{id}</span> {t}</li>)}</ol>}</div>
      </div>}
      <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
        <button className="btn pri" disabled={busy} onClick={() => ask(false)}>{v ? "Ask again (uses the saved answer if the facts are unchanged)" : "Ask the Chair: mule or not?"}</button>
        {v && <button className="btn" disabled={busy} onClick={() => ask(true)}>Fresh verdict</button>}
      </div>
    </div>
  );
}

function TrailTable({ title, rows, side, hl }: { title: string; rows: any[]; side: "from" | "to" | "both"; hl?: string | null }) {
  return (
    <Section title={title} right={`${rows.length}${rows.length >= 1000 ? "+ (first 1000)" : ""} rows`} empty={!rows.length}>
      <table><thead><tr><th>Ack</th><th className="num">Layer</th>{side !== "to" && <th>From account</th>}{side !== "from" && <th>To account</th>}{side !== "from" && <th>Bank · IFSC</th>}<th>Date (IST)</th><th>UTR in → out</th><th className="num">Amount</th><th className="num">Disputed</th><th>Reported by</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id} className={hl && (r.from_utr === hl || r.to_utr === hl) ? "sel" : ""} style={hl && (r.from_utr === hl || r.to_utr === hl) ? { background: "var(--accbg)" } : undefined}>
          <td>{ackLink(r.ack)}</td><td className="num">{r.layer ?? "—"}</td>
          {side !== "to" && <td>{acctLink(r.from_acct)}</td>}
          {side !== "from" && <td>{acctLink(r.to_acct)}</td>}
          {side !== "from" && <td style={{ fontSize: 12.5 }}>{r.to_bank}{r.ifsc ? <span className="mono faint"> · {r.ifsc}</span> : null}</td>}
          <td>{d(r.txn_date)}</td><td className="mono" style={{ fontSize: 11.5 }}>{r.from_utr ?? "—"} → {r.to_utr ?? "—"}</td>
          <td className="num">{inr(r.amount)}</td><td className="num">{inr(r.disputed)}</td><td style={{ fontSize: 12.5 }}>{r.action_bank}</td></tr>)}</tbody></table>
    </Section>
  );
}

function ActionTable({ title, rows }: { title: string; rows: any[] }) {
  return (
    <Section title={title} right={`${rows.length}${rows.length >= 1000 ? "+ (first 1000)" : ""} rows`} empty={!rows.length}>
      <table><thead><tr><th>Action</th><th>Ack</th><th>Account</th><th className="num">Layer</th><th>Date (IST)</th><th className="num">Amount</th><th className="num">Disputed</th><th>Details</th><th>Bank</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}><td>{r.kind_label}</td><td>{ackLink(r.ack)}</td><td>{acctLink(r.from_acct)}</td><td className="num">{r.layer ?? "—"}</td><td>{d(r.txn_date)}</td><td className="num">{inr(r.amount)}</td><td className="num">{inr(r.disputed)}</td>
          <td style={{ fontSize: 12, maxWidth: 360 }}>{r.extra ? Object.entries(r.extra).map(([k, v]) => <div key={k}><span className="faint">{k}:</span> {String(v)}</div>) : null}{r.remarks && <div className="faint">{r.remarks}</div>}</td><td style={{ fontSize: 12.5 }}>{r.action_bank}</td></tr>)}</tbody></table>
    </Section>
  );
}

function RegisterTable({ title, rows }: { title: string; rows: any[] }) {
  return (
    <Section title={title} right={`${rows.length}`}>
      <table><thead><tr><th>Acknowledgement</th><th>District / PS</th><th>Complainant</th><th>Bank · account</th><th>UTRs</th><th className="num">Total</th><th>Entered</th><th>Status</th><th>Action by</th></tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}><td>{ackLink(r.ack)}</td><td>{r.district_ps}</td><td>{r.complainant_name} <span className="mono faint">{r.complainant_mobile}</span></td><td style={{ fontSize: 12.5 }}>{r.banks}<div>{acctLink(r.account)}</div></td>
          <td className="mono" style={{ fontSize: 11.5, maxWidth: 220 }}>{r.utrs}</td><td className="num">{inr(r.total)}</td><td>{d(r.entry_date)}</td><td>{r.status}<div className="faint" style={{ fontSize: 12 }}>{r.action_date}</div></td><td style={{ fontSize: 12, maxWidth: 260 }}>{r.action_by}</td></tr>)}</tbody></table>
    </Section>
  );
}

// ---------------------------------------------------------------- acknowledgement
function Ack({ ack, utr }: { ack: string; utr: string | null }) {
  const [unmask, setUnmask] = useState(false);
  const { data, error } = useQuery({ queryKey: ["ncrp", "ack", ack, unmask], queryFn: () => api(`/ncrp/ack/${encodeURIComponent(ack)}${unmask ? "?unmask=1" : ""}`) });
  if (error) return <div className="banner bad">{(error as Error).message}</div>;
  if (!data) return <Spin />;
  if (!data.found) return <Empty>Acknowledgement {ack} is not in the imported NCRP records.</Empty>;
  const disputed = data.layers.find((l: any) => l.layer === 1)?.disputed ?? null;
  return (
    <div className="stackv">
      <div className="banner" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <span>Acknowledgement <span className="mono" style={{ fontSize: 16, fontWeight: 650 }}>{data.ack}</span></span>
        {data.files.map((f: any) => <span key={f.sha256} className="chip" title={`SHA-256 ${f.sha256}`}>{f.name}</span>)}
        <span style={{ flex: 1 }} /><UnmaskToggle data={data} unmask={unmask} setUnmask={setUnmask} />
      </div>
      <div className="g g4">
        <div className="tile"><div className="l">Bank-action rows</div><div className="v">{data.total_rows.toLocaleString("en-IN")}</div><div className="s">{data.kinds.length} action types</div></div>
        <div className="tile"><div className="l">Layers in the trail</div><div className="v">{data.layers.length}</div><div className="s">{data.layers.reduce((s: number, l: any) => s + l.accounts, 0)} receiving accounts</div></div>
        <div className="tile"><div className="l">Disputed at layer 1</div><div className="v">{inrShort(disputed ?? 0)}</div><div className="s">transaction amount {inr(data.layers.find((l: any) => l.layer === 1)?.amount)}</div></div>
        <div className={`tile ${data.repeat_accounts.length ? "acc" : ""}`}><div className="l">Accounts also in other complaints</div><div className="v">{data.repeat_accounts.length}</div><div className="s">listed below</div></div>
      </div>
      {data.register.length > 0 && <RegisterTable title="Complaint register" rows={data.register} />}
      <div className="g g2">
        <Section title="What the banks reported" right="rows · amount">
          <table><thead><tr><th>Action</th><th className="num">Rows</th><th className="num">Amount</th><th className="num">Accounts</th></tr></thead>
            <tbody>{data.kinds.map((k: any) => <tr key={k.kind}><td>{k.label}</td><td className="num">{k.rows}</td><td className="num">{inr(k.amount)}</td><td className="num">{k.accounts}</td></tr>)}</tbody></table>
        </Section>
        <Section title="Trail by layer" right="layer 1 = paid by the complainant">
          <table><thead><tr><th className="num">Layer</th><th className="num">Transfers</th><th className="num">Amount</th><th className="num">Receiving accounts</th></tr></thead>
            <tbody>{data.layers.map((l: any) => <tr key={l.layer ?? "x"}><td className="num">{l.layer ?? "—"}</td><td className="num">{l.rows}</td><td className="num">{inr(l.amount)}</td><td className="num">{l.accounts}</td></tr>)}</tbody></table>
        </Section>
      </div>
      {data.repeat_accounts.length > 0 && <Section title="Accounts in this trail that also appear in other complaints" right="cross-complaint leads">
        <table><thead><tr><th>Account</th><th>Bank</th><th className="num">Complaints</th><th className="num">Received (all complaints)</th></tr></thead>
          <tbody>{data.repeat_accounts.map((a: any) => <tr key={a.acct}><td>{acctLink(a.acct)}{a.is_nodal ? <span className="chip inf" style={{ marginLeft: 6 }}>nodal</span> : null}</td><td>{a.bank}</td><td className="num"><strong>{a.acks}</strong></td><td className="num">{inr(a.received)}</td></tr>)}</tbody></table>
      </Section>}
      <TrailTable title={`Money trail${data.transfers_truncated ? " (first 2000 transfers)" : ""}`} rows={data.transfers} side="both" hl={utr} />
      <ActionTable title="Holds, withdrawals and other bank actions" rows={data.actions} />
    </div>
  );
}
