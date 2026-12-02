// Test harness: the real app on a throwaway data dir, with the real analysis engine (spawn mode) on its own port and
// its own engine store, so a test run never touches backend/storage or backend/engine/store. Test data is the engine's
// sample case (backend/engine/data/ps05_sample).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SAMPLE = path.resolve(HERE, "..", "engine", "data", "ps05_sample");
export const ST = path.join(SAMPLE, "01_bank_statements");
export const CP = path.join(SAMPLE, "02_complaints");
export const NCRP = path.join(CP, "ncrp_money_trail_exports");
export const LAW = path.join(SAMPLE, "06_lawful_responses_SIMULATED");

export function setupEnv(name: string, extra: Record<string, string> = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ds-${name}-`));
  Object.assign(process.env, {
    DHANSUTRA_SKIP_ENV_FILE: "1", DATA_DIR: tmp, DB_URL: path.join(tmp, "app.sqlite"), ENGINE_MODE: "spawn",
    ENGINE_SPAWN_PORT: String(8100 + Math.floor(Math.random() * 800)), DHANSUTRA_STORE: path.join(tmp, "engine-store", "engine.sqlite"),
    OLLAMA_URL: "http://127.0.0.1:9", ENGINE_TIMEOUT_MS: String(40 * 60 * 1000), ...extra,
  });
  return tmp;
}

export interface Harness {
  app: any;
  tokens: Record<string, string>;
  api(user: string, method: string, url: string, payload?: unknown): Promise<{ status: number; json: any; raw: any }>;
  upload(user: string, caseId: string, files: Array<{ path: string; kind?: string }>): Promise<any>;
  uploadReply(user: string, requestId: string, file: string, kind: string): Promise<any>;
  idle(caseId: string, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

function multipart(fields: Record<string, string>, files: string[]) {
  const boundary = "----ds" + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(f)}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    parts.push(fs.readFileSync(f), Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

export async function startHarness(users = ["io_a", "io_b", "sup_1", "r4c_1", "aud_1", "admin_1"]): Promise<Harness> {
  const { buildServer } = await import("../src/index.ts");
  const { waitForSpawn, checkEngine, engine } = await import("../src/services/engine.ts");
  const app = await buildServer();
  await waitForSpawn(240000);
  const st = await checkEngine();
  if (!st.online) throw new Error(`engine did not start: ${st.error}`);
  const tokens: Record<string, string> = {};
  for (const u of users) {
    const r = await app.inject({ method: "POST", url: "/api/auth/login", headers: { "content-type": "application/json" }, payload: JSON.stringify({ user_id: u }) });
    tokens[u] = r.json().token;
  }
  const api: Harness["api"] = async (user, method, url, payload) => {
    const r = await app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${tokens[user]}`, ...(payload ? { "content-type": "application/json" } : {}) }, payload: payload ? JSON.stringify(payload) : undefined });
    let json: any = null;
    try { json = r.json(); } catch { /* binary */ }
    return { status: r.statusCode, json, raw: r };
  };
  const send = async (user: string, url: string, fields: Record<string, string>, files: string[]) => {
    const m = multipart(fields, files);
    const r = await app.inject({ method: "POST", url: `/api${url}`, headers: { authorization: `Bearer ${tokens[user]}`, "content-type": m.type }, payload: m.body });
    return r.json();
  };
  const upload: Harness["upload"] = async (user, caseId, files) => {
    const out: any[] = [];
    // one request per kind so each file gets the kind the officer would pick
    const byKind = new Map<string, string[]>();
    for (const f of files) byKind.set(f.kind ?? "", [...(byKind.get(f.kind ?? "") ?? []), f.path]);
    for (const [kind, paths] of byKind) out.push(await send(user, `/cases/${caseId}/evidence`, kind ? { kind } : {}, paths));
    return out;
  };
  const uploadReply: Harness["uploadReply"] = (user, rid, file, kind) => send(user, `/requests/${rid}/reply`, { kind }, [file]);
  const idle: Harness["idle"] = async (caseId, timeoutMs = 30 * 60 * 1000) => {
    const { queueState } = await import("../src/services/pipeline.ts");
    const { q } = await import("../src/db/index.ts");
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const busy = queueState(caseId).length > 0;
      const running = q.get<{ n: number }>("SELECT COUNT(*) AS n FROM pipeline_runs WHERE case_id = ? AND status = 'running'", caseId)!.n;
      if (!busy && !running) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("pipeline did not settle");
  };
  return { app, tokens, api, upload, uploadReply, idle, close: async () => { await app.close(); await engine().close?.(); } };
}

/** The engine's two sample cases (backend/engine/src/case.py CASES), as an officer would upload them. */
export const CASE_A_FILES = [
  ...["SBI_32784519066_Ramesh.xlsx", "PNB_4012000100093561_Sunita.csv", "HDFC_50200087431926_Ms.xlsx", "ICICI_071405003318_Shiv.pdf",
    "SBI_39871045562_R.pdf", "AXIS_922020061187415_Om.xlsx", "PNB_0631000109874412_Rakesh.pdf", "ICICI_626501524879_Vikram.xlsx",
    "BOB_29840100017733_Manoj_scanned.pdf", "KOTAK_4911276654_Gupta.pdf", "HDFC_50200099812345_Rajasthan.xlsx"].map((f) => ({ path: path.join(ST, f), kind: "statement" })),
  ...["complaint_32710267642011_V1.md", "complaint_32710267251706_V2.md"].map((f) => ({ path: path.join(CP, f), kind: "complaint" })),
  ...fs.readdirSync(NCRP).filter((f) => f.endsWith(".xlsx")).map((f) => ({ path: path.join(NCRP, f), kind: "ncrp_workbook" })),
];
export const CASE_B_FILES = [
  ...["AXIS_918010043377251_Mohd.pdf", "KOTAK_6012874419_Priya.xlsx", "AXIS_922020061187415_Om.xlsx", "PNB_0631000109874412_Rakesh.pdf",
    "ICICI_626501524879_Vikram.xlsx", "BOB_29840100017733_Manoj_scanned.pdf"].map((f) => ({ path: path.join(ST, f), kind: "statement" })),
  { path: path.join(CP, "complaint_32710261978198_V3.md"), kind: "complaint" },
  ...fs.readdirSync(NCRP).filter((f) => f.endsWith(".xlsx")).map((f) => ({ path: path.join(NCRP, f), kind: "ncrp_workbook" })),
];
