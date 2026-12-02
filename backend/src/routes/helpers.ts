import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { q } from "../db/index.ts";
import { userForToken, type User } from "../services/auth.ts";
import { HttpError, maskId } from "../services/util.ts";

declare module "fastify" {
  interface FastifyRequest { user: User | null; token: string | null }
}

export function tokenOf(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7);
  const qt = (req.query as any)?.token;
  return typeof qt === "string" ? qt : null;
}

export function me(req: FastifyRequest): User {
  if (!req.user) throw new HttpError(401, "Sign in first");
  return req.user;
}

export const body = <T = any>(req: FastifyRequest) => (req.body ?? {}) as T;
export const params = <T = any>(req: FastifyRequest) => req.params as T;
export const query = <T = any>(req: FastifyRequest) => (req.query ?? {}) as T;

const NUMBER_KEYS = new Set(["number", "account_no", "msisdn", "cp_account_masked"]);
const maskAll = (s: string) => s.replace(/\d(?=(?:\D*\d){4})/g, "X");

// ---------------------------------------------------------------- account-id aliases (grant views)
// Engine account ids embed the account number ("HDFC:50200087431926"). In a grant view each one becomes an alias
// "HDFC:XXXXXXXXXX1926~<keyed hash in letters>": the number is masked, the alias cannot be reversed without the
// server's key, and the server maps it back before a route runs, so links in a grant view keep working.
const ACCT_ID = /^([A-Z][A-Z0-9]{1,11}):(\d{6,})$/;
const ALIAS = /^[A-Z][A-Z0-9]{1,11}:X*\d{4}~[a-z]{12}$/;
const ALIAS_KEY = crypto.randomBytes(32);
const aliases = new Map<string, string>();

export function aliasOf(id: string): string {
  const m = ACCT_ID.exec(id);
  if (!m) return id;
  const h = [...crypto.createHmac("sha256", ALIAS_KEY).update(id).digest().subarray(0, 12)].map((b) => String.fromCharCode(97 + (b % 26))).join("");
  const alias = `${m[1]}:${"X".repeat(m[2].length - 4)}${m[2].slice(-4)}~${h}`;
  aliases.set(alias, id);
  return alias;
}

/** Real account id for an alias (or the value unchanged). Unknown aliases are rebuilt from the ids the app holds. */
export function resolveAlias(v: string): string {
  if (!ALIAS.test(v)) return v;
  if (!aliases.has(v)) {
    for (const r of q.all<{ id: string }>("SELECT DISTINCT account_id AS id FROM transactions UNION SELECT DISTINCT item_id AS id FROM run_items WHERE kind = 'account_risk'")) aliasOf(r.id);
  }
  return aliases.get(v) ?? v;
}

/** preHandler: route params and query values may carry aliases from a grant view. */
export function unaliasRequest(req: FastifyRequest) {
  for (const bag of [req.params, req.query] as Array<Record<string, unknown> | undefined>) {
    if (!bag || typeof bag !== "object") continue;
    for (const [k, v] of Object.entries(bag)) if (typeof v === "string" && v.includes("~")) bag[k] = resolveAlias(v);
  }
}

/**
 * Masks account numbers and phones deep in a payload (need-to-know grant views): account ids become aliases,
 * digit-only strings and the number fields by name are masked, and digit runs of 8+ inside display text too.
 * Other opaque ids (txn_id, edge_id, entity ids …) are left alone so links keep working.
 */
export function maskDeep<T>(v: T, key = ""): T {
  if (typeof v === "string") {
    if (ACCT_ID.test(v)) return aliasOf(v) as any;
    if (NUMBER_KEYS.has(key)) return maskAll(v) as any;
    // other ids stay usable, but an account id inside one (graph group ids "grp:HDFC:…>…") becomes its alias
    if (/_id$|^id$|^source$|^target$|ids$/.test(key)) return v.replace(/[A-Z][A-Z0-9]{1,11}:\d{6,}/g, (m) => aliasOf(m)) as any;
    return maskId(v).replace(/[A-Z][A-Z0-9]{1,11}:\d{6,}/g, (m) => aliasOf(m)).replace(/\d{8,}/g, (m) => maskAll(m)) as any;
  }
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, key)) as any;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskDeep(x, k)])) as any;
  return v;
}

export function sendError(reply: FastifyReply, e: unknown) {
  const err = e as any;
  const status = err instanceof HttpError ? err.status : typeof err?.status === "number" ? err.status : err?.statusCode ?? 500;
  if (status >= 500 && status !== 503) console.error(err);
  return reply.code(status).send({ error: err?.message ?? "Internal error", detail: err?.detail ?? null });
}
