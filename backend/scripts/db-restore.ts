// Puts a backup from `npm run db:backup` back as the app database.
//   npm --prefix backend run db:restore -- <backup file>       (stop `npm run dev` first)
// The current database is kept beside it as app.sqlite.before-restore-<time>.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../src/config.ts";

const src = process.argv[2];
if (!src || !fs.existsSync(src)) {
  const dir = path.join(path.dirname(config.dbPath), "backups");
  const list = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".sqlite")).sort().reverse() : [];
  console.error(`usage: npm run db:restore -- <backup file>\nbackups in ${dir}:\n  ${list.join("\n  ") || "(none)"}`);
  process.exit(2);
}
const inUse = await new Promise<boolean>((res) => {
  const s = net.createServer().once("error", () => res(true)).once("listening", () => s.close(() => res(false)));
  s.listen(config.port, "127.0.0.1");
});
if (inUse) { console.error(`The app is still running on port ${config.port}. Stop npm run dev, then run this again.`); process.exit(1); }
const check = new DatabaseSync(src, { readOnly: true });
const ok = (check.prepare("PRAGMA integrity_check").get() as Record<string, string>).integrity_check;
check.close();
if (ok !== "ok") { console.error(`The backup failed SQLite's integrity check: ${ok}`); process.exit(1); }
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
if (fs.existsSync(config.dbPath)) fs.renameSync(config.dbPath, `${config.dbPath}.before-restore-${stamp}`);
for (const ext of ["-wal", "-shm"]) fs.rmSync(config.dbPath + ext, { force: true });
fs.copyFileSync(src, config.dbPath);
console.log(`Restored ${src} → ${config.dbPath}. The previous database is kept as app.sqlite.before-restore-${stamp}.`);
