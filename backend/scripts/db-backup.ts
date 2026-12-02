// Snapshot of the app database (cases, evidence records, audit log, the imported NCRP lookup, Chair verdicts).
//   npm --prefix backend run db:backup            → storage/backups/app-<UTC time>.sqlite (keeps the newest 3)
// Safe while the app is running: SQLite's VACUUM INTO writes one consistent copy.
// Restore: npm --prefix backend run db:restore -- <backup file>   (with the app stopped)
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../src/config.ts";

const dir = path.join(path.dirname(config.dbPath), "backups");
fs.mkdirSync(dir, { recursive: true });
const out = path.join(dir, `app-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}Z.sqlite`);
const t0 = Date.now();
const db = new DatabaseSync(config.dbPath, { readOnly: true });
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
const counts = Object.fromEntries(["cases", "evidence_files", "audit_log", "ncrp_trail", "ncrp_complaints", "ncrp_accounts", "ncrp_verdicts"].map((t) => {
  try { return [t, (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]; } catch { return [t, 0]; }
}));
db.close();
const keep = fs.readdirSync(dir).filter((f) => /^app-.*\.sqlite$/.test(f)).sort().reverse();
for (const old of keep.slice(3)) fs.rmSync(path.join(dir, old), { force: true });
console.log(`Backup written in ${Math.round((Date.now() - t0) / 1000)} s: ${out} (${Math.round(fs.statSync(out).size / 1048576)} MB)`);
console.log(counts);
