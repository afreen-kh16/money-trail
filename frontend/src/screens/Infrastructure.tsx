// S08 Domain and IP intelligence: registration, DNS, CT certs, related domains, IP/ASN/hosting, shared-infrastructure findings.
import { Fragment, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api, ist, utcShort } from "../api/client";
import { Empty, Head, Spin, useDrawer } from "../components/ui";
import { useCaseId } from "../components/Shell";

export default function Infrastructure() {
  const id = useCaseId();
  const [sp] = useSearchParams();
  const drawer = useDrawer();
  const { data } = useQuery({ queryKey: ["infra", id], queryFn: () => api(`/cases/${id}/infra`) });
  const { data: intel } = useQuery({ queryKey: ["intel", id], queryFn: () => api(`/cases/${id}/intel`) });
  const [selId, setSelId] = useState<string | null>(sp.get("entity"));
  if (!data || !intel) return <Spin />;
  // the case's complaint domains first, then the rest of the unit snapshot
  const rank = new Map<string, number>(intel.domains.map((d: any, i: number) => [d.entity_id, i]));
  const domains = data.entities.filter((e: any) => e.type === "domain" || e.type === "subdomain").sort((x: any, y: any) => (rank.get(x.entity_id) ?? 999) - (rank.get(y.entity_id) ?? 999) || x.display.localeCompare(y.display));
  const ips = data.entities.filter((e: any) => e.type === "ip");
  const sel = data.entities.find((e: any) => e.entity_id === selId) ?? domains[0] ?? ips[0];
  if (!sel) return (<><Head crumb="Infrastructure" title="Domain and IP intelligence" /><Empty>No domains or IPs yet. They come from the complaint, offline snapshots and lawful replies.</Empty></>);
  const rels = data.relations.filter((r: any) => r.from === sel.entity_id || r.to === sel.entity_id);
  const other = (r: any) => data.entities.find((e: any) => e.entity_id === (r.from === sel.entity_id ? r.to : r.from));
  const dom = intel.domains.find((d: any) => d.entity_id === sel.entity_id);
  const ipd = sel.type === "ip" ? intel.ips.find((i: any) => i.ip === sel.value) : null;
  const pick = (value: string) => { const e = data.entities.find((x: any) => x.value === value); if (e) setSelId(e.entity_id); };
  const findings = data.findings.filter((f: any) => f.entity_ids.includes(sel.entity_id));
  const hasRequest = (t: string) => `/cases/${id}/requests?target=${t}`;
  return (
    <>
      <Head crumb="Infrastructure › Case" title={sel.display} sub={sel.type}>
        <button className="btn" onClick={() => drawer({ kind: "entity", caseId: id, entityId: sel.entity_id })}>Shared-infrastructure search</button>
        {sel.type === "domain" && <Link className="btn" to={hasRequest("registrar")}>Request to registrar</Link>}
        {(sel.type === "ip" || sel.type === "domain") && <Link className="btn" to={hasRequest("hosting")}>Request to host</Link>}
      </Head>
      <div className="banner">Passive sources only, from the offline snapshots · {data.gateway.mode} · nothing ever touches the scam site</div>
      <div className="g glist">
        <div className="stackv">
          <div className="card"><h3>Domains</h3>{domains.map((e: any) => <button key={e.entity_id} className={`alertitem ${sel.entity_id === e.entity_id ? "acc" : ""}`} onClick={() => setSelId(e.entity_id)}><strong>{e.display}</strong><div className="faint" style={{ fontSize: 12 }}>{intel.domains.find((d: any) => d.entity_id === e.entity_id)?.in_complaint ? "named in a complaint" : e.type}{e.attributes?.registrar ? ` · ${e.attributes.registrar}` : ""}</div></button>)}</div>
          <div className="card"><h3>IPs</h3>{ips.map((e: any) => <button key={e.entity_id} className={`alertitem ${sel.entity_id === e.entity_id ? "acc" : ""}`} onClick={() => setSelId(e.entity_id)}><strong className="mono">{e.display}</strong><div className="faint" style={{ fontSize: 12 }}>{e.attributes?.ip_type ?? e.attributes?.provider ?? ""}{e.is_intermediary ? ` · ${e.intermediary_kind}` : ""}</div></button>)}</div>
        </div>
        <div className="stackv">
          {findings.map((f: any) => <div key={f.finding_id} className="banner acc" style={{ display: "block" }}><strong>{({ origin_leak: "Origin leak", pivot_domain: "Pivot domain", cross_case_infra: "Shared infrastructure found", registrant_matches_complaint: "Registrant matches complaint" } as any)[f.kind] ?? f.kind}</strong> · confidence {f.confidence}<div>{f.summary}</div></div>)}
          <div className="g g2">
            {dom && <DomainCards d={dom} onPick={pick} />}
            {ipd && <div className="card">
              <h3>IP and hosting · {ipd.ip}</h3>
              <div className="kv">
                <span>Version</span><span>{ipd.version}</span>
                <span>ASN</span><span>{ipd.asn ?? "—"} {ipd.as_name ? `· ${ipd.as_name}` : ""}</span>
                <span>Provider</span><span>{ipd.provider ?? "—"}</span>
                <span>Type</span><span>{ipd.type ?? "—"}{/vpn|tor|proxy/i.test(ipd.type ?? "") ? <span className="chip warn" style={{ marginLeft: 6 }}>anonymiser</span> : null}</span>
                <span>Region</span><span>{[ipd.region, ipd.country].filter(Boolean).join(", ") || "—"} <span className="chip inf">indicative</span></span>
                <span>Reverse DNS</span><span className="mono">{ipd.reverse_dns ?? "—"}</span>
                {ipd.intermediary && <><span>Intermediary</span><span>{ipd.intermediary} · shared by many users, never linked to a person on its own</span></>}
                {ipd.names.length > 0 && <><span>Names on it</span><span>{ipd.names.map((n: string) => <button key={n} className="ent" onClick={() => pick(n)}>{n}</button>)}</span></>}
                {ipd.note && <><span>Note</span><span>{ipd.note}</span></>}
              </div>
              <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>From {ipd.sources || "the offline snapshot"}. ASN and provider are facts of the snapshot; region and VPN/Tor attribution are indicative.</div>
            </div>}
            <div className="card">
              <h3>Relations <span className="r">solid = fact · dashed = inference</span></h3>
              {rels.length ? rels.map((r: any) => <div key={r.relation_id} className={`card ${r.status === "fact" ? "" : "inf"}`} style={{ padding: 8, marginBottom: 6 }}>{r.type.replace(/_/g, " ")} → <button className="ent" onClick={() => setSelId(other(r)?.entity_id)}>{other(r)?.display ?? (r.from === sel.entity_id ? r.to : r.from)}</button><div className="faint" style={{ fontSize: 12 }}>{r.status} · L(i,j) {r.confidence}{r.valid_from ? ` · ${ist(r.valid_from)}` : ""} · {r.evidence.map((p: any) => `${p.file_name}${p.line ? " L" + p.line : ""}`).join(", ") || "no evidence row"}</div></div>) : <div className="mute">None.</div>}
            </div>
          </div>
          {data.correlations.length > 0 && <div className="card"><h3>Timestamp correlations <span className="r">all times compared in UTC</span></h3>
            {data.correlations.map((c: any) => <div key={c.correlation_id} className={c.strength === "strong" ? "card" : "card inf"} style={{ padding: 9, marginBottom: 6 }}><span className={`chip ${c.strength === "strong" ? "hi" : c.strength === "rejected" ? "bad" : ""}`}>{c.strength.replace("_", " ")}</span> {c.summary}<div className="mute" style={{ fontSize: 12.5 }}>{c.reason}</div>{c.needs?.length ? <div className="warnt" style={{ fontSize: 12.5 }}>Needs: {c.needs.join("; ")}</div> : null}</div>)}
          </div>}
        </div>
      </div>
    </>
  );
}

function DomainCards({ d, onPick }: { d: any; onPick: (v: string) => void }) {
  const KIND: Record<string, string> = { current: "current", historical: "passive DNS", discovered: "subdomain scan (snapshot)" };
  return (
    <>
      <div className="card">
        <h3>Registration · RDAP / WHOIS {d.in_complaint ? <span className="chip warn">named in a complaint</span> : null}</h3>
        <div className="kv">
          <span>Registrar</span><span>{d.registrar ?? "—"}</span>
          <span>Registered</span><span>{d.created?.slice(0, 10) ?? "—"}</span>
          <span>Expires</span><span>{d.expires?.slice(0, 10) ?? "—"}</span>
          <span>Registrant</span><span>{d.registrant_redacted ? "privacy-redacted" : d.registrant_redacted === false ? "shown in RDAP" : "—"}</span>
          {d.model_risk != null && <><span>Domain risk</span><span>{d.model_risk} <span className="chip inf">M9 model inference</span></span></>}
          {d.lawful.map((l: any, i: number) => <Fragment key={i}><span>{l.what}</span><span>{l.value} <span className="chip inf">obtained via legal process (simulated)</span></span></Fragment>)}
        </div>
        <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>From {d.sources || "the RDAP snapshot"}.</div>
      </div>
      <div className="card">
        <h3>DNS records <span className="r">A · AAAA · NS · MX · TXT · CNAME, current and historical</span></h3>
        {d.dns.length ? <table><thead><tr><th>Type</th><th>Value</th><th>Seen</th><th>Source</th></tr></thead><tbody>{d.dns.map((r: any, i: number) => (
          <tr key={i} style={{ opacity: r.kind === "historical" ? 0.8 : 1 }}><td>{r.type}</td><td className="mono"><button className="ent" onClick={() => onPick(r.value.replace(/^ip4:/, ""))}>{r.value}</button></td><td className="faint" style={{ fontSize: 12 }}>{r.seen || "—"}</td><td className="faint" style={{ fontSize: 12 }}>{KIND[r.kind]}{r.note ? ` · ${r.note}` : ""}</td></tr>))}</tbody></table> : <div className="mute">No DNS records in the snapshot.</div>}
      </div>
      <div className="card">
        <h3>Certificate Transparency <span className="r">{d.certificates.length} certificate(s)</span></h3>
        {d.certificates.length ? d.certificates.map((c: any) => <div key={c.id} style={{ marginBottom: 6, fontSize: 13 }}><span className="mono">{c.id}</span> · {c.logged_at.slice(0, 10)} · {c.issuer}<div className="faint" style={{ fontSize: 12 }}>CN {c.common_name}{c.other_names.length ? <> · also on it: {c.other_names.map((n: string, i: number) => <Fragment key={n}>{i ? ", " : ""}<button className="ent" onClick={() => onPick(n)}>{n}</button></Fragment>)}</> : null}</div></div>) : <div className="mute">None in the snapshot.</div>}
      </div>
      <div className="card">
        <h3>Subdomains and related domains</h3>
        {d.subdomains.map((s: any) => <div key={s.name} style={{ fontSize: 13 }}><button className="ent" onClick={() => onPick(s.name)}>{s.name}</button> → <span className="mono">{s.ips.join(", ") || "—"}</span>{s.note ? <span className="faint"> · {s.note}</span> : null}</div>)}
        {d.related.map((r: any) => <div key={r.domain} className="inference" style={{ marginTop: 6 }}><div className="lbl">Inference · link score {r.score != null ? Number(r.score).toFixed(2) : "—"}</div><button className="ent" onClick={() => onPick(r.domain)}>{r.domain}</button>{r.via ? <div className="faint" style={{ fontSize: 12 }}>{r.via}</div> : null}</div>)}
        {!d.subdomains.length && !d.related.length && <div className="mute">None.</div>}
      </div>
    </>
  );
}
