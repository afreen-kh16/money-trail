// One-time setup of the analysis engine (backend/engine): Python 3.11 virtualenv, requirements, HMAC key.
//   npm run setup:engine            install
//   npm run setup:engine -- --warm  also OCR + parse the engine's sample statements once (~15 min on CPU)
// Uses uv (https://docs.astral.sh/uv/), installing it with pip if it is missing; uv fetches Python 3.11 itself.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "engine");
const win = process.platform === "win32";
const venvPy = path.join(ENGINE, ".venv", win ? "Scripts" : "bin", win ? "python.exe" : "python");
const env = { ...process.env, PYTHONIOENCODING: "utf-8" };

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: ENGINE, stdio: "inherit", env, ...opts });
  if (r.status !== 0) { console.error(`failed (${r.status ?? r.error?.message})`); process.exit(1); }
}
const ok = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;

if (!fs.existsSync(path.join(ENGINE, "src", "server.py"))) { console.error("backend/engine/src/server.py not found"); process.exit(1); }
const py = ["python", "python3", "py"].find((p) => ok(p, ["--version"]));
let uv = ok("uv", ["--version"]) ? ["uv"] : py && ok(py, ["-m", "uv", "--version"]) ? [py, "-m", "uv"] : null;
if (!uv) {
  if (!py) { console.error("Python is needed to install uv: install Python 3.11+ first"); process.exit(1); }
  run(py, ["-m", "pip", "install", "--user", "uv"]);
  uv = [py, "-m", "uv"];
}
const [uvCmd, ...uvPre] = uv;
if (!fs.existsSync(venvPy)) run(uvCmd, [...uvPre, "venv", "--python", "3.11", ".venv"]);
run(uvCmd, [...uvPre, "pip", "install", "--python", venvPy, "-r", "requirements.txt",
  "--index-strategy", "unsafe-best-match", "--extra-index-url", "https://download.pytorch.org/whl/cpu"]);
if (!fs.existsSync(path.join(ENGINE, ".secrets", "env"))) run(venvPy, ["-m", "src.cli", "setup"]);
for (const f of ["m1_column_mapper", "m2_crf", "m3_pair_scorer", "m6_mule", "m7_isoforest", "m8_roles", "m9_domain_risk", "m10_fusion"]) {
  if (!fs.existsSync(path.join(ENGINE, "models", `${f}.joblib`))) console.warn(`warning: models/${f}.joblib missing: bands fall back to rules only`);
}
if (process.argv.includes("--warm")) run(venvPy, ["-c", "from src.case import load_statements; load_statements()"]);
console.log("Engine ready. `npm run dev` starts it with the backend (ENGINE_MODE=spawn).");
