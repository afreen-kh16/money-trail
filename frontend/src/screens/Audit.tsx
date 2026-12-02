// Audit: hash-chained log with chain verification.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { Head, Spin } from "../components/ui";

export default function Audit() {
  const { data, error } = useQuery({ queryKey: ["audit"], queryFn: () => api<any[]>("/audit?limit=300") });
  const [v, setV] = useState<any>(null);
  const [filter, setFilter] = useState("");
  if (error) return <div className="banner bad">{(error as Error).message} — the audit log is for auditors and supervisors.</div>;
  if (!data) return <Spin />;
  const rows = data.filter((r) => !filter || `${r.action} ${r.user_name} ${r.target} ${r.case_id}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <>
      <Head crumb="Audit" title="Audit log" sub="append-only · each entry hashed with the previous entry's hash">
        <input className="inp" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 200 }} />
        <button className="btn pri" onClick={async () => setV(await api("/audit/verify"))}>Verify chain</button>
      </Head>
      {v && <div className={`banner ${v.ok ? "acc" : "bad"}`}>{v.ok ? `Chain intact: ${v.entries} entries verified · head ${v.head.slice(0, 16)}…` : `Chain BROKEN at entry ${v.broken_at}: stored hash does not match the recomputed hash.`}</div>}
      <div className="card scroll">
        <table><thead><tr><th className="num">#</th><th>Time (UTC)</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th><th>Hash</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.seq}><td className="num">{r.seq}</td><td className="mono" style={{ fontSize: 12 }}>{r.at.replace("T", " ").slice(0, 19)}</td><td>{r.user_name ?? "system"} <span className="faint">{r.role}</span></td><td>{r.action}</td><td className="mono" style={{ fontSize: 12 }}>{r.target ?? ""}</td><td className="mono faint" style={{ fontSize: 11, maxWidth: 360 }}>{JSON.stringify(r.detail).slice(0, 140)}</td><td className="mono faint" style={{ fontSize: 11 }} title={`prev ${r.prev_hash}`}>{r.hash.slice(0, 10)}…</td></tr>)}</tbody></table>
      </div>
    </>
  );
}
