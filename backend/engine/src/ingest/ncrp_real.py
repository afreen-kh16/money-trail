"""Privacy step 0 for data/ncrp_real (build prompt hard constraints).

Before any analysis: complainant names, mobiles, emails, officer names and other personal free text are
replaced with HMAC-SHA256 pseudonyms (key from DHANSUTRA_HMAC_KEY). Account numbers, UTRs and
acknowledgement numbers are hashed consistently so joins still work. Only the pseudonymised parquet files
leave this module; raw values are never printed, logged or written anywhere.
"""
from __future__ import annotations

import json
from pathlib import Path

import pandas as pd

from ..config import NCRP_REAL, WORK
from ..privacy import pseudo, scrub_text
from .complaints import explode_records, is_html_masquerade, read_ncrp_workbook

OUT_TRAILS = WORK / "ncrp_trails.parquet"
OUT_RECORDS = WORK / "ncrp_records.parquet"
OUT_LOG = WORK / "ncrp_ingest_log.json"


def _P(value, kind: str):
    if value is None:
        return None
    if kind == "text":
        return pseudo(scrub_text(value), "text")
    return pseudo(value, kind)


def build(root: Path = NCRP_REAL) -> dict:
    xs = sorted(root.glob("*.xlsx"))
    cs = sorted(root.glob("records_*.csv"))
    rows, skipped = [], []
    sheet_counts: dict[str, int] = {}
    for p in xs:
        if is_html_masquerade(p):
            skipped.append({"file_hash": pseudo(p.stem, "ack"), "reason": "html_masquerade"})
            continue
        wb = read_ncrp_workbook(p, pseudo=_P)
        for r in wb["rows"]:
            r["provenance"] = {"file_hash": pseudo(p.stem, "ack"), "sheet": r["provenance"]["sheet"],
                               "line": r["provenance"]["line"]}
            r["atm_place"] = r["atm_place"]  # ATM location is not personal data
            rows.append(r)
        for s, n in wb["sheets"].items():
            sheet_counts[s] = sheet_counts.get(s, 0) + n
    recs, mismatches = [], []
    for p in cs:
        out, log = explode_records(p.read_text(encoding="utf-8-sig", errors="replace"), p.name, pseudo=_P)
        recs += out
        mismatches += log
    df = pd.DataFrame(rows)
    df["provenance"] = df["provenance"].map(json.dumps)
    df.to_parquet(OUT_TRAILS, index=False)
    rd = pd.DataFrame(recs)
    rd["provenance"] = rd["provenance"].map(json.dumps)
    rd.to_parquet(OUT_RECORDS, index=False)
    log = {"workbooks": len(xs), "html_skipped": len(skipped), "skipped": skipped, "trail_rows": len(df),
           "sheet_rows": sheet_counts, "record_files": len(cs), "record_pairs": len(rd),
           "record_count_mismatches": len(mismatches), "mismatch_examples": mismatches[:20]}
    OUT_LOG.write_text(json.dumps(log, indent=1))
    return log


def load_trails() -> pd.DataFrame:
    if not OUT_TRAILS.exists():
        build()
    return pd.read_parquet(OUT_TRAILS)


def load_records() -> pd.DataFrame:
    if not OUT_RECORDS.exists():
        build()
    return pd.read_parquet(OUT_RECORDS)
