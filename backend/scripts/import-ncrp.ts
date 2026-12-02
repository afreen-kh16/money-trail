// Imports a folder of NCRP money-trail workbooks (.xlsx) and complaint-register exports (.csv) into the app's
// NCRP lookup.   npm --prefix backend run ncrp:import -- "<folder>" [--reset]
// Files already imported (same SHA-256) are skipped, so the command can be re-run after adding files.
// --reset empties the NCRP lookup first (cases, evidence and the audit log are not touched).
import { filesIn, importNcrp, ncrpStats, resetNcrp } from "../src/services/ncrp.ts";

const args = process.argv.slice(2);
const folder = args.find((a) => !a.startsWith("--"));
if (!folder) {
  console.error('usage: npm run ncrp:import -- "<folder with .xlsx / .csv files>" [--reset]');
  process.exit(2);
}
if (args.includes("--reset")) {
  if (!args.includes("--yes")) {
    const s = ncrpStats();
    console.error(`--reset deletes the whole NCRP lookup (${s.trail_rows} trail rows, ${s.register_rows} register rows from ${s.imported} files) before importing.\nTake a backup first (npm run db:backup), then add --yes to confirm. Without --reset, files already imported are simply skipped.`);
    process.exit(1);
  }
  resetNcrp(null);
  console.log("NCRP lookup emptied (--reset --yes)");
}
const files = filesIn(folder);
console.log(`NCRP import: ${files.length} files in ${folder}`);
const r = await importNcrp(files, null, (s) => console.log("  " + s));
const s = ncrpStats();
console.log(`\nDone in ${r.seconds}s: ${r.imported} imported, ${r.skipped_known} already there, ${r.failed.length} failed.`);
for (const f of r.failed) console.log(`  failed: ${f.name}: ${f.error}`);
console.log(`Now in the app: ${s.trail_rows} trail rows (${s.trail_acks} acknowledgements), ${s.register_rows} complaint-register rows, ${s.accounts} accounts (${s.multi_complaint_accounts} in 2+ complaints, ${s.nodal_accounts} nodal / merchant pool accounts).`);
