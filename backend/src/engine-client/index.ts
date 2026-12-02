// Engine client factory (ENGINE_MODE: spawn | external). Every response is validated against
// backend/contracts/ (contract 1.1) and mapped to the app's internal types by v11.ts (A1.4).
import { config, type EngineMode } from "../config.ts";
import { HttpEngine } from "./http.ts";
import { SpawnEngine } from "./spawn.ts";
import type { EngineClient } from "./types.ts";
import { v11Client, type RawEngine } from "./v11.ts";

export * from "./types.ts";

export interface EngineHandle {
  client: EngineClient;
  raw: RawEngine;
  mode: EngineMode;
  startError: string | null;
}

export function createEngine(mode: EngineMode = config.engine.mode): EngineHandle {
  let raw: RawEngine;
  let startError: string | null = null;
  if (mode === "external") {
    raw = new HttpEngine(config.engine.url, "external", config.engine.timeoutMs);
  } else {
    const s = new SpawnEngine(config.engine.pythonBin, config.engine.dir, config.engine.spawnPort, config.engine.timeoutMs);
    if (!s.start()) startError = s.startError;
    raw = s;
    mode = "spawn";
  }
  return { client: v11Client(raw), raw, mode, startError };
}
