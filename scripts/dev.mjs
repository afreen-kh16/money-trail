// One command to run both: backend (Fastify, :8080) and frontend (Vite, :5173, proxies /api).
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const procs = [
  ["backend", spawn(npm, ["run", "dev"], { cwd: path.join(root, "backend"), shell: true })],
  ["frontend", spawn(npm, ["run", "dev"], { cwd: path.join(root, "frontend"), shell: true })],
];
for (const [name, p] of procs) {
  const tag = name === "backend" ? "\x1b[36m[backend]\x1b[0m " : "\x1b[35m[frontend]\x1b[0m ";
  const out = (d) => process.stdout.write(d.toString().split(/\r?\n/).filter(Boolean).map((l) => tag + l).join("\n") + "\n");
  p.stdout.on("data", out);
  p.stderr.on("data", out);
  p.on("exit", (code) => { console.log(`${tag}exited ${code}`); for (const [, q] of procs) q.kill(); process.exit(code ?? 0); });
}
process.on("SIGINT", () => { for (const [, p] of procs) p.kill(); process.exit(0); });
console.log("DhanSutra dev: open http://localhost:5173");
