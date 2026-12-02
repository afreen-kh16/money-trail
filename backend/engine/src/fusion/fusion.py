"""M10 fusion (blueprint §4, Phase 10).

logit P = β0 + β1 logit R′ + β2 logit p_GBM + β3 z_anom + β4 z_PPR + β5 taint share + β6 log(1 + Rec)
β is fit on out-of-fold scores from simulator worlds, then calibrated with isotonic regression on held-out
worlds. Bands: High ≥ 0.80, Medium 0.50–0.80, Watch 0.25–0.50, Low below. If any model is missing its term
is dropped and the band falls back to R′ (rules only). Complainant accounts are tagged Victim and kept out.
Challengers: LightGBM meta-learner; Platt scaling instead of isotonic.
"""
from __future__ import annotations

import json
import math
from collections import defaultdict

import joblib
import numpy as np
import pandas as pd

from ..config import CFG, MODELS, SEED, WORK
from ..models.rules import band_of

TERMS = ["logit_R", "logit_p_gbm", "z_anom", "z_ppr", "taint_share", "log1p_rec"]
MODEL_PATH = MODELS / "m10_fusion.joblib"


def _logit(p: float) -> float:
    p = min(max(float(p), 1e-4), 1 - 1e-4)
    return math.log(p / (1 - p))


def term_vector(R: float, p_gbm: float | None, z_anom: float | None, ppr_share: float | None, taint: float,
                rec: float, ppr_stats: tuple[float, float]) -> list[float] | None:
    if p_gbm is None or z_anom is None or ppr_share is None:
        return None
    mu, sd = ppr_stats
    return [_logit(R), _logit(p_gbm), float(z_anom), (float(ppr_share) - mu) / sd, float(taint), math.log1p(float(rec))]


# ------------------------------------------------------------------ simulator context pass
def _ctx_rows(wid: str, mw: pd.DataFrame, tw: pd.DataFrame, cw: list[dict]) -> list[dict]:
    """One world's PPR share and recurrence (runs in a worker process)."""
    from ..fusion.case_memory import rec_value
    from ..graph.graph import case_ppr
    from ..link.linker import link_case
    from ..models.sim_pipeline import world_bundle
    from ..trail.attribution import build_trails, roots_from_case

    rows = []
    b, _ = world_bundle(tw, mw, cw)
    link = link_case(b["txns"], b["accounts"], exact_only=True)
    tr = build_trails(wid, b["txns"], b["accounts"], link["edges"], roots_from_case(b["complaints"], [], b["txns"]), b["complaints"])
    # case participation and PPR per case (seeded by that case's victims, normalised by the case maximum),
    # exactly as a real case is scored; an account in several cases keeps its highest share
    case_of_victim = {c["file"].split("_")[-1].replace(".md", ""): c["case"] for c in b["complaints"]}
    pr = defaultdict(float)
    for case in sorted(set(case_of_victim.values())):
        ct = {"trails": [t for t in tr["trails"] if case_of_victim.get(t["victim_id"]) == case]}
        for a, v in case_ppr(link["edges"], ct, b["txns"]).items():
            pr[a] = max(pr[a], v)
    part = defaultdict(dict)
    for t in tr["trails"]:
        case = case_of_victim.get(t["victim_id"])
        for e in t["edges"]:
            a = e["to"].get("account_id")
            if a:
                part[a][case] = min(part[a].get(case, 99), e["hop_level"])
    fan = b["txns"][b["txns"]["direction"] == "DR"].groupby("account_id")["cp_name"].nunique().to_dict()
    rw = CFG["fusion"]["role_weights"]
    for a in mw["account_id"]:
        cases = part.get(a, {})
        rws = [(c, rw["l1_beneficiary"] if h == 1 else (rw["l2"] if h == 2 else rw["l3"]), fan.get(a, 0))
               for c, h in cases.items() if h <= 3]
        rows.append({"account_id": a, "ppr_share": pr.get(a, 0.0), "rec": rec_value(rws), "n_cases": len(rws)})
    return rows


def sim_context() -> pd.DataFrame:
    """Per simulated account: PPR share of victim flow (M8) and within-world recurrence across cases (M10)."""
    out_p = WORK / "sim_context.parquet"
    if out_p.exists():
        return pd.read_parquet(out_p)
    T = pd.read_parquet(WORK / "sim_txns.parquet")
    M = pd.read_parquet(WORK / "sim_meta.parquet")
    M["kyc_open"] = pd.to_datetime(M["kyc_open"], errors="coerce").dt.date
    M["dormant_since"] = pd.to_datetime(M["dormant_since"], errors="coerce").dt.date
    M["dormant_since"] = M["dormant_since"].where(M["dormant_since"].notna(), None)
    C = json.loads((WORK / "sim_complaints.json").read_text())
    from joblib import Parallel, delayed

    jobs = [(wid, M[M["account_id"].str.startswith(wid)], T[T["account_id"].str.startswith(wid)],
             [c for c in C if c["victim_account"].startswith(wid)]) for wid in sorted(M["account_id"].str[:3].unique())]
    rows = [r for part in Parallel(n_jobs=-1)(delayed(_ctx_rows)(*j) for j in jobs) for r in part]
    df = pd.DataFrame(rows)
    df.to_parquet(out_p, index=False)
    return df


def train() -> dict:
    import lightgbm as lgb
    from sklearn.isotonic import IsotonicRegression
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import average_precision_score, brier_score_loss
    from sklearn.model_selection import GroupKFold

    from ..models.anomaly import MODEL_PATH as M7
    from ..models.mule import MODEL_PATH as M6, X_of, load_sim, make

    df = load_sim().merge(sim_context(), on="account_id", how="left")
    m6 = joblib.load(M6)
    m7 = joblib.load(M7)
    worlds = sorted(df["world"].unique())
    held = worlds[-int(CFG["eval"]["heldout_worlds"]):]
    cal_w, test_w = held[: len(held) // 2], held[len(held) // 2:]
    tr = df[~df["world"].isin(held)].reset_index(drop=True)
    # out-of-fold p_GBM for training worlds (same winning learner and params as M6)
    oof = np.zeros(len(tr))
    for a, b in GroupKFold(n_splits=5).split(tr, tr["label"], tr["world"]):
        m = make(m6["kind"], m6["params"], m6["pos_w"]).fit(X_of(tr.iloc[a]), tr["label"].values[a])
        oof[b] = m.predict_proba(X_of(tr.iloc[b]))[:, 1]
    df["p_gbm"] = m6["model"].predict_proba(X_of(df))[:, 1]
    df.loc[~df["world"].isin(held), "p_gbm"] = oof
    s = -m7["iso"].score_samples(m7["scaler"].transform(X_of(df)))
    df["z_anom"] = (s - m7["mu"]) / m7["sd"]
    ppr_stats = (float(tr["ppr_share"].mean()) if "ppr_share" in tr else 0.0,
                 float(df.loc[~df["world"].isin(held), "ppr_share"].std() or 1.0))
    tr_mean = float(df.loc[~df["world"].isin(held), "ppr_share"].mean())
    ppr_stats = (tr_mean, ppr_stats[1])
    df["taint"] = df["f_taint_share"]
    X = np.array([term_vector(r.R_prime, r.p_gbm, r.z_anom, r.ppr_share, r.taint, r.rec, ppr_stats) for r in df.itertuples()])
    y = df["label"].values
    itr, ical, ite = (~df["world"].isin(held)).values, df["world"].isin(cal_w).values, df["world"].isin(test_w).values
    lr = LogisticRegression(C=1.0, max_iter=5000).fit(X[itr], y[itr])
    iso = IsotonicRegression(out_of_bounds="clip").fit(lr.predict_proba(X[ical])[:, 1], y[ical])
    platt = LogisticRegression().fit(lr.decision_function(X[ical]).reshape(-1, 1), y[ical])
    meta = lgb.LGBMClassifier(n_estimators=200, num_leaves=8, random_state=SEED, verbose=-1).fit(X[itr], y[itr])
    iso_meta = IsotonicRegression(out_of_bounds="clip").fit(meta.predict_proba(X[ical])[:, 1], y[ical])
    P = {"stack_lr_isotonic": iso.predict(lr.predict_proba(X[ite])[:, 1]),
         "stack_lr_platt": platt.predict_proba(lr.decision_function(X[ite]).reshape(-1, 1))[:, 1],
         "lightgbm_meta_isotonic": iso_meta.predict(meta.predict_proba(X[ite])[:, 1])}
    # rules-only fallback calibration
    iso_R = IsotonicRegression(out_of_bounds="clip").fit(df.loc[ical, "R_prime"], y[ical])
    P["rules_only_R_prime"] = df.loc[ite, "R_prime"].values
    res = {"train_accounts": int(itr.sum()), "calibration_accounts": int(ical.sum()), "test_accounts": int(ite.sum()),
           "coefficients": dict(zip(TERMS, [round(float(c), 3) for c in lr.coef_[0]])), "intercept": round(float(lr.intercept_[0]), 3),
           "ppr_stats": ppr_stats, "models": {}}
    yt = y[ite]
    for k, p in P.items():
        hi = p >= CFG["fusion"]["bands"]["high"]
        res["models"][k] = {"pr_auc": round(float(average_precision_score(yt, p)), 4), "brier": round(float(brier_score_loss(yt, p)), 4),
                            "high_precision": round(float(yt[hi].mean()) if hi.any() else 0.0, 4),
                            "high_recall": round(float(hi[yt == 1].mean()), 4)}
    res["winner"] = max(("stack_lr_isotonic", "stack_lr_platt", "lightgbm_meta_isotonic"),
                        key=lambda k: (res["models"][k]["pr_auc"] - res["models"][k]["brier"]))
    joblib.dump({"lr": lr, "iso": iso, "platt": platt, "meta": meta, "iso_meta": iso_meta, "iso_R": iso_R,
                 "ppr_stats": ppr_stats, "winner": res["winner"], "coef": res["coefficients"]}, MODEL_PATH)
    (MODELS / "m10_report.json").write_text(json.dumps(res, indent=1))
    return res


_M = None


def fuse(R: float, p_gbm: float | None, z_anom: float | None, ppr_share: float | None, taint: float, rec: float,
         is_victim: bool = False) -> dict:
    global _M
    if _M is None:
        _M = joblib.load(MODEL_PATH) if MODEL_PATH.exists() else None
    if is_victim:
        return {"p": None, "final_band": None, "band_source": "victim", "terms": {}}
    x = None if _M is None else term_vector(R, p_gbm, z_anom, ppr_share, taint, rec, tuple(_M["ppr_stats"]))
    if x is None:
        return {"p": round(R, 4), "final_band": band_of(R), "band_source": "rules_only", "terms": {"logit_R": round(_logit(R), 3)}}
    X = np.array([x])
    w = _M["winner"]
    if w == "stack_lr_platt":
        p = float(_M["platt"].predict_proba(_M["lr"].decision_function(X).reshape(-1, 1))[0, 1])
    elif w == "lightgbm_meta_isotonic":
        p = float(_M["iso_meta"].predict(_M["meta"].predict_proba(X)[:, 1])[0])
    else:
        p = float(_M["iso"].predict(_M["lr"].predict_proba(X)[:, 1])[0])
    contrib = {t: round(float(c) * float(v), 3) for t, c, v in zip(TERMS, _M["lr"].coef_[0], x)}
    return {"p": round(p, 4), "final_band": band_of(p), "band_source": "fusion", "terms": contrib}
