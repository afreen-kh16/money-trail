// Lookup gateway (A1.10). One switch. The engine never uses it (offline snapshots only).
// Live RDAP/DNS/crt.sh lookups are an open decision (WORK_SPLIT §11.4): until it is settled, every
// lookup is served from the cached offline snapshots already in the case, and is logged.
import { q, nowIso, setting } from "../db/index.ts";
import { config } from "../config.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { currentAnalysis } from "./state.ts";

export function gatewayState() {
  const v = setting("gateway_enabled");
  const enabled = v === undefined ? config.gatewayEnabled : v === "1";
  const since = new Date(Date.now() - 86400000).toISOString();
  const s = q.get<{ n: number; c: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(from_cache),0) AS c FROM gateway_log WHERE at >= ?", since)!;
  return {
    enabled, mode: enabled ? "on · passive sources only · logged" : "off · air-gapped (offline snapshots only)",
    live_lookups: false, live_note: "Live lookups are disabled until the open decision on app-side lookups is settled; cached snapshots are used.",
    lookups_today: s.n, from_cache_today: s.c, cache_pct: s.n ? Math.round((s.c / s.n) * 100) : null,
  };
}

export function setGateway(user: User, enabled: boolean) {
  setting("gateway_enabled", enabled ? "1" : "0");
  audit(user, "gateway.switch", { detail: { enabled } });
  return gatewayState();
}

export function lookup(user: User, caseId: string, kind: string, value: string) {
  const a = currentAnalysis(caseId);
  const hit = a.entities.find((e) => e.value.toLowerCase() === value.toLowerCase());
  q.run("INSERT INTO gateway_log (at, kind, query, from_cache, user_id, case_id) VALUES (?,?,?,?,?,?)", nowIso(), kind, value.slice(0, 200), 1, user.id, caseId);
  return { value, kind, from_cache: true, found: !!hit, entity: hit ?? null, snapshot_at: (hit?.attributes as any)?.snapshot_at ?? null, gateway: gatewayState() };
}
