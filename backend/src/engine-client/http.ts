// HTTP transport to the Python engine (modes `external` and `spawn`). Returns raw JSON; v11.ts validates and maps it.
// Slow endpoints (ingest of statements, analyze) stream NDJSON: progress lines, then one result (or error) line.
import type { AnalyzeRequest, IngestRequest, OnStream, ReportRequest, StreamLine } from "./types.ts";
import type { RawEngine } from "./v11.ts";
import { EngineError } from "./types.ts";

export class HttpEngine implements RawEngine {
  constructor(public baseUrl: string, public readonly mode = "external", private timeoutMs = 15 * 60 * 1000) {}

  private async call(method: "GET" | "POST", path: string, body?: unknown, on?: OnStream): Promise<any> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.baseUrl.replace(/\/$/, "") + path, {
        method,
        headers: { "content-type": "application/json", accept: "application/x-ndjson, application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e: any) {
      clearTimeout(timer);
      if (e?.name === "AbortError") throw new EngineError(`Engine timed out on ${path}`, "timeout");
      throw new EngineError(`Engine offline (${e?.cause?.code ?? e?.message ?? "connect failed"})`, "offline");
    }
    try {
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new EngineError(`Engine ${res.status} on ${path}: ${text.slice(0, 400)}`, "failed", text);
      }
      const ct = res.headers.get("content-type") ?? "";
      if (!ct.includes("ndjson")) return await res.json();
      // NDJSON stream: progress / stage lines, then one result line.
      let final: any = null;
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const handle = (line: string) => {
        if (!line.trim()) return;
        let obj: StreamLine;
        try { obj = JSON.parse(line); } catch { throw new EngineError("Engine sent a malformed NDJSON line", "invalid", line.slice(0, 200)); }
        if (obj.type === "result") {
          const { type: _t, ...env } = obj as any;
          final = env;
        } else if ((obj as any).type === "error") {
          throw new EngineError(`Engine error: ${(obj as any).error ?? (obj as any).message ?? "unknown"}`, "failed", obj);
        } else on?.(obj);
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          handle(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      }
      handle(buf);
      if (!final) throw new EngineError(`Engine stream on ${path} ended without a result`, "invalid");
      return final;
    } finally {
      clearTimeout(timer);
    }
  }

  health() { return this.call("GET", "/health"); }
  ingest(req: IngestRequest, on?: OnStream) { return this.call("POST", "/ingest", req, on); }
  analyze(caseId: string, req: AnalyzeRequest, on?: OnStream) { return this.call("POST", `/case/${encodeURIComponent(caseId)}/analyze`, req, on); }
  trail(utr: string, caseId: string, runId: string) {
    return this.call("GET", `/trail/${encodeURIComponent(utr)}?case=${encodeURIComponent(caseId)}&run_id=${encodeURIComponent(runId)}`);
  }
  accountRisk(id: string, caseId: string, runId: string) {
    return this.call("GET", `/accounts/${encodeURIComponent(id)}/risk?case=${encodeURIComponent(caseId)}&run_id=${encodeURIComponent(runId)}`);
  }
  infra(ind: string, caseId: string, runId: string) {
    return this.call("GET", `/infra/${encodeURIComponent(ind)}?case=${encodeURIComponent(caseId)}&run_id=${encodeURIComponent(runId)}`);
  }
  report(caseId: string, req: ReportRequest) { return this.call("POST", `/case/${encodeURIComponent(caseId)}/report`, req); }
  crosscase(since?: string) { return this.call("GET", `/crosscase${since ? `?since=${encodeURIComponent(since)}` : ""}`); }
}
