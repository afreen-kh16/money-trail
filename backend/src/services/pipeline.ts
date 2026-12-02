// Pipeline orchestration (A1.4): a job queue per case, ingest → analysis, re-runs with overrides, live SSE updates.
import { q, J, nowIso, tx } from "../db/index.ts";
import { EngineError, type AnalyzeResult, type IngestKind, type IngestResult, type Transaction } from "../engine-client/index.ts";
import { audit, type Actor } from "./audit.ts";
import { engine, engineStatus, checkEngine } from "./engine.ts";
import { bus } from "./events.ts";
import { composeOverrides, statementOfTxn, STAGE_OF, type PendingOverride } from "./overrides.ts";
import { ANALYZE_KINDS, RESULT_KEY_TO_KIND, analysisIngestRunIds, caseFilesFor, currentAnalyzeRun, type RunRow } from "./state.ts";
import { istHour, istWeekday, newId } from "./util.ts";
import { storeAlerts } from "./crosscase.ts";
import { runWatchPatterns } from "./probes.ts";

interface EvidenceRow {
  id: string; case_id: string; label: string; sha256: string; original_name: string; kind: IngestKind; stored_path: string;
  stage: string; ingest_run_id: string | null; statement_id: string | null;
}

// ---------------------------------------------------------------- queue
type Job = { label: string; kind?: "ingest" | "analyze"; fn: () => Promise<void> };
const queues = new Map<string, { running: boolean; jobs: Job[] }>();
const waiting: Array<{ caseId: string; job: Job }> = [];
const analyzeQueued = new Set<string>();

function enqueue(caseId: string, job: Job) {
  const qq = queues.get(caseId) ?? { running: false, jobs: [] };
  queues.set(caseId, qq);
  // ingest jobs go ahead of a pending analysis, so one analysis covers every file uploaded together
  const firstAnalyze = job.kind === "ingest" ? qq.jobs.findIndex((j) => j.kind === "analyze") : -1;
  if (firstAnalyze >= 0) qq.jobs.splice(firstAnalyze, 0, job);
  else qq.jobs.push(job);
  void drain(caseId);
}

async function drain(caseId: string) {
  const qq = queues.get(caseId)!;
  if (qq.running) return;
  qq.running = true;
  try {
    while (qq.jobs.length) {
      const job = qq.jobs.shift()!;
      try {
        await job.fn();
      } catch (e) {
        if (e instanceof EngineError && e.kind === "offline") {
          waiting.push({ caseId, job });
          bus.emitEvent({ type: "system", case_id: caseId, data: { queued: job.label, reason: "engine offline" } });
        } else {
          console.error(`[pipeline] ${job.label} failed:`, (e as Error).message);
        }
      }
    }
  } finally {
    qq.running = false;
  }
}

export function queueState(caseId?: string) {
  const out: Array<{ case_id: string; label: string; state: string }> = [];
  for (const [cid, qq] of queues) if (!caseId || cid === caseId) qq.jobs.forEach((j) => out.push({ case_id: cid, label: j.label, state: "queued" }));
  for (const w of waiting) if (!caseId || w.caseId === caseId) out.push({ case_id: w.caseId, label: w.job.label, state: "waiting for engine" });
  return out;
}

/** Re-try jobs that were parked while the engine was offline. */
export async function retryWaiting() {
  if (!waiting.length) return;
  const st = await checkEngine();
  if (!st.online) return;
  const jobs = waiting.splice(0, waiting.length);
  for (const w of jobs) enqueue(w.caseId, w.job);
}

// ---------------------------------------------------------------- ingest
function storeIngestResult(runId: string, caseId: string, res: IngestResult) {
  const put = (kind: string, id: string, v: unknown) =>
    q.run("INSERT OR REPLACE INTO run_items (run_id, case_id, kind, item_id, json) VALUES (?,?,?,?,?)", runId, caseId, kind, id, J.s(v));
  if (res.kind === "statement") {
    put("statement", res.statement.statement_id, res.statement);
    put("column_mapping", res.statement.statement_id, res.column_mapping);
    put("balance_check", res.statement.statement_id, res.balance_check);
    for (const t of res.transactions) insertTxn(runId, caseId, t);
  } else if ("victims" in res) {
    put("complaint", "complaint", res);
  } else {
    put("reply", res.kind, res);
  }
}

function insertTxn(runId: string, caseId: string, t: Transaction) {
  q.run(
    `INSERT OR REPLACE INTO transactions (run_id, case_id, txn_id, statement_id, account_id, direction, amount, balance, channel, ts_utc, ts_local,
      hour_ist, weekday_ist, utr_canonical, cp_vpa, cp_name, cp_account_masked, cp_bank, balance_ok, excluded, parse_confidence, json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    runId, caseId, t.txn_id, t.statement_id, t.account_id, t.direction, t.amount, t.balance, t.channel, t.ts_utc, t.ts_local,
    istHour(t.ts_utc), istWeekday(t.ts_utc), t.utr_canonical, t.cp_vpa, t.cp_name, t.cp_account_masked, t.cp_bank,
    t.balance_ok === null ? null : t.balance_ok ? 1 : 0, t.excluded ? 1 : 0, t.parse_confidence, J.s(t),
  );
}

function startRun(caseId: string, kind: "ingest" | "analyze", opts: { fileId?: string; trigger: string; parent?: string | null; by?: string | null; ingestRunIds?: string[]; extra?: PendingOverride[] }) {
  const id = newId(kind === "ingest" ? "ing" : "run");
  const ov = composeOverrides(caseId, opts.extra ?? []);
  q.run(
    "INSERT INTO pipeline_runs (id, case_id, kind, file_id, status, trigger, parent_run_id, engine_mode, overrides, ingest_run_ids, started_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    id, caseId, kind, opts.fileId ?? null, "running", opts.trigger, opts.parent ?? null, engineStatus().mode, J.s(ov), opts.ingestRunIds ? J.s(opts.ingestRunIds) : null, nowIso(), opts.by ?? null,
  );
  return { id, overrides: ov };
}

function finishRun(id: string, env: { contract_version: string; engine_version: string; model_versions: unknown; case_memory_version: string; overrides_applied: unknown; warnings: string[] }) {
  q.run(
    "UPDATE pipeline_runs SET status = 'done', finished_at = ?, contract_version = ?, engine_version = ?, model_versions = ?, case_memory_version = ?, overrides_applied = ?, warnings = ? WHERE id = ?",
    nowIso(), env.contract_version, env.engine_version, J.s(env.model_versions), env.case_memory_version, J.s(env.overrides_applied), J.s(env.warnings), id,
  );
}
function failRun(id: string, err: unknown) {
  const msg = (err as Error)?.message ?? String(err);
  q.run("UPDATE pipeline_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?", err instanceof EngineError && err.kind === "offline" ? "waiting" : "failed", nowIso(), msg, id);
}

function setFileStage(fileId: string, stage: string, detail?: string | null) {
  q.run("UPDATE evidence_files SET stage = ?, stage_detail = ? WHERE id = ?", stage, detail ?? null, fileId);
}

export function queueIngest(fileId: string, opts: { trigger: string; actor?: Actor | null; analyzeAfter?: boolean }) {
  const f = q.get<EvidenceRow>("SELECT * FROM evidence_files WHERE id = ?", fileId);
  if (!f) throw new Error(`No evidence file ${fileId}`);
  setFileStage(fileId, "queued", null);
  bus.emitEvent({ type: "file_stage", case_id: f.case_id, data: { file_id: fileId, stage: "queued" } });
  enqueue(f.case_id, { label: `ingest ${f.label} ${f.original_name}`, kind: "ingest", fn: () => runIngest(fileId, opts) });
  if (opts.analyzeAfter !== false) queueAnalyze(f.case_id, { trigger: opts.trigger, actor: opts.actor });
}

async function runIngest(fileId: string, opts: { trigger: string; actor?: Actor | null }) {
  const f = q.get<EvidenceRow>("SELECT * FROM evidence_files WHERE id = ?", fileId)!;
  const { id: runId, overrides } = startRun(f.case_id, "ingest", { fileId, trigger: opts.trigger, parent: f.ingest_run_id, by: opts.actor?.id });
  setFileStage(fileId, "processing", "Sending to engine");
  bus.emitEvent({ type: "file_stage", case_id: f.case_id, data: { file_id: fileId, stage: "processing", run_id: runId } });
  try {
    const env = await engine().ingest(
      { run_id: runId, overrides, case: f.case_id, file_path: f.stored_path, file_sha256: f.sha256, kind: f.kind, file_name: f.original_name },
      (line) => {
        if (line.type !== "progress") return;
        const detail = line.message ?? `${line.stage}${line.total ? ` ${line.done} of ${line.total}` : ""}`;
        q.run("UPDATE pipeline_runs SET progress = ? WHERE id = ?", J.s(line), runId);
        setFileStage(fileId, "processing", detail);
        bus.emitEvent({ type: "file_progress", case_id: f.case_id, data: { file_id: fileId, label: f.label, ...line, detail } });
      },
    );
    tx(() => {
      storeIngestResult(runId, f.case_id, env.result);
      finishRun(runId, env);
      const r = env.result;
      if (r.kind === "statement") {
        const review = r.column_mapping.needs_review;
        q.run("UPDATE evidence_files SET stage = ?, stage_detail = ?, statement_id = ?, ingest_run_id = ?, rows = ?, balance_pass_rate = ?, needs_review = ? WHERE id = ?",
          review ? "needs_mapping" : "done", review ? `${r.balance_check.failures.length} rows failed the balance check` : null,
          r.statement.statement_id, runId, r.statement.rows, r.balance_check.pass_rate, review ? 1 : 0, fileId);
      } else {
        const isNcrp = r.kind === "ncrp_workbook" || r.kind === "ncrp_records";
        const n = "victims" in r ? (isNcrp ? r.rows ?? 0 : r.victims.length) : r.records.length;
        const detail = "victims" in r ? (isNcrp ? `${n} NCRP rows${r.summary ? ` (${r.summary})` : ""}` : `${n} victim${n === 1 ? "" : "s"}`) : `${n} records`;
        q.run("UPDATE evidence_files SET stage = 'done', stage_detail = ?, ingest_run_id = ?, rows = ? WHERE id = ?", detail, runId, n, fileId);
      }
    });
    audit(opts.actor ?? null, "pipeline.ingest", { caseId: f.case_id, target: f.label, detail: { run_id: runId, engine_version: env.engine_version, warnings: env.warnings.length } });
    bus.emitEvent({ type: "file_stage", case_id: f.case_id, data: { file_id: fileId, stage: "done", run_id: runId } });
  } catch (e) {
    failRun(runId, e);
    const offline = e instanceof EngineError && e.kind === "offline";
    setFileStage(fileId, offline ? "waiting_engine" : "failed", (e as Error).message.slice(0, 300));
    bus.emitEvent({ type: "file_stage", case_id: f.case_id, data: { file_id: fileId, stage: offline ? "waiting_engine" : "failed", error: (e as Error).message } });
    throw e;
  }
}

// ---------------------------------------------------------------- analyze
export function queueAnalyze(caseId: string, opts: { trigger: string; actor?: Actor | null; previewFileIds?: string[]; onDone?: (runId: string | null) => void }) {
  if (analyzeQueued.has(caseId) && !opts.onDone) return;
  if (!opts.previewFileIds) analyzeQueued.add(caseId);
  enqueue(caseId, {
    label: "analyze case",
    kind: "analyze",
    fn: async () => {
      analyzeQueued.delete(caseId);
      try {
        const id = await runAnalyze(caseId, opts);
        opts.onDone?.(id);
      } catch (e) {
        opts.onDone?.(null);
        throw e;
      }
    },
  });
}

/** Promise form, used by council action approval to wait for the re-run. */
export function analyzeNow(caseId: string, opts: { trigger: string; actor?: Actor | null; previewFileIds?: string[] }): Promise<string | null> {
  return new Promise((resolve) => queueAnalyze(caseId, { ...opts, onDone: resolve }));
}
export function ingestNow(fileId: string, opts: { trigger: string; actor?: Actor | null }): Promise<void> {
  const f = q.get<EvidenceRow>("SELECT * FROM evidence_files WHERE id = ?", fileId)!;
  return new Promise((resolve, reject) => {
    setFileStage(fileId, "queued", "re-run with overrides");
    enqueue(f.case_id, { label: `re-ingest ${f.label}`, kind: "ingest", fn: () => runIngest(fileId, opts).then(resolve, (e) => { reject(e); throw e; }) });
  });
}

async function runAnalyze(caseId: string, opts: { trigger: string; actor?: Actor | null; previewFileIds?: string[] }): Promise<string | null> {
  const preview = !!opts.previewFileIds?.length;
  const ingestRunIds = analysisIngestRunIds(caseId, opts.previewFileIds ?? []);
  const files = caseFilesFor(ingestRunIds);
  // the engine needs at least one bank statement to build a trail; until then the files just wait
  if (!files.some((f) => f.kind === "statement")) return null;
  const prev = currentAnalyzeRun(caseId);
  const { id: runId, overrides } = startRun(caseId, "analyze", { trigger: opts.trigger, parent: prev?.id ?? null, by: opts.actor?.id, ingestRunIds });
  bus.emitEvent({ type: "run_started", case_id: caseId, data: { run_id: runId, trigger: opts.trigger } });
  try {
    const env = await engine().analyze(caseId, { run_id: runId, overrides, ingest_run_ids: ingestRunIds, files, dry_run: preview }, (line) => {
      if (line.type === "progress") {
        q.run("UPDATE pipeline_runs SET progress = ? WHERE id = ?", J.s(line), runId);
        bus.emitEvent({ type: "run_stage", case_id: caseId, data: { run_id: runId, stage: line.stage, done: line.done, total: line.total } });
      } else if (line.type === "stage") {
        const counts = Object.fromEntries(Object.entries(line.data).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0]));
        // the map builds live: forward new edges as they arrive
        bus.emitEvent({ type: "run_stage", case_id: caseId, data: { run_id: runId, stage: line.stage, counts, edges: line.data.trail_edges } });
      }
    });
    const res = env.result as AnalyzeResult;
    tx(() => {
      for (const [key, kind] of Object.entries(RESULT_KEY_TO_KIND)) {
        const idField = ANALYZE_KINDS[kind];
        ((res as any)[key] as any[] ?? []).forEach((v, i) => {
          const id = idField === "_idx" ? String(i) : String(v[idField]);
          q.run("INSERT OR REPLACE INTO run_items (run_id, case_id, kind, item_id, json) VALUES (?,?,?,?,?)", runId, caseId, kind, id, J.s(v));
        });
      }
      finishRun(runId, env);
      if (preview) q.run("UPDATE pipeline_runs SET status = 'preview' WHERE id = ?", runId);
    });
    if (preview) {
      bus.emitEvent({ type: "preview_done", case_id: caseId, data: { run_id: runId, prev_run_id: prev?.id ?? null } });
      return runId;
    }
    const newAlerts = storeAlerts(res.crosscase_alerts ?? [], caseId, runId);
    audit(opts.actor ?? null, "pipeline.analyze", { caseId, target: runId, detail: { trigger: opts.trigger, parent: prev?.id ?? null, edges: res.trail_edges.length, alerts: res.crosscase_alerts.length, warnings: env.warnings } });
    bus.emitEvent({ type: "run_done", case_id: caseId, data: { run_id: runId, prev_run_id: prev?.id ?? null, trigger: opts.trigger } });
    for (const a of newAlerts) bus.emitEvent({ type: "alert", case_id: caseId, data: { alert_id: a } });
    try { runWatchPatterns(caseId, runId); } catch (e) { console.error("[watch]", (e as Error).message); }
    return runId;
  } catch (e) {
    failRun(runId, e);
    bus.emitEvent({ type: "run_failed", case_id: caseId, data: { run_id: runId, error: (e as Error).message } });
    throw e;
  }
}

export function runsOf(caseId: string): RunRow[] {
  return q.all<RunRow>("SELECT * FROM pipeline_runs WHERE case_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 200", caseId);
}

// ---------------------------------------------------------------- dry run (action preview)
/**
 * Re-runs the affected stages with pending overrides added, without touching the current results:
 * M1 overrides re-ingest the affected statements into preview ingest runs, then a dry-run analysis.
 * Returns the preview analysis run id (status 'preview'), to diff against the current run.
 */
export async function dryRun(caseId: string, extra: PendingOverride[], actor: Actor | null): Promise<string | null> {
  const current = currentAnalyzeRun(caseId);
  let ingestRunIds = analysisIngestRunIds(caseId);
  const m1 = extra.filter((x) => STAGE_OF[x.type] === "M1");
  if (m1.length) {
    const sids = new Set(m1.map((x) => (x.type === "column_map" ? String(x.payload.statement_id) : statementOfTxn(String(x.payload.txn_id)))));
    for (const sid of sids) {
      const f = q.get<EvidenceRow>("SELECT * FROM evidence_files WHERE case_id = ? AND statement_id = ?", caseId, sid);
      if (!f) continue;
      const { id: rid, overrides } = startRun(caseId, "ingest", { fileId: f.id, trigger: "preview", parent: f.ingest_run_id, by: actor?.id, extra });
      try {
        const env = await engine().ingest({ run_id: rid, overrides, case: caseId, file_path: f.stored_path, file_sha256: f.sha256, kind: f.kind, file_name: f.original_name });
        tx(() => { storeIngestResult(rid, caseId, env.result); finishRun(rid, env); q.run("UPDATE pipeline_runs SET status = 'preview' WHERE id = ?", rid); });
        ingestRunIds = ingestRunIds.map((x) => (x === f.ingest_run_id ? rid : x));
      } catch (e) { failRun(rid, e); throw e; }
    }
  }
  const files = caseFilesFor(ingestRunIds);
  if (!files.some((f) => f.kind === "statement")) return null;
  const { id: runId, overrides } = startRun(caseId, "analyze", { trigger: "preview", parent: current?.id ?? null, by: actor?.id, ingestRunIds, extra });
  try {
    const env = await engine().analyze(caseId, { run_id: runId, overrides, ingest_run_ids: ingestRunIds, files, dry_run: true });
    const res = env.result as AnalyzeResult;
    tx(() => {
      for (const [key, kind] of Object.entries(RESULT_KEY_TO_KIND)) {
        const idField = ANALYZE_KINDS[kind];
        ((res as any)[key] as any[] ?? []).forEach((v, i) => {
          q.run("INSERT OR REPLACE INTO run_items (run_id, case_id, kind, item_id, json) VALUES (?,?,?,?,?)", runId, caseId, kind, idField === "_idx" ? String(i) : String(v[idField]), J.s(v));
        });
      }
      finishRun(runId, env);
      q.run("UPDATE pipeline_runs SET status = 'preview' WHERE id = ?", runId);
    });
    return runId;
  } catch (e) { failRun(runId, e); throw e; }
}

/** Applies approved overrides: re-ingest affected statements (M1), then re-analyze. Resolves to the new run id. */
export async function rerunFor(caseId: string, types: Array<{ type: string; payload: Record<string, unknown> }>, actor: Actor | null, trigger: string): Promise<string | null> {
  const m1 = types.filter((x) => STAGE_OF[x.type as keyof typeof STAGE_OF] === "M1");
  const sids = new Set(m1.map((x) => (x.type === "column_map" ? String(x.payload.statement_id) : statementOfTxn(String(x.payload.txn_id)))));
  for (const sid of sids) {
    const f = q.get<{ id: string }>("SELECT id FROM evidence_files WHERE case_id = ? AND statement_id = ?", caseId, sid);
    if (f) await ingestNow(f.id, { trigger, actor });
  }
  return analyzeNow(caseId, { trigger, actor });
}
