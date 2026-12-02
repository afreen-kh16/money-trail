"""Acceptance (build prompt): all must pass before we stop. Reads the evaluation produced by `make eval`."""
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _rep():
    p = ROOT / "outputs/eval_report.json"
    if not p.exists():
        pytest.skip("run `make eval` first")
    return json.loads(p.read_text(encoding="utf-8"))


@pytest.mark.parametrize("check", ["Rows passing the balance chain", "Trail recovery", "Mule banding", "Infrastructure",
                                   "Cross-case", "Privacy (acceptance)"])
def test_acceptance(check):
    row = next(r for r in _rep()["table"] if r["check"] == check)
    assert row["result"] == "PASS", row["measured"]


def test_privacy_pseudonymised_ncrp_has_no_phone_or_email():
    import pandas as pd

    from src.privacy import EMAIL_RE, PHONE_RE

    for f in ("work/ncrp_trails.parquet", "work/ncrp_records.parquet"):
        p = ROOT / f
        if not p.exists():
            pytest.skip("run `make ncrp` first")
        df = pd.read_parquet(p)
        for c in df.columns:
            if df[c].dtype == object:
                s = df[c].dropna().astype(str)
                assert not s.str.contains(PHONE_RE.pattern, regex=True).any(), c
                assert not s.str.contains(EMAIL_RE.pattern, regex=True).any(), c


def test_reason_recheck_has_no_failures():
    assert _rep()["reason_recheck"]["failed"] == 0
