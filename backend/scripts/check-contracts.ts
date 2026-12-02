// Contract check against the real engine: sends every endpoint a request built from the engine's own sample case
// (backend/engine/data/ps05_sample), validates each raw response against backend/contracts/*.schema.json (1.1),
// runs it through the app's adapter (engine-client/v11.ts), and writes one trimmed sample per endpoint to
// contracts/samples/. Analysis runs as a dry run, so the engine's case memory is not touched.
//   npm run contracts:check                                  (starts the engine like spawn mode)
//   ENGINE_MODE=external ENGINE_URL=http://127.0.0.1:8001/v1 npm run contracts:check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.ts";
import { HttpEngine } from "../src/engine-client/http.ts";
import { SpawnEngine } from "../src/engine-client/spawn.ts";
import { v11Client } from "../src/engine-client/v11.ts";
import type { CaseFile, IngestKind } from "../src/engine-client/types.ts";
import { validateRef } from "../src/services/contracts.ts";
import { sha256File } from "../src/services/util.ts";

const SAMPLE = path.join(config.engine.dir, "data", "ps05_sample");
const samplesDir = path.join(config.contractsDir, "samples");
fs.mkdirSync(samplesDir, { recursive: true });

const external = process.env.ENGINE_MODE === "external";
const raw = external ? new HttpEngine(config.engine.url, "external", config.engine.timeoutMs)
  : new SpawnEngine(config.engine.pythonBin, config.engine.dir, Number(process.env.CHECK_PORT ?? 8011), config.engine.timeoutMs);
const client = v11Client(raw);

let failures = 0;
function check(op: string, ref: string, data: unknown, sample?: string) {
  const v = validateRef(ref, data);
  console.log(`${v.ok ? "PASS" : "FAIL"}  ${op}${v.ok ? "" : "\n      " + v.errors.join("\n      ")}`);
  if (!v.ok) failures++;
  if (sample) fs.writeFileSync(path.join(samplesDir, sample), JSON.stringify(data, null, 2));
}
const trim = (x: any, max = 4): any => {
  if (Array.isArray(x)) return x.slice(0, max).map((v) => trim(v, max));
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, trim(v, max)]));
  return typeof x === "string" && x.length > 600 ? x.slice(0, 600) + "…" : x;
};

async function main() {
  if (!external) {
    // a throwaway engine store: the check never adds evidence rows or runs to the real one
    process.env.DHANSUTRA_STORE ??= path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ds-contract-store-")), "engine.sqlite");
    if (!(raw as SpawnEngine).start()) throw new Error((raw as SpawnEngine).startError ?? "engine did not start");
    console.log("starting engine…");
    if (!(await (raw as SpawnEngine).waitReady(240000))) throw new Error(`engine did not answer /health: ${(raw as SpawnEngine).lastLog.slice(-800)}`);
  }
  check("health", "common.schema.json#/$defs/Health", await raw.health(), "health.response.json");

  const caseId = "CONTRACT-CHECK";
  const pick: Array<[string, IngestKind]> = [
    ["01_bank_statements/SBI_32784519066_Ramesh.xlsx", "statement"],
    ["01_bank_statements/HDFC_50200087431926_Ms.xlsx", "statement"],
    ["01_bank_statements/PNB_4012000100093561_Sunita.csv", "statement"],
    ["02_complaints/complaint_32710267642011_V1.md", "complaint"],
    ["02_complaints/ncrp_money_trail_exports/32710267642011_28-10-2026.xlsx", "ncrp_workbook"],
    ["06_lawful_responses_SIMULATED/bank_login_logs_demo_response.csv", "bank_login"],
  ];
  const files: CaseFile[] = [];
  for (const [rel, kind] of pick) {
    const p = path.join(SAMPLE, rel);
    const req = { run_id: `chk_ing_${files.length + 1}`, overrides: {}, case: caseId, file_path: p, file_sha256: await sha256File(p), kind, file_name: path.basename(p) };
    if (!files.length) fs.writeFileSync(path.join(samplesDir, "ingest.request.json"), JSON.stringify({ ...req, file_path: `<abs>/${path.basename(p)}` }, null, 2));
    const env = await raw.ingest(req);
    check(`ingest envelope (${kind})`, "common.schema.json#/$defs/Envelope", env);
    const ref = { statement: "StatementIngestResult", complaint: "Complaint", ncrp_workbook: "NcrpWorkbook" }[kind as string] ?? "ReplyIngestResult";
    check(`ingest ${kind}`, `ingest.schema.json#/$defs/${ref}`, env.result, `ingest.${kind}.response.json`);
    fs.writeFileSync(path.join(samplesDir, `ingest.${kind}.response.json`), JSON.stringify(trim(env), null, 2));
    await client.ingest(req); // the adapter maps it without errors
    files.push({ path: p, sha256: req.file_sha256, kind, name: path.basename(p) });
  }

  const areq = { run_id: "chk_run_1", overrides: {}, ingest_run_ids: [], files, dry_run: true };
  fs.writeFileSync(path.join(samplesDir, "analyze.request.json"), JSON.stringify({ ...areq, files: files.map((f) => ({ ...f, path: `<abs>/${f.name}` })) }, null, 2));
  const a = await raw.analyze(caseId, areq, (l) => l.type === "progress" && console.log(`      … ${l.stage}`));
  check("analyze envelope", "common.schema.json#/$defs/Envelope", a);
  check("analyze", "case.schema.json#/$defs/AnalyzeResult", a.result);
  fs.writeFileSync(path.join(samplesDir, "analyze.response.json"), JSON.stringify(trim(a, 3), null, 2));
  const mapped = await client.analyze(caseId, { ...areq, run_id: "chk_run_2" });
  console.log(`      adapter: ${mapped.result.trail_edges.length} edges, ${mapped.result.trails.length} trails, ${mapped.result.account_risk.length} accounts`);

  const runId = a.run_id;
  const utr = a.result.trails[0]?.victim_utrs?.[0];
  if (utr) check("trail", "trail.schema.json#/$defs/TrailResult", trim(await raw.trail(utr, caseId, runId), 6), "trail.response.json");
  const acct = a.result.account_risks.find((r: any) => !r.is_victim)?.account_id;
  if (acct) check("account_risk", "risk.schema.json#/$defs/AccountRisk", await raw.accountRisk(acct, caseId, runId), "account_risk.response.json");
  check("infra", "infra.schema.json#/$defs/InfraResult", await raw.infra("trademaxpro", caseId, runId), "infra.response.json");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ds-contract-"));
  const rep = await raw.report(caseId, { run_id: runId, overrides: {}, masked: true, formats: ["pdf", "xlsx"], out_dir: out });
  check("report", "case.schema.json#/$defs/CaseReport", rep);
  fs.writeFileSync(path.join(samplesDir, "report.response.json"), JSON.stringify({ ...rep, files: rep.files.map((f: any) => ({ ...f, path: `<out_dir>/${path.basename(f.path)}` })) }, null, 2));
  check("crosscase", "case.schema.json#/$defs/CrossCaseList", await raw.crosscase(), "crosscase.response.json");
  fs.rmSync(out, { recursive: true, force: true });
  console.log(failures ? `\n${failures} contract failure(s)` : `\nAll engine responses match contract 1.1. Samples in contracts/samples/`);
}
main()
  .catch((e) => { console.error(e); failures++; })
  .finally(async () => { await (raw as any).close?.(); process.exit(failures ? 1 : 0); });
