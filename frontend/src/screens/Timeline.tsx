// S09 Timeline: money and infrastructure events on one UTC/IST timeline, correlations with strength.
import { Fragment, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, ist, utcShort } from "../api/client";
import { Empty, Head, Spin } from "../components/ui";
import { useCaseId } from "../components/Shell";

const KINDS = ["money", "login", "infra", "correlation"];

export default function Timeline() {
  const id = useCaseId();
  const { data } = useQuery({ queryKey: ["timeline", id], queryFn: () => api(`/cases/${id}/timeline`) });
  const [kinds, setKinds] = useState<string[]>(KINDS);
  const [zone, setZone] = useState<"IST" | "UTC">("IST");
  if (!data) return <Spin />;
  const ev = data.events.filter((e: any) => kinds.includes(e.kind));
  let lastDay = "";
  return (
    <>
      <Head crumb="Timeline" title="Money and infrastructure on one timeline" sub={`${ev.length} events`}>
        <div className="layer">{KINDS.map((k) => <button key={k} className={`tog ${kinds.includes(k) ? "on" : ""}`} onClick={() => setKinds((x) => x.includes(k) ? x.filter((y) => y !== k) : [...x, k])}>{k}</button>)}</div>
        <div className="layer"><button className={`tog ${zone === "IST" ? "on" : ""}`} onClick={() => setZone("IST")}>IST</button><button className={`tog ${zone === "UTC" ? "on" : ""}`} onClick={() => setZone("UTC")}>UTC</button></div>
      </Head>
      <div className="banner">Times are stored in UTC with the original time and zone kept. Bank and ISP records in IST are converted before matching.</div>
      <div className="g g21">
        <div className="card">
          {ev.length ? <table><thead><tr><th style={{ width: 190 }}>Time ({zone})</th><th>Event</th><th>Detail</th><th /></tr></thead>
            <tbody>{ev.map((e: any, i: number) => {
              const day = zone === "IST" ? ist(e.ts_utc).slice(0, 5) : e.ts_utc.slice(0, 10);
              const showDay = day !== lastDay; lastDay = day;
              return (<Fragment key={i}>
                {showDay && <tr><td colSpan={4} className="faint" style={{ fontSize: 12, paddingTop: 12 }}><strong>{day}</strong></td></tr>}
                <tr style={{ opacity: e.fact ? 1 : 0.75 }}>
                  <td className="mono" style={{ fontSize: 12 }}>{e.date_only ? "(date)" : zone === "IST" ? ist(e.ts_utc, false) : utcShort(e.ts_utc).slice(11)}<div className="faint">{zone === "IST" ? utcShort(e.ts_utc).slice(11) : ist(e.ts_utc, false)}</div></td>
                  <td><span className={`chip ${e.fact ? "" : "inf"}`}>{e.kind}</span> {e.title}</td>
                  <td style={{ fontSize: 12.5 }}>{e.detail}</td>
                  <td>{e.hop ? <span className="faint">hop {e.hop}</span> : null}</td>
                </tr></Fragment>);
            })}</tbody></table> : <Empty>No events yet.</Empty>}
        </div>
        <div className="card">
          <h3>Correlations</h3>
          {data.correlations.length ? data.correlations.map((c: any) => (
            <div key={c.correlation_id} className={c.strength === "strong" ? "card sel" : "card inf"} style={{ padding: 10, marginBottom: 8 }}>
              <div><span className={`chip ${c.strength === "strong" ? "hi" : c.strength === "rejected" ? "bad" : ""}`}>{c.strength.replace("_", " ")}</span> confidence {c.confidence}</div>
              <div style={{ margin: "4px 0" }}><strong>{c.summary}</strong></div>
              <div className="mute" style={{ fontSize: 12.5 }}>{c.reason}</div>
              {c.events.map((e: any, i: number) => <div key={i} className="mono" style={{ fontSize: 11.5, marginTop: 4 }}>{e.source}: {e.ts_utc} · orig {e.ts_original} {e.tz} · {e.ip}{e.port ? ":" + e.port : ""}</div>)}
              {c.needs?.length ? <div className="warnt" style={{ fontSize: 12.5, marginTop: 4 }}>Needs: {c.needs.join("; ")}</div> : null}
            </div>)) : <div className="mute">Correlations appear when lawful replies (login IPs, ISP logs) are attached.</div>}
          <div className="faint" style={{ fontSize: 12 }}>strong: IP + port (when CGNAT/shared) + |Δt| ≤ τ after UTC, confirmed by the ISP subscriber · supporting: VPN/hosting IP seen in several places · not attributable: Tor · rejected: CGNAT or shared IP without a port match</div>
        </div>
      </div>
    </>
  );
}
