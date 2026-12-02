"""Evidence table and engine store (SQLite). Every input file is hashed with SHA-256 at ingest."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .config import ROOT, STORE

SCHEMA = """
CREATE TABLE IF NOT EXISTS evidence (
  sha256 TEXT PRIMARY KEY, file_name TEXT, rel_path TEXT, size INTEGER, kind TEXT,
  first_seen_utc TEXT, case_id TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY, case_id TEXT, op TEXT, created_utc TEXT, versions TEXT, overrides TEXT, result TEXT
);
CREATE TABLE IF NOT EXISTS entity_index (
  entity_key TEXT, entity_type TEXT, case_id TEXT, role TEXT, role_weight REAL, fanout INTEGER,
  PRIMARY KEY (entity_key, case_id, role)
);
CREATE TABLE IF NOT EXISTS exclusions (entity_key TEXT PRIMARY KEY, reason TEXT);
CREATE TABLE IF NOT EXISTS alerts (
  alert_id TEXT PRIMARY KEY, entity_key TEXT, entity_type TEXT, cases TEXT, recurrence REAL, created_utc TEXT
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
"""


def connect(db: Path = STORE) -> sqlite3.Connection:
    con = sqlite3.connect(db)
    con.executescript(SCHEMA)
    return con


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def register(p: Path, kind: str, case_id: str | None = None, con: sqlite3.Connection | None = None,
             expected_sha256: str | None = None) -> str:
    """Hash a file, check it against the hash the app sent (if any), and record it in the evidence table."""
    digest = sha256_file(p)
    if expected_sha256 and expected_sha256.lower() != digest:
        raise ValueError(f"SHA-256 mismatch for {p.name}: app sent {expected_sha256}, file is {digest}")
    own = con is None
    con = con or connect()
    try:
        rel = str(p.resolve().relative_to(ROOT)) if p.resolve().is_relative_to(ROOT) else str(p)
    except Exception:
        rel = str(p)
    con.execute(
        "INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,?)",
        (digest, p.name, rel, p.stat().st_size, kind, datetime.now(timezone.utc).isoformat(), case_id),
    )
    con.commit()
    if own:
        con.close()
    return digest


def save_run(run_id: str, case_id: str, op: str, versions: dict, overrides: dict, result: dict) -> None:
    con = connect()
    con.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?,?,?)",
        (run_id, case_id, op, datetime.now(timezone.utc).isoformat(), json.dumps(versions),
         json.dumps(overrides), json.dumps(result, default=str)),
    )
    con.commit()
    con.close()


def load_run(run_id: str) -> dict | None:
    con = connect()
    row = con.execute("SELECT result FROM runs WHERE run_id=?", (run_id,)).fetchone()
    con.close()
    return json.loads(row[0]) if row else None


def latest_run(case_id: str, op: str) -> tuple[str, dict] | None:
    con = connect()
    row = con.execute(
        "SELECT run_id, result FROM runs WHERE case_id=? AND op=? ORDER BY created_utc DESC LIMIT 1", (case_id, op)
    ).fetchone()
    con.close()
    return (row[0], json.loads(row[1])) if row else None
