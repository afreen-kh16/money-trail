// Spawn mode (default): start `uvicorn src.server:app --port 8001` in backend/engine/ and talk HTTP to it.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HttpEngine } from "./http.ts";

export class SpawnEngine extends HttpEngine {
  private child: ChildProcess | null = null;
  public lastLog = "";
  public startError: string | null = null;

  constructor(private pythonBin: string, private engineDir: string, private port: number, timeoutMs: number) {
    super(`http://127.0.0.1:${port}/v1`, "spawn", timeoutMs);
  }

  start(): boolean {
    if (!fs.existsSync(path.join(this.engineDir, "src", "server.py"))) {
      this.startError = "backend/engine/src/server.py not found (the analysis engine is not installed)";
      return false;
    }
    if (path.isAbsolute(this.pythonBin) && !fs.existsSync(this.pythonBin)) {
      this.startError = `Python not found at ${this.pythonBin}: run \`npm run setup:engine\` (creates backend/engine/.venv)`;
      return false;
    }
    this.child = spawn(this.pythonBin, ["-m", "uvicorn", "src.server:app", "--host", "127.0.0.1", "--port", String(this.port)], {
      cwd: this.engineDir, windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
    });
    const log = (d: Buffer) => { this.lastLog = (this.lastLog + d.toString()).slice(-4000); };
    this.child.stdout?.on("data", log);
    this.child.stderr?.on("data", log);
    this.child.on("error", (e) => { this.startError = `Cannot start engine: ${e.message}`; });
    this.child.on("exit", (code) => {
      this.startError = `Engine process exited (${code}). Last log: ${this.lastLog.slice(-500)}`;
      this.child = null;
    });
    return true;
  }

  async waitReady(ms = 60000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (!this.child) return false;
      try {
        await this.health();
        return true;
      } catch { await new Promise((r) => setTimeout(r, 700)); }
    }
    return false;
  }

  async close() {
    this.child?.kill();
    this.child = null;
  }
}
