import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const envFile = path.join(BACKEND_DIR, ".env");
if (fs.existsSync(envFile) && !process.env.DHANSUTRA_SKIP_ENV_FILE) process.loadEnvFile(envFile);

const env = (k: string, d: string) => (process.env[k] ?? "").trim() || d;
const num = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && process.env[k] !== "" && process.env[k] !== undefined ? v : d;
};
const bool = (k: string, d: boolean) => {
  const v = process.env[k];
  if (v === undefined || v === "") return d;
  return /^(1|true|yes|on)$/i.test(v);
};
const resolve = (p: string) => (path.isAbsolute(p) ? p : path.resolve(BACKEND_DIR, p));

export type EngineMode = "spawn" | "external";

const ENGINE_DIR = path.join(BACKEND_DIR, "engine");
/** The engine's own virtualenv (npm run setup:engine), else whatever `python` is on PATH. */
const venvPython = [path.join(ENGINE_DIR, ".venv", "Scripts", "python.exe"), path.join(ENGINE_DIR, ".venv", "bin", "python")].find((p) => fs.existsSync(p));

const dataDir = resolve(env("DATA_DIR", "./storage"));

export const config = {
  port: num("PORT", 8080),
  engine: {
    mode: (env("ENGINE_MODE", "spawn") === "external" ? "external" : "spawn") as EngineMode,
    url: env("ENGINE_URL", "http://127.0.0.1:8001/v1"),
    pythonBin: env("PYTHON_BIN", venvPython ?? "python"),
    dir: ENGINE_DIR,
    spawnPort: num("ENGINE_SPAWN_PORT", 8001),
    timeoutMs: num("ENGINE_TIMEOUT_MS", 15 * 60 * 1000),
  },
  ollama: {
    url: env("OLLAMA_URL", "http://127.0.0.1:11434"),
    models: {
      prosecutor: env("COUNCIL_MODEL_PROSECUTOR", "qwen2.5:3b"),
      defence: env("COUNCIL_MODEL_DEFENCE", "llama3.2:3b"),
      auditor: env("COUNCIL_MODEL_AUDITOR", "llama3.2:3b"),
      chair: env("COUNCIL_MODEL_CHAIR", "qwen2.5:3b"),
    } as Record<string, string>,
    rounds: num("COUNCIL_ROUNDS", 2),
    temperature: num("COUNCIL_TEMPERATURE", 0.2),
    timeoutS: num("COUNCIL_TIMEOUT_S", 300),
    maxTokens: num("COUNCIL_MAX_TOKENS", 1600),
    sequential: bool("COUNCIL_SEQUENTIAL", true),
    briefTokenBudget: num("COUNCIL_BRIEF_TOKENS", 4500),
    /** Upper bound for Ollama's context window. Each call asks for prompt + answer (Ollama's default of 4096 silently
     *  drops the start of a longer prompt, which is where the role instructions are). */
    numCtxMax: num("COUNCIL_NUM_CTX_MAX", 12288),
  },
  dataDir,
  evidenceDir: path.join(dataDir, "evidence"),
  exportsDir: path.join(dataDir, "exports"),
  dbPath: resolve(env("DB_URL", "./storage/app.sqlite")),
  gatewayEnabled: bool("GATEWAY_ENABLED", false),
  contractsDir: path.join(BACKEND_DIR, "contracts"),
  probe: { maxRows: 500, timeoutMs: 2000 },
};

for (const d of [config.dataDir, config.evidenceDir, config.exportsDir]) fs.mkdirSync(d, { recursive: true });
