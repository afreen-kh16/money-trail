// S12 Reports and evidence pack: section picker, masking, hash report, PDF/Excel export.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, authUrl } from "../api/client";
import { Head, Spin, useToast } from "../components/ui";
import { useCaseId } from "../components/Shell";

const SECTIONS: Array<[string, string, string]> = [
  ["summary", "Case summary", "complaint, victim UTRs, loss, located share"],
  ["trail", "Money trail, facts only", "hop table with both evidence references"],
  ["risk", "Account risk profiles", "bands with reasons and rows"],
  ["infra", "Infrastructure findings", "confidence and 'indicative' labels"],
  ["intel", "Domain and IP intelligence", "RDAP/WHOIS, DNS (A, AAAA, NS, MX, TXT, CNAME), passive DNS, CT, subdomains, IP/ASN/hosting/VPN/Tor"],
  ["transactions", "Normalised transactions", "every statement row in one schema, with its source file, page and line"],
  ["timeline", "Timeline in UTC and IST", ""],
  ["requests", "Requests and replies log", "app"],
  ["fixes", "Officer fixes to rows", "app · every override with reason"],
  ["hash", "Hash report", "app · Section 63 BSA certificate support"],
  ["annex", "Annex: inferences", "marked 'not evidence'"],
];

export default function Reports() {
  const id = useCaseId();
  const toast = useToast();
  const { data: hr } = useQuery({ queryKey: ["hash", id], queryFn: () => api(`/cases/${id}/hash-report`) });
  const { data: history, refetch } = useQuery({ queryKey: ["reports", id], queryFn: () => api<any[]>(`/cases/${id}/reports`) });
  const [sec, setSec] = useState<string[]>(SECTIONS.filter(([k]) => k !== "annex").map(([k]) => k));
  const [masked, setMasked] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pack, setPack] = useState<any>(null);
  if (!hr) return <Spin />;
  const gen = async (formats: string[]) => {
    setBusy(true);
    try { const p = await api(`/cases/${id}/reports`, { body: { formats, sections: sec, masked } }); setPack(p); refetch(); toast("Evidence pack generated; every original re-checked against the vault"); }
    catch (e: any) { toast(e.message); } finally { setBusy(false); }
  };
  const bad = hr.files.filter((f: any) => f.vault_check !== "Match");
  return (
    <>
      <Head crumb="Reports › Case" title="Evidence pack">
        <button className="btn" disabled={busy} onClick={() => gen(["xlsx"])}>Generate Excel</button>
        <button className="btn pri" disabled={busy} onClick={() => gen(["pdf", "xlsx"])}>{busy ? <Spin /> : null} Generate PDF + Excel</button>
      </Head>
      {bad.length > 0 && <div className="banner bad">Export blocked: {bad.map((b: any) => b.label).join(", ")} no longer match the vault hash.</div>}
      <div className="g g12">
        <div className="stackv">
          <div className="card">
            <h3>Sections</h3>
            {SECTIONS.map(([k, l, d]) => <label key={k} className="check"><input type="checkbox" checked={sec.includes(k)} onChange={() => setSec((s) => s.includes(k) ? s.filter((x) => x !== k) : [...s, k])} /><span>{l}<div className="faint" style={{ fontSize: 12 }}>{d}</div></span></label>)}
            <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>Facts only by default. The engine renders the case report; the app adds the hash report, requests log, fixes and the optional inferences annex.</div>
          </div>
          <div className="card">
            <h3>Account numbers</h3>
            <label className="check"><input type="radio" checked={masked} onChange={() => setMasked(true)} /><span>Masked <div className="faint" style={{ fontSize: 12 }}>for internal sharing (default)</div></span></label>
            <label className="check"><input type="radio" checked={!masked} disabled={!hr.can_unmask} onChange={() => setMasked(false)} /><span>Full, court copy <div className="faint" style={{ fontSize: 12 }}>{hr.can_unmask ? "the officer's choice; logged" : "only the case officer or supervisor"}</div></span></label>
          </div>
        </div>
        <div className="stackv">
          {pack && <div className="card sel">
            <h3>Pack {pack.pack_id} · {pack.masked ? "masked" : "FULL court copy"}</h3>
            <div className="acts" style={{ marginBottom: 8 }}><a className="btn pri" href={authUrl(`/cases/${id}/reports/${pack.pack_id}/${pack.zip.name}`)}>Download pack (.zip)</a><span className="mono faint" style={{ fontSize: 11.5 }}>SHA-256 {pack.zip.sha256.slice(0, 16)}…</span></div>
            <table><thead><tr><th>File</th><th>Kind</th><th>SHA-256</th></tr></thead><tbody>{pack.files.map((f: any) => <tr key={f.name}><td><a href={authUrl(`/cases/${id}/reports/${pack.pack_id}/${f.name}`)} target="_blank" rel="noreferrer">{f.name}</a></td><td>{f.kind}</td><td className="mono" style={{ fontSize: 11.5 }}>{f.sha256.slice(0, 12)}…</td></tr>)}</tbody></table>
            <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>Run {pack.manifest.run_id} · engine {pack.manifest.engine_version} · contract {pack.manifest.contract_version} · {pack.manifest.case_memory_version}: regenerable exactly.</div>
          </div>}
          <div className="card scroll">
            <h3>Hash report <span className="r">supports the certificate under Section 63, Bharatiya Sakshya Adhiniyam</span></h3>
            <table><thead><tr><th>File</th><th>Received from</th><th>Received</th><th>SHA-256</th><th className="num">Rows</th><th>Vault check</th></tr></thead>
              <tbody>{hr.files.map((f: any) => <tr key={f.label}><td><span className="mono">{f.label}</span> {f.name}</td><td>{f.source}</td><td>{f.received_ist}</td><td className="mono" style={{ fontSize: 11.5 }} title={f.sha256}>{f.sha256.slice(0, 8)}…{f.sha256.slice(-8)}</td><td className="num">{f.rows ?? "—"}</td><td>{f.vault_check === "Match" ? <span className="chip ok">Match</span> : <span className="chip bad">MISMATCH</span>}{f.fixes ? <span className="faint"> · {f.fixes} fix(es)</span> : null}</td></tr>)}</tbody></table>
          </div>
          <div className="card"><h3>Export history <span className="r">audited</span></h3>{(history ?? []).map((h) => <div key={h.seq} style={{ fontSize: 13 }}>{h.at.slice(0, 16).replace("T", " ")} UTC · {h.user_id} · {h.action.replace("report.", "")} · {h.detail.files} files</div>)}{!history?.length && <div className="mute">No exports yet.</div>}</div>
        </div>
      </div>
    </>
  );
}
