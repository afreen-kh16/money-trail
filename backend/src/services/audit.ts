// Append-only, hash-chained audit log (A1.9). Each entry's hash covers the previous entry's hash.
import { q, nowIso, J } from "../db/index.ts";
import { canonical, sha256Hex } from "./util.ts";
import { bus } from "./events.ts";

export interface Actor { id: string; role: string }
const GENESIS = "0".repeat(64);

export function audit(actor: Actor | null, action: string, opts: { caseId?: string | null; target?: string | null; detail?: unknown } = {}) {
  const last = q.get<{ seq: number; hash: string }>("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1");
  const entry = {
    seq: (last?.seq ?? 0) + 1,
    at: nowIso(),
    user_id: actor?.id ?? null,
    role: actor?.role ?? null,
    action,
    case_id: opts.caseId ?? null,
    target: opts.target ?? null,
    detail: opts.detail ?? {},
  };
  const prev = last?.hash ?? GENESIS;
  const hash = sha256Hex(prev + canonical(entry));
  q.run(
    "INSERT INTO audit_log (seq, at, user_id, role, action, case_id, target, detail, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)",
    entry.seq, entry.at, entry.user_id, entry.role, entry.action, entry.case_id, entry.target, J.s(entry.detail), prev, hash,
  );
  bus.emitEvent({ type: "audit", case_id: entry.case_id, data: { seq: entry.seq, action } });
  return entry.seq;
}

export function verifyChain() {
  const rows = q.all<any>("SELECT * FROM audit_log ORDER BY seq ASC");
  let prev = GENESIS;
  for (const r of rows) {
    const entry = {
      seq: r.seq, at: r.at, user_id: r.user_id, role: r.role, action: r.action,
      case_id: r.case_id, target: r.target, detail: J.p(r.detail, {}),
    };
    const expect = sha256Hex(prev + canonical(entry));
    if (r.prev_hash !== prev || r.hash !== expect) {
      return { ok: false, entries: rows.length, broken_at: r.seq, expected: expect, found: r.hash };
    }
    prev = r.hash;
  }
  return { ok: true, entries: rows.length, head: prev };
}
