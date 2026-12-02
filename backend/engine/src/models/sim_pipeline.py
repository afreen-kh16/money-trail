"""Run the simulator worlds through the same M3 → M4 → features → M5 path as a real case."""
from __future__ import annotations

import time

import pandas as pd

from ..config import WORK
from ..link.linker import link_case
from ..models.case_rules import score_case_rules
from ..trail.attribution import build_trails, roots_from_case
from .simulator import simulate

OUT = WORK / "sim_accounts.parquet"


def world_bundle(txns: pd.DataFrame, meta: pd.DataFrame, complaints: list[dict]) -> tuple[dict, dict]:
    acc = meta.copy()
    acc["number"] = acc["account_id"].str.replace(r"\D", "", regex=True)
    acc["ifsc"] = None
    acc["bank"] = "SIM"
    acc["period_from"], acc["period_to"] = "01-09-2026", "14-11-2026"
    comps = []
    for c in complaints:
        comps.append({**c, "victim_account": c["victim_account"].replace(":", "").replace("W", "")})
    t = txns.copy()
    t["ts"] = pd.to_datetime(t["ts_utc"])
    kyc = {}
    for m in meta.itertuples():
        digits = m.account_id.replace("W", "").replace(":", "").lstrip("0")
        if m.kyc_known or m.dormant_since is not None:
            kyc[digits] = {"kyc_open": m.kyc_open if m.kyc_known else None, "dormant_since": m.dormant_since}
    return {"txns": t, "accounts": acc, "complaints": comps, "ncrp": []}, kyc


def _world_rows(wid: str, mw: pd.DataFrame, tw: pd.DataFrame, cw: list[dict]) -> list[dict]:
    """One simulated world through M3 → M4 → features → M5 (runs in a worker process)."""
    bundle, kyc = world_bundle(tw, mw, cw)
    link = link_case(bundle["txns"], bundle["accounts"], exact_only=True)
    trails = build_trails(wid, bundle["txns"], bundle["accounts"], link["edges"],
                          roots_from_case(bundle["complaints"], [], bundle["txns"]), bundle["complaints"])
    sc = score_case_rules(bundle, link, trails, kyc)
    meta = mw.set_index("account_id")
    rows = []
    for aid, v in sc.items():
        rows.append({"account_id": aid, "world": wid, **{f"f_{k}": x for k, x in v["features"].items()},
                     **{f"s_{i['id']}": i["score"] for i in v["indicators"]},
                     "R_prime": v["rules"]["R_prime"], "R_beh": v["rules"]["R_beh"], "R_evid": v["rules"]["R_evid"],
                     "is_victim": v["context"]["is_victim"], "hop": v["context"]["hop"],
                     "label": int(meta.loc[aid, "label"]), "kind": meta.loc[aid, "kind"], "role": meta.loc[aid, "role"]})
    return rows


def run(n_worlds: int | None = None, n_accounts: int | None = None, verbose: bool = True) -> pd.DataFrame:
    t0 = time.time()
    sim = simulate(n_worlds, n_accounts)
    T, M, C = sim["txns"], sim["accounts"], sim["complaints"]
    from joblib import Parallel, delayed

    wids = sorted(M["account_id"].str[:3].unique())
    jobs = [(wid, M[M["account_id"].str.startswith(wid)], T[T["account_id"].str.startswith(wid)],
             [c for c in C if c["victim_account"].startswith(wid)]) for wid in wids]
    # worlds are independent and each is deterministic, so running them in parallel gives the same rows
    parts = Parallel(n_jobs=-1, verbose=0)(delayed(_world_rows)(*j) for j in jobs)
    rows = [r for part in parts for r in part]
    if verbose:
        print(f"{len(wids)} worlds scored, {time.time() - t0:.0f}s", flush=True)
    df = pd.DataFrame(rows)
    df.to_parquet(OUT, index=False)
    # keep the simulated transactions and complaints for M7/M8/M10 and case memory
    T.to_parquet(WORK / "sim_txns.parquet", index=False)
    M.assign(kyc_open=M["kyc_open"].astype(str), dormant_since=M["dormant_since"].astype(str)).to_parquet(
        WORK / "sim_meta.parquet", index=False)
    pd.DataFrame([{**c, "victim_txns": None, "n_pays": len(c["victim_txns"])} for c in C]).to_parquet(
        WORK / "sim_complaints.parquet", index=False)
    import json
    (WORK / "sim_complaints.json").write_text(json.dumps(C, default=str))
    return df
