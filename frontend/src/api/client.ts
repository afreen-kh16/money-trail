// Typed client for the app API (/api) + an SSE subscription for live updates.
import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";

const KEY = "dhansutra.token";
export const getToken = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
export const setToken = (t: string | null) => { try { t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); } catch { /* private mode */ } };

export class ApiError extends Error {
  constructor(public status: number, message: string, public detail?: unknown) { super(message); }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const t = getToken();
  if (t) headers.authorization = `Bearer ${t}`;
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.body); }
  const r = await fetch(`/api${path}`, { method: opts.method ?? (body ? "POST" : "GET"), headers, body });
  const ct = r.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) {
    if (r.status === 401) setToken(null);
    throw new ApiError(r.status, (data as any)?.error ?? `HTTP ${r.status}`, (data as any)?.detail);
  }
  return data as T;
}

/** URL for links that cannot send headers (downloads, iframes). */
export const authUrl = (path: string) => `/api${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(getToken() ?? "")}`;

export type AppEvent = { type: string; case_id?: string | null; data?: any; at?: string };

/** Subscribes to /api/events. Invalidates queries on pipeline/council events and calls `on` for each event. */
export function useEvents(on?: (e: AppEvent) => void, caseId?: string) {
  const qc = useQueryClient();
  const cb = useRef(on);
  cb.current = on;
  useEffect(() => {
    const t = getToken();
    if (!t) return;
    const es = new EventSource(`/api/events?token=${encodeURIComponent(t)}${caseId ? `&case=${caseId}` : ""}`);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pending = new Set<string>();
    const flush = () => { for (const k of pending) qc.invalidateQueries({ queryKey: [k] }); pending.clear(); timer = null; };
    const bump = (...keys: string[]) => { keys.forEach((k) => pending.add(k)); if (!timer) timer = setTimeout(flush, 350); };
    const handler = (ev: MessageEvent) => {
      let e: AppEvent;
      try { e = JSON.parse(ev.data); } catch { return; }
      cb.current?.(e);
      if (e.type === "file_stage" || e.type === "file_progress") bump("evidence", "dashboard");
      if (e.type === "run_done") bump("case", "trails", "graph", "accounts", "infra", "timeline", "requests", "evidence", "dashboard", "mapping", "runs", "crosscase");
      if (e.type === "alert") bump("crosscase", "dashboard");
      if (e.type === "council" || e.type === "council_action") bump("council", "debate");
      if (e.type === "system") bump("system");
    };
    for (const t of ["file_stage", "file_progress", "run_started", "run_stage", "run_done", "run_failed", "alert", "council", "council_action", "system", "watch_hit", "preview_done", "access_request"]) es.addEventListener(t, handler);
    return () => { es.close(); if (timer) clearTimeout(timer); };
  }, [qc, caseId]);
}

// ---------- formatting
export const inr = (n: number | null | undefined, dec = 0) =>
  n === null || n === undefined ? "—" : "₹" + Number(n).toLocaleString("en-IN", { minimumFractionDigits: dec, maximumFractionDigits: dec });
export const inrShort = (n: number) => (n >= 1e7 ? `₹${(n / 1e7).toFixed(2)} Cr` : n >= 1e5 ? `₹${(n / 1e5).toFixed(2).replace(/0$/, "")} L` : inr(n));
export const pct = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(d)}%`);
export const ist = (utc?: string | null, withDate = true) => {
  if (!utc) return "—";
  const d = new Date(Date.parse(utc) + 330 * 60000).toISOString();
  return `${withDate ? d.slice(8, 10) + "/" + d.slice(5, 7) + " " : ""}${d.slice(11, 19)} IST`;
};
export const utcShort = (utc?: string | null) => (utc ? utc.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC") : "—");
export const ago = (iso?: string | null) => {
  if (!iso) return "";
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
};
/** Engine account ids are "BANK:accountnumber" (e.g. HDFC:50200087431926); show the last four digits. */
/** Grant views show account ids as aliases ("HDFC:XXXXXXXXXX1926~kqzt…"); the alias part is not shown. */
export const short = (id?: string | null) => { if (!id) return ""; const s = id.split("~")[0]; return "…" + s.slice(s.lastIndexOf(":") + 1).slice(-4); };
export const maskNo = (n?: string | null) => (n ? (n.length > 4 ? "XXXXXX" + n.slice(-4) : n) : "");
