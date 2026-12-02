// App database. SQLite via Node's built-in `node:sqlite` (zero native builds).
// The schema avoids SQLite-only features so it ports to PostgreSQL (JSON columns become jsonb).
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { config } from "../config.ts";

const MIGRATIONS: string[] = [
  /* 001 core */ `
  CREATE TABLE users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, unit TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
  CREATE TABLE cases (
    id TEXT PRIMARY KEY, case_no TEXT NOT NULL UNIQUE, title TEXT NOT NULL, fraud_type TEXT NOT NULL,
    status TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), unit TEXT NOT NULL,
    summary TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE case_members (case_id TEXT NOT NULL, user_id TEXT NOT NULL, member_role TEXT NOT NULL, PRIMARY KEY (case_id, user_id));
  CREATE TABLE access_grants (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, user_id TEXT NOT NULL, granted_by TEXT NOT NULL,
    reason TEXT NOT NULL, alert_id TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE evidence_files (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id), label TEXT NOT NULL,
    sha256 TEXT NOT NULL, original_name TEXT NOT NULL, size INTEGER NOT NULL, kind TEXT NOT NULL,
    source TEXT NOT NULL, received_at TEXT NOT NULL, stored_path TEXT NOT NULL, uploaded_by TEXT NOT NULL,
    stage TEXT NOT NULL, stage_detail TEXT, statement_id TEXT, ingest_run_id TEXT, rows INTEGER,
    balance_pass_rate REAL, needs_review INTEGER NOT NULL DEFAULT 0, reply_to_request TEXT,
    UNIQUE (case_id, sha256)
  );
  CREATE TABLE pipeline_runs (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, kind TEXT NOT NULL, file_id TEXT, status TEXT NOT NULL,
    trigger TEXT NOT NULL, parent_run_id TEXT, engine_mode TEXT NOT NULL,
    contract_version TEXT, engine_version TEXT, model_versions TEXT, case_memory_version TEXT,
    overrides TEXT NOT NULL, overrides_applied TEXT, ingest_run_ids TEXT, warnings TEXT, error TEXT,
    progress TEXT, started_at TEXT NOT NULL, finished_at TEXT, created_by TEXT
  );
  CREATE INDEX pipeline_runs_case ON pipeline_runs (case_id, kind, started_at);
  CREATE TABLE run_items (
    run_id TEXT NOT NULL, case_id TEXT NOT NULL, kind TEXT NOT NULL, item_id TEXT NOT NULL, json TEXT NOT NULL,
    PRIMARY KEY (run_id, kind, item_id)
  );
  CREATE INDEX run_items_case ON run_items (case_id, kind);
  CREATE TABLE transactions (
    run_id TEXT NOT NULL, case_id TEXT NOT NULL, txn_id TEXT NOT NULL, statement_id TEXT NOT NULL,
    account_id TEXT NOT NULL, direction TEXT NOT NULL, amount REAL NOT NULL, balance REAL, channel TEXT NOT NULL,
    ts_utc TEXT, ts_local TEXT NOT NULL, hour_ist INTEGER, weekday_ist INTEGER, utr_canonical TEXT,
    cp_vpa TEXT, cp_name TEXT, cp_account_masked TEXT, cp_bank TEXT, balance_ok INTEGER, excluded INTEGER NOT NULL,
    parse_confidence REAL NOT NULL, json TEXT NOT NULL,
    PRIMARY KEY (run_id, txn_id)
  );
  CREATE INDEX transactions_case ON transactions (case_id, account_id);
  CREATE TABLE overrides (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, source TEXT NOT NULL,
    action_id TEXT, reason TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
    removed_at TEXT, removed_by TEXT
  );
  CREATE TABLE crosscase_alerts (
    alert_id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new', raised_in_case TEXT, raised_by_run TEXT, created_at TEXT NOT NULL,
    dismissed_reason TEXT
  );
  CREATE TABLE alert_cases (alert_id TEXT NOT NULL, case_id TEXT NOT NULL, role TEXT NOT NULL, role_weight REAL NOT NULL, PRIMARY KEY (alert_id, case_id));
  CREATE TABLE lawful_requests (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, target_type TEXT NOT NULL, org TEXT NOT NULL, about TEXT NOT NULL,
    status TEXT NOT NULL, provision TEXT, draft_template TEXT, draft_text TEXT NOT NULL, identifiers TEXT NOT NULL,
    suggestion TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    supervisor_note TEXT, sent_at TEXT, reply_file_id TEXT, source_run_id TEXT
  );
  CREATE TABLE request_events (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL,
    user_id TEXT NOT NULL, note TEXT, at TEXT NOT NULL
  );
  CREATE TABLE council_debates (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, brief_hash TEXT,
    brief TEXT, models TEXT NOT NULL, settings TEXT NOT NULL, analyze_run_id TEXT, verdict TEXT, error TEXT,
    started_by TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT
  );
  CREATE TABLE council_messages (
    id TEXT PRIMARY KEY, debate_id TEXT NOT NULL, seq INTEGER NOT NULL, round INTEGER NOT NULL, phase TEXT NOT NULL,
    agent TEXT NOT NULL, model TEXT NOT NULL, content TEXT, raw TEXT, grounded INTEGER, ungrounded_ids TEXT,
    prompt_hash TEXT, note TEXT, duration_ms INTEGER, created_at TEXT NOT NULL
  );
  CREATE TABLE council_actions (
    id TEXT PRIMARY KEY, debate_id TEXT NOT NULL, case_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL,
    reason TEXT NOT NULL, cites TEXT NOT NULL, proposed_by TEXT NOT NULL, excerpt TEXT, grounded INTEGER NOT NULL,
    status TEXT NOT NULL, preview TEXT, decided_by TEXT, decided_at TEXT, decision_reason TEXT, override_ids TEXT,
    run_before TEXT, run_after TEXT, result TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE probes (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, debate_id TEXT, agent TEXT, spec TEXT NOT NULL, sql TEXT,
    params TEXT, result TEXT, error TEXT, row_count INTEGER, watch INTEGER NOT NULL DEFAULT 0, watch_name TEXT,
    created_by TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE review_flags (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, target TEXT NOT NULL, reason TEXT NOT NULL, source TEXT NOT NULL,
    action_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, cleared_at TEXT
  );
  CREATE TABLE officer_reviews (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, account_id TEXT NOT NULL, decision TEXT NOT NULL,
    reason TEXT, user_id TEXT NOT NULL, at TEXT NOT NULL
  );
  CREATE TABLE audit_log (
    seq INTEGER PRIMARY KEY, at TEXT NOT NULL, user_id TEXT, role TEXT, action TEXT NOT NULL, case_id TEXT,
    target TEXT, detail TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
  );
  CREATE TABLE gateway_log (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, query TEXT NOT NULL, from_cache INTEGER NOT NULL,
    user_id TEXT, case_id TEXT
  );
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE access_requests (
    id TEXT PRIMARY KEY, case_id TEXT NOT NULL, user_id TEXT NOT NULL, alert_id TEXT, reason TEXT NOT NULL,
    status TEXT NOT NULL, decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL
  );
  `,
  /* 002 NCRP bulk lookup: money-trail workbooks + complaint register, searchable by account (services/ncrp.ts) */ `
  CREATE TABLE ncrp_files (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL UNIQUE, size INTEGER NOT NULL,
    kind TEXT NOT NULL, status TEXT NOT NULL, error TEXT, rows INTEGER NOT NULL DEFAULT 0, sheets TEXT,
    imported_at TEXT NOT NULL, imported_by TEXT
  );
  CREATE TABLE ncrp_trail (
    id INTEGER PRIMARY KEY, file_id TEXT NOT NULL, sheet TEXT NOT NULL, kind TEXT NOT NULL, row_no INTEGER NOT NULL,
    ack TEXT, layer INTEGER, from_acct TEXT, from_utr TEXT, to_acct TEXT, to_bank TEXT, ifsc TEXT, txn_date TEXT,
    to_utr TEXT, amount REAL, disputed REAL, action_bank TEXT, action_date TEXT, remarks TEXT, extra TEXT
  );
  CREATE INDEX ncrp_trail_from ON ncrp_trail (from_acct);
  CREATE INDEX ncrp_trail_to ON ncrp_trail (to_acct);
  CREATE INDEX ncrp_trail_ack ON ncrp_trail (ack, kind, layer);
  CREATE INDEX ncrp_trail_from_utr ON ncrp_trail (from_utr);
  CREATE INDEX ncrp_trail_to_utr ON ncrp_trail (to_utr);
  CREATE TABLE ncrp_complaints (
    id INTEGER PRIMARY KEY, file_id TEXT NOT NULL, row_no INTEGER NOT NULL, ack TEXT, district_ps TEXT,
    complainant_name TEXT, complainant_mobile TEXT, utrs TEXT, banks TEXT, account TEXT, amounts TEXT, total REAL,
    entry_by TEXT, entry_date TEXT, status TEXT, action_date TEXT, action_by TEXT
  );
  CREATE INDEX ncrp_complaints_ack ON ncrp_complaints (ack);
  CREATE INDEX ncrp_complaints_account ON ncrp_complaints (account);
  CREATE INDEX ncrp_complaints_mobile ON ncrp_complaints (complainant_mobile);
  CREATE TABLE ncrp_complaint_utrs (utr TEXT NOT NULL, complaint_id INTEGER NOT NULL);
  CREATE INDEX ncrp_complaint_utrs_utr ON ncrp_complaint_utrs (utr);
  CREATE TABLE ncrp_accounts (
    acct TEXT PRIMARY KEY, rows INTEGER NOT NULL, acks INTEGER NOT NULL, received REAL NOT NULL, sent REAL NOT NULL,
    held REAL NOT NULL, cash_out REAL NOT NULL, senders INTEGER NOT NULL, receivers INTEGER NOT NULL,
    min_layer INTEGER, max_layer INTEGER, bank TEXT, in_register INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX ncrp_accounts_acks ON ncrp_accounts (acks DESC);
  `,
  /* 003 NCRP: the portal's nodal flag (transfers into payment-aggregator / merchant settlement accounts) */ `
  ALTER TABLE ncrp_trail ADD COLUMN nodal INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ncrp_accounts ADD COLUMN recv_rows INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ncrp_accounts ADD COLUMN nodal_in INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ncrp_accounts ADD COLUMN is_nodal INTEGER NOT NULL DEFAULT 0;
  `,
  /* 004 NCRP: the Council Chair's verdict on an account (AI inference, cached per brief) */ `
  CREATE TABLE ncrp_verdicts (
    id TEXT PRIMARY KEY, acct TEXT NOT NULL, model TEXT NOT NULL, brief_hash TEXT NOT NULL, brief TEXT NOT NULL,
    verdict TEXT, raw TEXT, checks TEXT, error TEXT, duration_ms INTEGER, created_by TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX ncrp_verdicts_acct ON ncrp_verdicts (acct, created_at);
  `,
];

export const db = new DatabaseSync(config.dbPath);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
{
  const applied = new Set((db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map((r) => r.version));
  MIGRATIONS.forEach((sql, i) => {
    const v = i + 1;
    if (applied.has(v)) return;
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(v, new Date().toISOString());
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });
}

type Params = SQLInputValue[];
const norm = (p: unknown[]): Params => p.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v)) as Params;

export const q = {
  all<T = Record<string, unknown>>(sql: string, ...p: unknown[]): T[] {
    return db.prepare(sql).all(...norm(p)) as T[];
  },
  get<T = Record<string, unknown>>(sql: string, ...p: unknown[]): T | undefined {
    return db.prepare(sql).get(...norm(p)) as T | undefined;
  },
  run(sql: string, ...p: unknown[]) {
    return db.prepare(sql).run(...norm(p));
  },
};

let depth = 0;
export function tx<T>(fn: () => T): T {
  if (depth > 0) return fn();
  depth++;
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    depth--;
  }
}

export const J = {
  s: (v: unknown) => JSON.stringify(v ?? null),
  p: <T = any>(v: unknown, d: T = null as T): T => {
    if (v === null || v === undefined || v === "") return d;
    try { return JSON.parse(String(v)) as T; } catch { return d; }
  },
};

export const nowIso = () => new Date().toISOString();

export function setting(key: string): string | undefined;
export function setting(key: string, value: string): void;
export function setting(key: string, value?: string) {
  if (value === undefined) return q.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
  q.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
}
