// Evidence store and integrity (A1.3): SHA-256 before parsing, duplicates rejected, originals read-only.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline as streamPipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { config } from "../config.ts";
import { q, nowIso } from "../db/index.ts";
import type { IngestKind } from "../engine-client/types.ts";
import { audit, type Actor } from "./audit.ts";
import { bus } from "./events.ts";
import { conflict, bad, sha256File } from "./util.ts";

export const KINDS: IngestKind[] = ["statement", "complaint", "ncrp_workbook", "ncrp_records", "bank_kyc", "bank_login", "isp_cgnat", "hosting", "registrar"];
export const REPLY_KINDS: IngestKind[] = ["bank_kyc", "bank_login", "isp_cgnat", "hosting", "registrar"];

export interface EvidenceFile {
  id: string; case_id: string; label: string; sha256: string; original_name: string; size: number; kind: IngestKind; source: string;
  received_at: string; stored_path: string; uploaded_by: string; stage: string; stage_detail: string | null; statement_id: string | null;
  ingest_run_id: string | null; rows: number | null; balance_pass_rate: number | null; needs_review: number; reply_to_request: string | null;
}

/** Default kind from the file name; the officer can always pick another one at upload. */
export function guessKind(name: string): IngestKind {
  const n = name.toLowerCase();
  if (/complaint/.test(n) && /\.(md|txt)$/.test(n)) return "complaint";
  // NCRP money-trail exports: "<14-digit acknowledgement>_<dd-mm-yyyy>.xlsx" or "BankAction_CompleteTrail…xlsx"
  if (/\.xlsx?$/.test(n) && (/ncrp|bankaction|completetrail/.test(n) || /^\d{14}_\d{2}-\d{2}-\d{4}/.test(n))) return "ncrp_workbook";
  if (/records_.*\.csv$/.test(n)) return "ncrp_records";
  if (/login|ip_?log/.test(n)) return "bank_login";
  if (/cgnat|isp/.test(n)) return "isp_cgnat";
  if (/kyc/.test(n)) return "bank_kyc";
  if (/whois|rdap|registrar/.test(n)) return "registrar";
  if (/hosting|vps|host_/.test(n)) return "hosting";
  return "statement";
}

function nextLabel(caseId: string, kind: IngestKind) {
  const prefix = REPLY_KINDS.includes(kind) ? "R" : "F";
  const n = q.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence_files WHERE case_id = ? AND substr(label, 1, 1) = ?", caseId, prefix)!.n + 1;
  return `${prefix}${String(n).padStart(2, "0")}`;
}

/** Streams an upload to a temp file, hashing as it goes, then seals it in the vault. */
export async function storeUpload(caseId: string, file: { filename: string; stream: Readable }, meta: { kind?: string; source?: string; replyTo?: string | null }, actor: Actor) {
  const tmp = path.join(config.evidenceDir, `.upload-${crypto.randomBytes(6).toString("hex")}`);
  const h = crypto.createHash("sha256");
  let size = 0;
  file.stream.on("data", (c: Buffer) => { h.update(c); size += c.length; });
  await streamPipeline(file.stream, fs.createWriteStream(tmp));
  const sha = h.digest("hex");
  try {
    return sealFile(caseId, tmp, sha, size, file.filename, meta, actor);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

/** Copies a local file into the vault (import script, tests). */
export async function storeLocalFile(caseId: string, srcPath: string, meta: { kind?: string; source?: string; replyTo?: string | null }, actor: Actor) {
  const sha = await sha256File(srcPath);
  const size = fs.statSync(srcPath).size;
  const tmp = path.join(config.evidenceDir, `.copy-${crypto.randomBytes(6).toString("hex")}`);
  fs.copyFileSync(srcPath, tmp);
  try {
    return sealFile(caseId, tmp, sha, size, path.basename(srcPath), meta, actor);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

function sealFile(caseId: string, tmp: string, sha: string, size: number, name: string, meta: { kind?: string; source?: string; replyTo?: string | null }, actor: Actor): EvidenceFile {
  const dup = q.get<{ label: string; original_name: string }>("SELECT label, original_name FROM evidence_files WHERE case_id = ? AND sha256 = ?", caseId, sha);
  if (dup) {
    audit(actor, "evidence.duplicate_rejected", { caseId, target: name, detail: { sha256: sha, existing: dup.label } });
    throw conflict(`Duplicate: this file has the same SHA-256 as ${dup.label} (${dup.original_name}) and was rejected`, { sha256: sha, existing: dup.label });
  }
  if (size === 0) throw bad("Empty file");
  const kind = (meta.kind && KINDS.includes(meta.kind as IngestKind) ? meta.kind : guessKind(name)) as IngestKind;
  const safeName = name.replace(/[^\w.\-() ]+/g, "_").slice(0, 120);
  // <vault>/<sha[0:2]>/<sha>/<original name>: the hash names the folder, the file keeps its name, because the engine
  // reads victim ids and provenance from it (complaint_<ack>_V1.md, "HDFC_…_Ms.xlsx" in every evidence reference)
  const dir = path.join(config.evidenceDir, sha.slice(0, 2), sha);
  fs.mkdirSync(dir, { recursive: true });
  const stored = path.join(dir, safeName);
  if (!fs.existsSync(stored)) {
    fs.renameSync(tmp, stored);
    fs.chmodSync(stored, 0o444); // read-only: originals never change
  }
  const id = `ev_${sha.slice(0, 12)}_${caseId.slice(-6)}`;
  const label = nextLabel(caseId, kind);
  q.run(
    `INSERT INTO evidence_files (id, case_id, label, sha256, original_name, size, kind, source, received_at, stored_path, uploaded_by, stage, reply_to_request)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, caseId, label, sha, safeName, size, kind, meta.source || "Officer upload", nowIso(), stored, actor.id, "sealed", meta.replyTo ?? null,
  );
  audit(actor, "evidence.upload", { caseId, target: label, detail: { name: safeName, sha256: sha, size, kind, source: meta.source ?? null } });
  bus.emitEvent({ type: "file_stage", case_id: caseId, data: { file_id: id, stage: "sealed", label } });
  return q.get<EvidenceFile>("SELECT * FROM evidence_files WHERE id = ?", id)!;
}

export const filesOf = (caseId: string) => q.all<EvidenceFile>("SELECT * FROM evidence_files WHERE case_id = ? ORDER BY substr(label,1,1), label", caseId);
export const fileBySha = (sha: string) => q.all<EvidenceFile>("SELECT * FROM evidence_files WHERE sha256 = ?", sha);
export const fileById = (id: string) => q.get<EvidenceFile>("SELECT * FROM evidence_files WHERE id = ?", id);

/** Re-hash every original against the vault record (hash report, export gate). */
export async function verifyFiles(caseId: string) {
  const out: Array<{ label: string; name: string; sha256: string; ok: boolean; found: string | null }> = [];
  for (const f of filesOf(caseId)) {
    let found: string | null = null;
    try { found = await sha256File(f.stored_path); } catch { found = null; }
    out.push({ label: f.label, name: f.original_name, sha256: f.sha256, ok: found === f.sha256, found });
  }
  return out;
}
