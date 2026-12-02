"""Case loading: statements (M1/M2), complaints and NCRP exports for the sample case, cached in work/.

Case manifests follow the README story: CASE-A (TradeMax / Golden Sunrise: victims V1, V2) and CASE-B
(EarnDaily task scam: victim V3). The officer of each case uploads the statements on its own trail;
L2b and L2c appear in both, which is what cross-case memory (M10) must discover on its own.
"""
from __future__ import annotations

import json
import pickle
from pathlib import Path

import pandas as pd

from .config import CFG, SAMPLE, WORK
from .evidence import connect, register
from .ingest.complaints import parse_complaint_md, read_ncrp_workbook
from .ingest.readers import read_statement
from .normalize.statement import ingest_table

ST = SAMPLE / "01_bank_statements"
CP = SAMPLE / "02_complaints"

# NCRP money-trail exports are unit-wide evidence: every case reads all of them (roots for other victims and for
# another case's money arriving from accounts with no statement here; reconciliation filters by the case's own acks)
CASES = {
    "CASE-A": {
        "complaints": ["complaint_32710267642011_V1.md", "complaint_32710267251706_V2.md"],
        "statements": ["SBI_32784519066_Ramesh.xlsx", "PNB_4012000100093561_Sunita.csv",
                       "HDFC_50200087431926_Ms.xlsx", "ICICI_071405003318_Shiv.pdf", "SBI_39871045562_R.pdf",
                       "AXIS_922020061187415_Om.xlsx", "PNB_0631000109874412_Rakesh.pdf",
                       "ICICI_626501524879_Vikram.xlsx", "BOB_29840100017733_Manoj_scanned.pdf",
                       "KOTAK_4911276654_Gupta.pdf", "HDFC_50200099812345_Rajasthan.xlsx"],
    },
    "CASE-B": {
        "complaints": ["complaint_32710261978198_V3.md"],
        "statements": ["AXIS_918010043377251_Mohd.pdf", "KOTAK_6012874419_Priya.xlsx",
                       "AXIS_922020061187415_Om.xlsx", "PNB_0631000109874412_Rakesh.pdf",
                       "ICICI_626501524879_Vikram.xlsx", "BOB_29840100017733_Manoj_scanned.pdf"],
    },
}


def ingest_statement_file(p: Path, case_id: str | None = None, overrides: dict | None = None, progress=None,
                          expected_sha256: str | None = None) -> dict:
    con = connect()
    sha = register(p, "statement", case_id, con, expected_sha256)
    con.close()
    t = read_statement(p, progress=progress)
    return ingest_table(t, sha, overrides)


def _cache(name: str) -> Path:
    return WORK / f"{name}.pkl"


def load_statements(refresh: bool = False) -> dict[str, dict]:
    """All 13 sample statements ingested once (OCR is cached separately by file hash)."""
    c = _cache("sample_statements")
    if c.exists() and not refresh:
        return pickle.loads(c.read_bytes())
    out = {}
    for p in sorted(ST.glob("*")):
        out[p.name] = ingest_statement_file(p)
    c.write_bytes(pickle.dumps(out))
    return out


def load_complaints() -> dict[str, dict]:
    out = {}
    con = connect()
    for p in sorted(CP.glob("complaint_*.md")):
        register(p, "complaint", None, con)
        out[p.name] = parse_complaint_md(p)
    con.close()
    return out


def load_ncrp_sample() -> dict[str, dict]:
    out = {}
    con = connect()
    for p in sorted((CP / "ncrp_money_trail_exports").glob("*.xlsx")):
        register(p, "ncrp_export", None, con)
        out[p.name] = read_ncrp_workbook(p)
    con.close()
    return out


def txn_frame(statements: dict[str, dict], files: list[str] | None = None) -> pd.DataFrame:
    rows = []
    for fname, r in statements.items():
        if files is not None and fname not in files:
            continue
        rows += r["transactions"]
    df = pd.DataFrame(rows)
    df["ts"] = pd.to_datetime(df["ts_utc"])
    return df


def accounts_frame(statements: dict[str, dict], files: list[str] | None = None) -> pd.DataFrame:
    rows = []
    for fname, r in statements.items():
        if files is not None and fname not in files:
            continue
        s = r["statement"]
        rows.append({"account_id": s["account"]["account_id"], "number": s["account"]["number"],
                     "holder": s["account"]["holder"], "ifsc": s["account"]["ifsc"], "bank": s["bank"],
                     "statement_id": s["statement_id"], "file": fname, "opening_balance": s["opening_balance"],
                     "closing_balance": s["closing_balance"], "period_from": s["period"]["from"],
                     "period_to": s["period"]["to"]})
    return pd.DataFrame(rows)


def case_bundle(case_id: str, statements: dict | None = None) -> dict:
    statements = statements or load_statements()
    man = CASES[case_id]
    comps = load_complaints()
    ncrp = load_ncrp_sample()
    return _bundle(case_id, [comps[f] for f in man["complaints"]], [ncrp[f] for f in sorted(ncrp)],
                   {f: statements[f] for f in man["statements"]})


def _bundle(case_id: str, complaints: list[dict], ncrp: list[dict], statements: dict) -> dict:
    from .normalize.narration import propagate_exit_types

    if not statements:
        raise ValueError(f"{case_id}: no bank statement in the case yet; upload at least one statement to analyse")
    txns, accts = txn_frame(statements), accounts_frame(statements)
    propagate_exit_types(txns, list(accts["holder"].dropna()), int(CFG["trail"]["exit_name_prefix"]))
    return {"case_id": case_id, "complaints": complaints, "ncrp": ncrp, "txns": txns, "accounts": accts,
            "statements": statements}


# ------------------------------------------------------------------ cases built from uploaded files (app)
# The app sends the case's analysis-ready files in the analyze body:
#   files: [{path, sha256, kind, name}]   kind = statement | complaint | ncrp_workbook | bank_kyc | bank_login | ...
# Statements are cached per file hash when no override touches them, so re-runs take seconds.
STMT_CACHE = WORK / "stmt_cache"


def _statement_key(f: dict, used: set) -> str:
    k = f.get("name") or Path(f["path"]).name
    if k in used:
        k = f"{f['sha256'][:8]}_{k}"
    used.add(k)
    return k


def files_statements(files: list[dict], overrides: dict | None = None, progress=None) -> dict[str, dict]:
    overrides = overrides or {}
    touched = set(overrides.get("column_map", {}) or {})
    for key in ("row_exclusions", "cell_corrections"):
        for x in overrides.get(key, []) or []:
            touched.add(x["txn_id"].split(":")[0])
    STMT_CACHE.mkdir(parents=True, exist_ok=True)
    out, used = {}, set()
    for f in files:
        if f["kind"] != "statement":
            continue
        p, sha = Path(f["path"]), f["sha256"].lower()
        hit = sha in {t[3:] for t in touched} or any(sha.startswith(t[3:]) for t in touched if t.startswith("st_"))
        c = STMT_CACHE / f"{sha}.pkl"
        if not hit and c.exists():
            r = pickle.loads(c.read_bytes())
        else:
            r = ingest_statement_file(p, None, overrides if hit else None, progress, sha)
            if not hit:
                c.write_bytes(pickle.dumps(r))
        out[_statement_key(f, used)] = r
    return out


def files_bundle(case_id: str, files: list[dict], statements: dict) -> dict:
    comps, ncrp = [], []
    con = connect()
    for f in files:
        p = Path(f["path"])
        if f["kind"] == "complaint":
            register(p, "complaint", case_id, con, f["sha256"])
            c = parse_complaint_md(p)
            c["file"] = f.get("name") or c["file"]          # victim id comes from the NCRP-style name (…_V1.md)
            comps.append(c)
        elif f["kind"] == "ncrp_workbook":
            register(p, "ncrp_export", case_id, con, f["sha256"])
            ncrp.append(read_ncrp_workbook(p))
    con.close()
    return _bundle(case_id, comps, ncrp, statements)


def files_replies(files: list[dict]) -> dict[str, list[Path]]:
    from .runctx import REPLY_KINDS

    return {k: [Path(f["path"]) for f in files if f["kind"] == k] for k in REPLY_KINDS}


def dump_json(obj, path: Path) -> None:
    path.write_text(json.dumps(obj, indent=1, default=str), encoding="utf-8")


def records(df: pd.DataFrame) -> list[dict]:
    """DataFrame rows as dicts with NaN → None (pandas turns missing strings into float NaN)."""
    import math

    return [{k: (None if isinstance(v, float) and math.isnan(v) else v) for k, v in r.items()}
            for r in df.to_dict("records")]
