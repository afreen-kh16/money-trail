// Reports and evidence pack (A1.8): the engine renders the case report (facts); the app adds the hash
// report, requests and replies log, officer fixes, optional inference annex, masking by role and bundling.
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import PDFDocument from "pdfkit";
import { config } from "../config.ts";
import { q, J, nowIso } from "../db/index.ts";
import { audit } from "./audit.ts";
import { caseAccess, type User } from "./auth.ts";
import { engine } from "./engine.ts";
import { filesOf, verifyFiles } from "./evidence.ts";
import { activeOverrides } from "./overrides.ts";
import { requestsOf } from "./requests.ts";
import { analysisOf, complaintsOf, currentAnalyzeRun, ingestRunIdsOf, transactionsOf } from "./state.ts";
import { complaintDomains, intelligence, intelligencePdf, intelligenceXlsx, transactionsCsv, transactionsXlsx } from "./intel.ts";
import { conflict, bad, newId, sha256File, maskId } from "./util.ts";

export const SECTIONS = ["summary", "trail", "risk", "infra", "intel", "transactions", "timeline", "requests", "fixes", "hash", "annex"] as const;
export type Section = (typeof SECTIONS)[number];

const ist = (iso: string) => new Date(Date.parse(iso) + 330 * 60000).toISOString().slice(0, 16).replace("T", " ") + " IST";

export async function hashReport(caseId: string) {
  const checks = await verifyFiles(caseId);
  const files = filesOf(caseId);
  return files.map((f) => {
    const c = checks.find((x) => x.label === f.label)!;
    const fixes = activeOverrides(caseId).filter((o) => {
      const p = J.p<any>(o.payload, {});
      return (p.txn_id && f.statement_id && String(p.txn_id).startsWith(f.statement_id + ":")) || p.statement_id === f.statement_id;
    }).length;
    return { label: f.label, name: f.original_name, source: f.source, received_at: f.received_at, received_ist: ist(f.received_at), sha256: f.sha256, size: f.size, kind: f.kind, rows: f.rows, vault_check: c?.ok ? "Match" : "MISMATCH", fixes };
  });
}

/** Unmasked copies only for the case's own officers and the unit supervisor. */
export function canUnmask(user: User, caseId: string) {
  const a = caseAccess(user, caseId);
  return a === "own" || a === "unit";
}

function pdfDoc(p: string, title: string, build: (doc: PDFKit.PDFDocument) => void) {
  return new Promise<void>((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 44, info: { Title: title, Producer: "DhanSutra app" } });
    const out = fs.createWriteStream(p);
    doc.pipe(out);
    out.on("finish", () => resolve());
    out.on("error", reject);
    build(doc);
    doc.end();
  });
}

export async function buildEvidencePack(user: User, caseId: string, opts: { formats: Array<"pdf" | "xlsx">; sections: Section[]; masked: boolean }) {
  const c = q.get<{ case_no: string; title: string }>("SELECT case_no, title FROM cases WHERE id = ?", caseId)!;
  const run = currentAnalyzeRun(caseId);
  if (!run) throw bad("Run the analysis before exporting");
  let masked = opts.masked;
  if (!masked && !canUnmask(user, caseId)) throw conflict("Only the case officer or the supervisor can export the full (unmasked) court copy");
  const hash = await hashReport(caseId);
  const bad_ = hash.filter((h) => h.vault_check !== "Match");
  if (bad_.length) {
    audit(user, "report.blocked", { caseId, detail: { mismatched: bad_.map((b) => b.label) } });
    throw conflict(`Export blocked: ${bad_.map((b) => b.label).join(", ")} no longer match the vault hash`, { mismatched: bad_ });
  }
  const packId = newId("pack");
  const outDir = path.join(config.exportsDir, caseId, packId);
  const engDir = path.join(outDir, "engine");
  fs.mkdirSync(engDir, { recursive: true });
  const env = await engine().report(caseId, { run_id: run.id, overrides: J.p(run.overrides, {}), masked, formats: opts.formats.length ? opts.formats : ["pdf"], out_dir: engDir });
  const parts: Array<{ name: string; path: string; sha256: string; kind: string }> = [];
  for (const f of env.result.files) {
    const got = await sha256File(f.path);
    if (got !== f.sha256) throw conflict(`Engine report ${path.basename(f.path)} hash mismatch`);
    parts.push({ name: `case_report.${f.format}`, path: f.path, sha256: f.sha256, kind: `engine case report (${f.format})` });
  }
  const sec = new Set(opts.sections);
  const stamp = `${c.case_no} · ${user.name} · ${ist(nowIso())}`;
  if (sec.has("hash")) {
    const p = path.join(outDir, "hash_report.pdf");
    await pdfDoc(p, `Hash report ${c.case_no}`, (doc) => {
      doc.font("Helvetica-Bold").fontSize(15).text("Hash report");
      doc.font("Helvetica").fontSize(9).fillColor("#555").text(`Supports the certificate under Section 63, Bharatiya Sakshya Adhiniyam · ${stamp}`).fillColor("#000").moveDown();
      for (const h of hash) {
        doc.font("Helvetica-Bold").fontSize(9.5).text(`${h.label} · ${h.name}`).font("Helvetica");
        doc.text(`Received from ${h.source} at ${h.received_ist} · ${h.size} bytes · ${h.rows ?? "—"} rows · vault check: ${h.vault_check}${h.fixes ? ` · ${h.fixes} officer fix(es) stored as overrides` : ""}`);
        doc.font("Courier").fontSize(8.5).text(`SHA-256 ${h.sha256}`).font("Helvetica").moveDown(0.4);
      }
      doc.moveDown().fontSize(8).fillColor("#777").text("Each original was re-hashed against the evidence vault at export. Originals are stored read-only and never modified; all fixes are overrides.");
    });
    parts.push({ name: "hash_report.pdf", path: p, sha256: await sha256File(p), kind: "hash report" });
    const csv = path.join(outDir, "hash_report.csv");
    fs.writeFileSync(csv, ["label,file,received_from,received_utc,sha256,rows,vault_check", ...hash.map((h) => [h.label, h.name, h.source, h.received_at, h.sha256, h.rows ?? "", h.vault_check].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))].join("\n"));
    parts.push({ name: "hash_report.csv", path: csv, sha256: await sha256File(csv), kind: "hash report (csv)" });
  }
  if (sec.has("intel")) {
    const a = analysisOf(run.id);
    const intel = intelligence(a.entities, a.relations, a.findings, complaintDomains(complaintsOf(caseId)));
    const p = path.join(outDir, "domain_ip_intelligence.pdf");
    await intelligencePdf(p, `Domain and IP intelligence ${c.case_no}`, stamp, intel);
    parts.push({ name: "domain_ip_intelligence.pdf", path: p, sha256: await sha256File(p), kind: "domain and IP intelligence (offline snapshots)" });
    if (opts.formats.includes("xlsx")) {
      const x = path.join(outDir, "domain_ip_intelligence.xlsx");
      await intelligenceXlsx(x, intel);
      parts.push({ name: "domain_ip_intelligence.xlsx", path: x, sha256: await sha256File(x), kind: "domain and IP intelligence (xlsx)" });
    }
  }
  if (sec.has("transactions")) {
    const txns = transactionsOf(ingestRunIdsOf(caseId, run));
    const x = path.join(outDir, "normalised_transactions.xlsx");
    await transactionsXlsx(x, txns, masked);
    parts.push({ name: "normalised_transactions.xlsx", path: x, sha256: await sha256File(x), kind: `normalised transactions, common schema (${txns.length} rows)` });
    const cv = path.join(outDir, "normalised_transactions.csv");
    fs.writeFileSync(cv, transactionsCsv(txns, masked));
    parts.push({ name: "normalised_transactions.csv", path: cv, sha256: await sha256File(cv), kind: "normalised transactions (csv)" });
  }
  if (sec.has("requests")) {
    const p = path.join(outDir, "requests_and_replies.pdf");
    const reqs = requestsOf(caseId);
    await pdfDoc(p, "Requests and replies log", (doc) => {
      doc.font("Helvetica-Bold").fontSize(15).text("Requests and replies log").font("Helvetica").fontSize(9).fillColor("#555").text(stamp).fillColor("#000").moveDown();
      if (!reqs.length) doc.text("No requests filed.");
      for (const r of reqs) {
        const ev = q.all<any>("SELECT * FROM request_events WHERE request_id = ? ORDER BY at", r.id);
        doc.font("Helvetica-Bold").text(`${r.id} · ${r.org} · ${r.status}`).font("Helvetica").text(`About: ${r.about}`).text(`Provision: ${r.provision ?? "—"}`);
        ev.forEach((e) => doc.fillColor("#555").text(`   ${ist(e.at)} ${e.from_status ?? "—"} → ${e.to_status} by ${e.user_id}${e.note ? ` (${e.note})` : ""}`).fillColor("#000"));
        doc.moveDown(0.4);
      }
    });
    parts.push({ name: "requests_and_replies.pdf", path: p, sha256: await sha256File(p), kind: "requests log" });
  }
  if (sec.has("fixes")) {
    const p = path.join(outDir, "officer_fixes.pdf");
    const ovs = activeOverrides(caseId);
    await pdfDoc(p, "Officer fixes to rows", (doc) => {
      doc.font("Helvetica-Bold").fontSize(15).text("Officer fixes and approved overrides").font("Helvetica").fontSize(9).fillColor("#555").text(stamp).fillColor("#000").moveDown();
      if (!ovs.length) doc.text("No fixes. Every row is as read from the sealed originals.");
      for (const o of ovs) {
        const pl = J.p<any>(o.payload, {});
        const shown = masked ? JSON.parse(JSON.stringify(pl), (_k, v) => (typeof v === "string" ? maskId(v) : v)) : pl;
        doc.text(`${ist(o.created_at)} · ${o.type} · by ${o.created_by} (${o.source}${o.action_id ? ", AI Council action " + o.action_id : ""})`);
        doc.fillColor("#555").text(`   ${JSON.stringify(shown)}${o.reason ? " — " + o.reason : ""}`).fillColor("#000");
      }
    });
    parts.push({ name: "officer_fixes.pdf", path: p, sha256: await sha256File(p), kind: "officer fixes" });
  }
  if (sec.has("annex")) {
    const p = path.join(outDir, "annex_inferences_NOT_EVIDENCE.pdf");
    const debates = q.all<any>("SELECT * FROM council_debates WHERE case_id = ? AND status = 'done' ORDER BY started_at", caseId);
    await pdfDoc(p, "Annex: inferences (not evidence)", (doc) => {
      doc.font("Helvetica-Bold").fontSize(15).fillColor("#9a5800").text("Annex: inferences — NOT EVIDENCE").fillColor("#000");
      doc.font("Helvetica").fontSize(9).text("AI Council output and model suggestions. These are inferences for the investigator, never facts, and are excluded from the trail and the case report.").moveDown();
      if (!debates.length) doc.text("No AI Council debates on this case.");
      for (const d of debates) {
        const v = J.p<any>(d.verdict, {});
        doc.font("Helvetica-Bold").text(`Debate ${d.id} · ${ist(d.started_at)} · models ${Object.values(J.p<Record<string, string>>(d.models, {})).join(", ")}`).font("Helvetica");
        (v.verdicts ?? []).forEach((x: any) => doc.text(`• ${x.finding_id}: ${x.verdict} — ${x.reason ?? ""}`));
        (v.suggestions ?? []).forEach((s: any, i: number) => doc.text(`${i + 1}. ${s.text ?? s}`));
        doc.moveDown(0.5);
      }
    });
    parts.push({ name: "annex_inferences_NOT_EVIDENCE.pdf", path: p, sha256: await sha256File(p), kind: "inferences annex (not evidence)" });
  }
  const manifest = {
    case_no: c.case_no, pack_id: packId, generated_utc: nowIso(), generated_by: user.id, masked, run_id: run.id,
    engine_version: run.engine_version, model_versions: J.p(run.model_versions, {}), contract_version: run.contract_version, case_memory_version: run.case_memory_version,
    sections: [...sec], files: parts.map(({ name, sha256, kind }) => ({ name, sha256, kind })), originals: hash.map((h) => ({ label: h.label, sha256: h.sha256, vault_check: h.vault_check })),
  };
  const zip = new JSZip();
  for (const p of parts) zip.file(p.name, fs.readFileSync(p.path));
  zip.file("manifest.json", JSON.stringify(manifest, null, 2));
  const zipPath = path.join(outDir, `evidence_pack_${c.case_no.replace(/\//g, "-")}_${masked ? "masked" : "FULL"}.zip`);
  fs.writeFileSync(zipPath, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  const zipSha = await sha256File(zipPath);
  audit(user, masked ? "report.export_masked" : "report.export_full", { caseId, target: packId, detail: { sha256: zipSha, sections: [...sec], formats: opts.formats, files: manifest.files.length } });
  return { pack_id: packId, masked, zip: { name: path.basename(zipPath), sha256: zipSha }, files: manifest.files, manifest };
}

export function packFile(caseId: string, packId: string, name: string) {
  if (!/^pack_[0-9a-f]+$/.test(packId) || name.includes("..") || name.includes("/") || name.includes("\\")) return null;
  const dir = path.join(config.exportsDir, caseId, packId);
  for (const p of [path.join(dir, name), path.join(dir, "engine", name)]) if (fs.existsSync(p)) return p;
  if (name.startsWith("case_report.")) {
    const ext = name.split(".").pop();
    const f = fs.existsSync(path.join(dir, "engine")) ? fs.readdirSync(path.join(dir, "engine")).find((x) => x.endsWith("." + ext)) : undefined;
    if (f) return path.join(dir, "engine", f);
  }
  return null;
}
