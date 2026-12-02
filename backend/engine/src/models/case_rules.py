"""Run feature extraction + M5 for every account of a case (two passes for shared flagged counterparties)."""
from __future__ import annotations

from ..case import records
from ..features.account import compute
from ..features.context import account_context, neighbours
from .rules import indicators, rule_score


def score_case_rules(bundle: dict, link: dict, trails: dict, kyc: dict, lawful_facts: set | None = None,
                     params: dict | None = None) -> dict[str, dict]:
    ctx = account_context(bundle, trails, kyc, lawful_facts)
    nb = neighbours(link["edges"])
    rows_by = {}
    for r in records(bundle["txns"].sort_values(["account_id", "posting_order"])):
        rows_by.setdefault(r["account_id"], []).append(r)
    out = {}
    flagged: set = set()
    for pass_no in (1, 2):
        for aid, rows in rows_by.items():
            c = dict(ctx[aid])
            c["shared_flagged"] = len([n for n in nb.get(aid, ()) if n in flagged]) if pass_no == 2 else 0
            f, ev = compute(rows, c)
            ind = indicators(f, params)
            for i in ind:
                i["evidence_txn_ids"] = ev.get(i["id"], [])[:50]
            rs = rule_score(f, ind, lawful_fact=c["lawful_fact"])
            out[aid] = {"account_id": aid, "features": f, "indicators": ind, "rules": rs, "context": c}
        flagged = {a for a, v in out.items() if v["rules"]["R_prime"] >= 0.5 and not v["context"]["is_victim"]}
    return out
