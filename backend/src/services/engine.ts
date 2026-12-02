// Holds the active engine adapter and its health, and lets an administrator switch between spawn and external.
import { config, type EngineMode } from "../config.ts";
import { createEngine, type EngineHandle, type Health, type Envelope, EngineError } from "../engine-client/index.ts";
import { bus } from "./events.ts";

export interface EngineStatus {
  mode: EngineMode; online: boolean; checked_at: string | null; error: string | null;
  engine_version: string | null; contract_version: string | null; model_versions: Record<string, string>;
  case_memory_version: string | null; health: Health | null; rules_only: boolean;
}

let handle: EngineHandle = null as unknown as EngineHandle;
const status: EngineStatus = {
  mode: config.engine.mode, online: false, checked_at: null, error: null, engine_version: null,
  contract_version: null, model_versions: {}, case_memory_version: null, health: null, rules_only: false,
};

export function initEngine(mode: EngineMode = config.engine.mode) {
  handle?.client.close?.().catch(() => {});
  handle = createEngine(mode);
  status.mode = handle.mode;
  status.error = handle.startError;
  status.online = false;
  return handle;
}

export const engine = () => handle.client;
export const engineHandle = () => handle;
export const engineStatus = () => status;

export async function checkEngine(): Promise<EngineStatus> {
  const was = status.online;
  try {
    const env: Envelope<Health> = await handle.client.health();
    Object.assign(status, {
      online: true, error: null, checked_at: new Date().toISOString(), engine_version: env.engine_version,
      contract_version: env.contract_version, model_versions: env.model_versions, case_memory_version: env.case_memory_version,
      health: env.result, rules_only: Object.entries(env.result.models_loaded).some(([k, v]) => ["M6", "M7", "M8"].includes(k) && !v),
    });
  } catch (e) {
    status.online = false;
    status.checked_at = new Date().toISOString();
    status.error = e instanceof EngineError ? e.message : String((e as Error)?.message ?? e);
    if (handle.startError) status.error = `${handle.startError}${status.error ? ` · ${status.error}` : ""}`;
  }
  if (was !== status.online) bus.emitEvent({ type: "system", data: { engine: status } });
  return status;
}

/** Spawn mode needs a moment for uvicorn to load the models. */
export async function waitForSpawn(ms = 180000) {
  const raw: any = handle.raw;
  if (handle.mode === "spawn" && typeof raw.waitReady === "function" && !handle.startError) await raw.waitReady(ms);
}
