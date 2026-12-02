"""M7 anomaly and sleeper detector (blueprint §3–4, Phase 7).

Isolation Forest on robust-scaled features: s(x) = 2^(−E[h(x)]/c(n)) → anomaly z against the training mass.
Sleepers: W_a = set of 6-hour bins in which account a moves money during the 14 days after it wakes;
HDBSCAN on distance 1 − J(a, b) (min cluster size 2). A cluster is flagged when its accounts wake within
7 days of each other and share a counterparty. Clusters are for officer review only, never auto-flagged.
"""
from __future__ import annotations

import joblib
import numpy as np
import pandas as pd

from ..config import CFG, MODELS, SEED
from .mule import FEATS, X_of

A = CFG["anomaly"]
MODEL_PATH = MODELS / "m7_isoforest.joblib"


def train() -> dict:
    from sklearn.ensemble import IsolationForest
    from sklearn.metrics import average_precision_score
    from sklearn.preprocessing import RobustScaler

    from .mule import load_sim

    df = load_sim()
    held = sorted(df["world"].unique())[-int(CFG["eval"]["heldout_worlds"]):]
    tr, te = df[~df["world"].isin(held)], df[df["world"].isin(held)]
    sc = RobustScaler().fit(X_of(tr))
    iso = IsolationForest(n_estimators=300, max_samples=512, contamination="auto", random_state=SEED).fit(sc.transform(X_of(tr)))
    s_tr = -iso.score_samples(sc.transform(X_of(tr)))
    mu, sd = float(np.mean(s_tr)), float(np.std(s_tr) or 1.0)
    s_te = -iso.score_samples(sc.transform(X_of(te)))
    res = {"heldout_pr_auc": float(average_precision_score(te["label"], s_te)), "n_train": int(len(tr))}
    # challenger: Local Outlier Factor (novelty mode) on the same scaled features
    from sklearn.neighbors import LocalOutlierFactor

    lof = LocalOutlierFactor(n_neighbors=35, novelty=True).fit(sc.transform(X_of(tr))[:6000])
    res["lof_heldout_pr_auc"] = float(average_precision_score(te["label"], -lof.score_samples(sc.transform(X_of(te)))))
    joblib.dump({"scaler": sc, "iso": iso, "mu": mu, "sd": sd, "feats": FEATS}, MODEL_PATH)
    return res


_M = None


def score(features: dict) -> dict | None:
    global _M
    if _M is None:
        _M = joblib.load(MODEL_PATH) if MODEL_PATH.exists() else None
    if _M is None:
        return None
    x = np.array([[float(features.get(f, 0.0)) for f in _M["feats"]]])
    s = float(-_M["iso"].score_samples(_M["scaler"].transform(x))[0])
    return {"score": round(2 ** (-1) if s is None else s, 4), "z": round((s - _M["mu"]) / _M["sd"], 3)}


# ------------------------------------------------------------------ sleeper clusters
def wake_signature(rows: list[dict], period_from) -> tuple[pd.Timestamp | None, set]:
    """Wake = first movement after the longest silence (or the first movement in the period, or a bank
    re-activation row). W_a = 6-hour bins with movement in the 14 days after waking."""
    naive = lambda x: pd.Timestamp(x).tz_localize(None) if pd.Timestamp(x).tzinfo else pd.Timestamp(x)  # noqa: E731
    t = sorted(naive(r["ts_utc"]) for r in rows if r.get("ts_utc") and float(r.get("amount") or 0) >= 1)
    if not t:
        return None, set()
    react = [naive(r["ts_utc"]) for r in rows if "REACTIVAT" in str(r.get("narration_raw", "")).upper()]
    gaps = [(t[0] - pd.Timestamp(period_from), t[0])] if period_from is not None else []
    gaps += [(b - a, b) for a, b in zip(t, t[1:])]
    g, wake = max(gaps, key=lambda x: x[0]) if gaps else (pd.Timedelta(0), t[0])
    if react:
        wake = react[0]
    if g < pd.Timedelta(days=7) and not react:
        return None, set()                       # never slept
    end = wake + pd.Timedelta(days=int(A["wake_days"]))
    h = int(A["wake_bins_hours"])
    bins = {int((x - wake).total_seconds() // (h * 3600)) for x in t if wake <= x <= end}
    return wake, bins


def sleeper_clusters(rows_by_account: dict[str, list[dict]], period_from, counterparties: dict[str, set],
                     exclude: set | None = None) -> list[dict]:
    from sklearn.cluster import HDBSCAN

    sig = {}
    for a, rows in rows_by_account.items():
        if exclude and a in exclude:
            continue
        w, b = wake_signature(rows, period_from)
        if w is not None and b:
            sig[a] = (w, b)
    ids = sorted(sig)
    if len(ids) < 2:
        return []
    # Jaccard over absolute 6-hour bins (relative bins would make every burst look alike)
    hb = int(A["wake_bins_hours"])
    absb = {a: {int((sig[a][0] - pd.Timestamp("2026-01-01")).total_seconds() // (hb * 3600)) + b for b in sig[a][1]} for a in ids}
    D = np.ones((len(ids), len(ids)))
    for i, a in enumerate(ids):
        for j, b in enumerate(ids):
            inter = len(absb[a] & absb[b])
            uni = len(absb[a] | absb[b])
            D[i, j] = 0.0 if i == j else 1 - (inter / uni if uni else 0.0)
    # min_samples=1: with ~10 accounts per case the default (= min_cluster_size) calls every point noise
    lab = HDBSCAN(min_cluster_size=int(A["min_cluster_size"]), min_samples=1, metric="precomputed",
                  allow_single_cluster=True).fit_predict(D)   # a case may hold just one waking group
    out = []
    for c in sorted(set(lab) - {-1}):
        mem = [ids[i] for i in range(len(ids)) if lab[i] == c]
        wakes = [sig[a][0] for a in mem]
        spread = (max(wakes) - min(wakes)).days
        shared = set.intersection(*[counterparties.get(a, set()) | {a} for a in mem]) if mem else set()
        share_cp = any(len((counterparties.get(a, set()) | {a}) & (counterparties.get(b, set()) | {b})) > 0
                       for i, a in enumerate(mem) for b in mem[i + 1:])
        flagged = spread <= int(A["wake_together_days"]) and share_cp
        sims = [1 - D[ids.index(a), ids.index(b)] for i, a in enumerate(mem) for b in mem[i + 1:]]
        out.append({"cluster_id": f"sleep_{c}", "account_ids": mem,
                    "wake_windows": [{"from_utc": w.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                      "to_utc": (w + pd.Timedelta(days=14)).strftime("%Y-%m-%dT%H:%M:%SZ")} for w in wakes],
                    "wake_spread_days": spread, "shared_counterparties": sorted(shared)[:10],
                    "shared_features": ["woke within %d days" % spread, "overlapping 6-hour activity bins",
                                        "share a counterparty" if share_cp else "no shared counterparty"],
                    "mean_jaccard": round(float(np.mean(sims)) if sims else 0.0, 3),
                    "confidence": round(float(np.mean(sims)) if sims else 0.0, 3), "flagged_for_review": flagged})
    return out
