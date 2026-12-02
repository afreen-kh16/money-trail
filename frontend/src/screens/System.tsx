// System status and Engine health: engine mode and versions (M1–M10), Ollama, gateway, queue, eval report.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { Head, Spin, useToast } from "../components/ui";
import { useMe } from "../components/Shell";

export default function System() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: me } = useMe();
  const { data } = useQuery({ queryKey: ["system"], queryFn: () => api("/system/status"), refetchInterval: 10000 });
  if (!data) return <Spin />;
  const e = data.engine, c = data.council, ev = data.eval_report;
  const setMode = async (mode: string) => { try { await api("/system/engine", { method: "PUT", body: { mode } }); toast(`Engine mode: ${mode}`); qc.invalidateQueries(); } catch (x: any) { toast(x.message); } };
  return (
    <>
      <Head crumb="System" title="System status" sub="every dependency degrades gracefully" />
      <div className="g g2">
        <div className="card">
          <h3>Analysis engine (Teammate B) <span className={`chip ${e.online ? "ok" : "bad"}`}>{e.online ? "online" : "offline"}</span></h3>
          <div className="kv">
            <span>Mode</span><span>{e.mode}</span><span>Version</span><span>{e.engine_version ?? "—"}</span><span>Contract</span><span>{e.contract_version ?? "—"}</span>
            <span>Case memory</span><span>{e.case_memory_version ?? "—"}</span><span>OCR</span><span>{e.health?.ocr ? [e.health.ocr.paddleocr && "PaddleOCR", e.health.ocr.tesseract && "Tesseract"].filter(Boolean).join(" + ") || "none" : "—"}</span>
            <span>Bands</span><span>{e.rules_only ? "rules only (a model is down)" : "fusion"}</span>
            {e.error && <><span>Error</span><span className="badt">{e.error}</span></>}
          </div>
          {e.health?.notes?.map((n: string) => <div key={n} className="banner" style={{ marginTop: 8 }}>{n}</div>)}
          <table style={{ marginTop: 8 }}><thead><tr><th>Component</th><th>Version</th><th>Loaded</th></tr></thead><tbody>{Object.entries(e.model_versions ?? {}).map(([k, v]: any) => <tr key={k}><td>{k}</td><td className="mono" style={{ fontSize: 12 }}>{v}</td><td>{e.health?.models_loaded?.[k] === false ? <span className="chip warn">no</span> : <span className="chip ok">yes</span>}</td></tr>)}</tbody></table>
          {(me?.role === "supervisor" || me?.role === "administrator") && <div className="acts" style={{ marginTop: 10 }}>{["spawn", "external"].map((m) => <button key={m} className={`btn sm ${e.mode === m ? "pri" : ""}`} onClick={() => setMode(m)}>{m}</button>)}</div>}
        </div>
        <div className="stackv">
          <div className="card">
            <h3>AI Council (Ollama) <span className={`chip ${c.ready ? "ok" : "warn"}`}>{c.ready ? "ready" : "unavailable"}</span></h3>
            <div className="kv"><span>URL</span><span className="mono">{c.url}</span><span>Status</span><span>{c.ollama ? "reachable" : `not reachable (${c.error})`}</span></div>
            <table style={{ marginTop: 8 }}><thead><tr><th>Role</th><th>Model</th><th>Pulled</th></tr></thead><tbody>{c.roles.map((r: any) => <tr key={r.role}><td>{r.role}</td><td className="mono">{r.model}</td><td>{r.available ? <span className="chip ok">yes</span> : <span className="chip warn">no</span>}</td></tr>)}</tbody></table>
          </div>
          <div className="card"><h3>Lookup gateway</h3><div className="kv"><span>Mode</span><span>{data.gateway.mode}</span><span>Live lookups</span><span>{data.gateway.live_note}</span><span>Today</span><span>{data.gateway.lookups_today} lookups · {data.gateway.cache_pct ?? 0}% from cache</span></div></div>
          <div className="card"><h3>Queue</h3>{data.queue.length ? data.queue.map((j: any, i: number) => <div key={i}>{j.label} · {j.state}</div>) : <div className="mute">Idle.</div>}</div>
        </div>
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>Engine health · evaluation report <span className="r">backend/engine/outputs/eval_report.json</span></h3>
        {ev ? <pre className="src" style={{ maxHeight: 400, overflow: "auto" }}>{JSON.stringify(ev, null, 2)}</pre> : <div className="mute">No evaluation report found. The engine writes outputs/eval_report.json when it is rebuilt (`python -m src.cli eval`).</div>}
      </div>
    </>
  );
}
