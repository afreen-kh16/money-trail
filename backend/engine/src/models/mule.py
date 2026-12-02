"""M6 supervised mule classifier (blueprint §3–4, Phase 7).

LightGBM with class weighting w+ = N−/N+ (the prompt allows focal loss *or* class weights; class weights
keep predict_proba exact for SHAP and calibration), monotone constraints (risk may only rise with RIO,
near-threshold share, burst ratio, out-of-pattern flow and victim proximity), Optuna TPE on group k-fold
(groups = simulator worlds, so no case sits in both train and test). XGBoost (and CatBoost, if listed in config mule.learners) challengers get
the same features, folds and trial budget; the winner is kept by leave-one-typology-out PR-AUC.
SHAP TreeExplainer gives the top three reasons, each linked to the transactions behind it.
"""
from __future__ import annotations

import json
import math

import joblib
import numpy as np
import pandas as pd

from ..config import CFG, MODELS, SEED
from ..features.account import FEATURE_NAMES

M = CFG["mule"]
# trail features depend on which victims a case holds (CASE-B sees a shared mule carry only V3's money), while the
# simulator computes them against every victim in the world: a train/serve skew. They reach the band through R' and
# the fusion taint term instead; M6/M7 score the account's own behaviour, identical in every case.
TRAIL_FEATS = {"victim_proximity", "taint_share", "shared_flagged"}
EXCLUDE = {"legitimacy"} | TRAIL_FEATS   # L is a composite of other features, used by M5 only
FEATS = [f for f in FEATURE_NAMES if f not in EXCLUDE]
MONO_UP = {"rio", "near_threshold_share", "burst_ratio_log", "out_of_pattern_share", "victim_proximity"}
MODEL_PATH = MODELS / "m6_mule.joblib"
FEATURE_TO_INDICATOR = {
    "rio": "rapid_in_out", "ptr": "rapid_in_out", "ptr_score": "rapid_in_out", "dwell_p50_h": "rapid_in_out",
    "dwell_p90_h": "rapid_in_out", "new_senders_7d": "many_small_credits", "entropy_in": "many_small_credits",
    "small_credit_share": "many_small_credits", "uniq_in": "many_small_credits", "round_share": "round_figure_layering",
    "near_threshold_share": "round_figure_layering", "wake_gap_days": "dormant_active", "burst_ratio_log": "dormant_active",
    "hhi_out": "repeated_counterparties", "shared_flagged": "repeated_counterparties",
    "out_of_pattern_share": "out_of_pattern_flow", "victim_proximity": "victim_proximity", "taint_share": "victim_proximity",
    "exit_share": "cash_crypto_exit", "cash_share": "cash_crypto_exit", "crypto_share": "cash_crypto_exit",
    "max_atm_24h": "atm_spread", "night_share": "night_activity", "account_age_days": "new_account",
}
PLAIN = {
    "rio": "{:.0%} of credited money left within 24 h", "ptr": "pass-through ratio {:.2f} (debits / credits)",
    "ptr_score": "pass-through closeness to 1.0: {:.2f}", "night_share": "{:.0%} of value moved 22:00–06:00 IST",
    "near_threshold_share": "{:.0%} of debits sit just under 10k/50k/2L/10L", "round_share": "{:.0%} of debits are round thousands",
    "victim_proximity": "victim proximity score {:.1f} (hops from a complaint UTR)", "taint_share": "{:.0%} of inflow is traced victim money",
    "exit_share": "{:.0%} of debits exit to cash, crypto or a jeweller", "max_atm_24h": "{:.0f} distinct ATMs within 24 h",
    "wake_gap_days": "{:.0f} silent days before activity", "burst_ratio_log": "burst after waking: log10 ratio {:.1f}",
    "hhi_out": "outgoing concentration (HHI) {:.2f}", "account_age_days": "{:.0f} days from opening to first large credit",
    "new_senders_7d": "{:.0f} new senders in 7 days", "coverage": "active on {:.0%} of days", "retention": "keeps {:.0%} of inflow",
    "out_of_pattern_share": "{:.0%} of inflow is unusual large credits that left fast", "dwell_p50_h": "median dwell {:.1f} h",
}


def _mono(feats: list[str]) -> list[int]:
    return [1 if f in MONO_UP else 0 for f in feats]


def make(kind: str, params: dict, pos_w: float, feats: list[str] | None = None):
    feats = feats or FEATS
    if kind == "lightgbm":
        import lightgbm as lgb

        return lgb.LGBMClassifier(random_state=SEED, verbose=-1, scale_pos_weight=pos_w, monotone_constraints=_mono(feats),
                                  monotone_constraints_method="advanced", **params)
    if kind == "xgboost":
        import xgboost as xgb

        return xgb.XGBClassifier(random_state=SEED, scale_pos_weight=pos_w, eval_metric="aucpr", tree_method="hist",
                                 monotone_constraints="(" + ",".join(map(str, _mono(feats))) + ")", **params)
    import catboost as cb

    return cb.CatBoostClassifier(random_seed=SEED, verbose=0, scale_pos_weight=pos_w, allow_writing_files=False,
                                 monotone_constraints=_mono(feats), **params)


def space(kind: str, trial) -> dict:
    if kind == "lightgbm":
        return {"n_estimators": trial.suggest_int("n_estimators", 100, 600), "learning_rate": trial.suggest_float("learning_rate", 0.02, 0.2, log=True),
                "num_leaves": trial.suggest_int("num_leaves", 8, 63), "min_child_samples": trial.suggest_int("min_child_samples", 5, 80),
                "subsample": trial.suggest_float("subsample", 0.6, 1.0), "subsample_freq": 1,
                "colsample_bytree": trial.suggest_float("colsample_bytree", 0.5, 1.0),
                "reg_lambda": trial.suggest_float("reg_lambda", 1e-3, 10, log=True)}
    if kind == "xgboost":
        return {"n_estimators": trial.suggest_int("n_estimators", 100, 600), "learning_rate": trial.suggest_float("learning_rate", 0.02, 0.2, log=True),
                "max_depth": trial.suggest_int("max_depth", 3, 8), "min_child_weight": trial.suggest_float("min_child_weight", 1, 20),
                "subsample": trial.suggest_float("subsample", 0.6, 1.0), "colsample_bytree": trial.suggest_float("colsample_bytree", 0.5, 1.0),
                "reg_lambda": trial.suggest_float("reg_lambda", 1e-3, 10, log=True)}
    return {"iterations": trial.suggest_int("iterations", 150, 600), "learning_rate": trial.suggest_float("learning_rate", 0.02, 0.2, log=True),
            "depth": trial.suggest_int("depth", 3, 8), "l2_leaf_reg": trial.suggest_float("l2_leaf_reg", 1, 20, log=True)}


def load_sim() -> pd.DataFrame:
    from ..config import WORK

    df = pd.read_parquet(WORK / "sim_accounts.parquet")
    return df[~df["is_victim"]].reset_index(drop=True)      # complainants are tagged Victim, never banded


def X_of(df: pd.DataFrame, feats: list[str] | None = None) -> np.ndarray:
    return df[[f"f_{f}" for f in (feats or FEATS)]].values.astype(float)


def train(trials: int | None = None, verbose: bool = True) -> dict:
    import optuna
    from sklearn.metrics import average_precision_score
    from sklearn.model_selection import GroupKFold

    optuna.logging.set_verbosity(optuna.logging.WARNING)
    trials = trials or int(M["optuna_trials"])
    df = load_sim()
    worlds = sorted(df["world"].unique())
    held = worlds[-int(CFG["eval"]["heldout_worlds"]):]
    tr = df[~df["world"].isin(held)].reset_index(drop=True)
    te = df[df["world"].isin(held)].reset_index(drop=True)
    X, y, g = X_of(tr), tr["label"].values, tr["world"].values
    pos_w = float((y == 0).sum() / max(1, (y == 1).sum()))
    gkf = GroupKFold(n_splits=int(M["cv_folds"]))
    report: dict = {"train_accounts": int(len(tr)), "test_accounts": int(len(te)), "heldout_worlds": held,
                    "pos_weight": pos_w, "trials_per_model": trials, "models": {}}
    best_models = {}
    for kind in M["learners"]:
        def objective(trial):
            p = space(kind, trial)
            oof = np.zeros(len(y))
            for a, b in gkf.split(X, y, g):
                m = make(kind, p, pos_w).fit(X[a], y[a])
                oof[b] = m.predict_proba(X[b])[:, 1]
            return average_precision_score(y, oof)

        study = optuna.create_study(direction="maximize", sampler=optuna.samplers.TPESampler(seed=SEED))
        study.optimize(objective, n_trials=trials)
        params = study.best_params
        if kind == "lightgbm":
            params["subsample_freq"] = 1
        m = make(kind, params, pos_w).fit(X, y)
        p_te = m.predict_proba(X_of(te))[:, 1]
        lot = leave_one_typology_out(kind, params, pos_w, tr, te)
        report["models"][kind] = {"cv_pr_auc": float(study.best_value), "heldout_pr_auc": float(average_precision_score(te["label"], p_te)),
                                  **_topk(te, p_te), "lot": lot, "lot_mean_pr_auc": float(np.mean([v["pr_auc"] for v in lot.values()])),
                                  "params": params}
        best_models[kind] = m
        if verbose:
            r = report["models"][kind]
            print(kind, "cv", round(r["cv_pr_auc"], 4), "heldout", round(r["heldout_pr_auc"], 4), "LOT", round(r["lot_mean_pr_auc"], 4), flush=True)
    winner = max(report["models"], key=lambda k: report["models"][k]["lot_mean_pr_auc"])
    report["winner"] = winner
    report["with_trail_features_ablation"] = with_trail_features(winner, report["models"][winner]["params"], pos_w, tr, te)
    joblib.dump({"kind": winner, "model": best_models[winner], "feats": FEATS, "params": report["models"][winner]["params"],
                 "pos_w": pos_w}, MODEL_PATH)
    (MODELS / "m6_report.json").write_text(json.dumps(report, indent=1, default=str))
    return report


def with_trail_features(kind: str, params: dict, pos_w: float, tr: pd.DataFrame, te: pd.DataFrame) -> dict:
    """Same learner and params plus the trail features, to show what they would add on the simulator."""
    feats = FEATS + sorted(TRAIL_FEATS)
    lot = leave_one_typology_out(kind, params, pos_w, tr, te, feats)
    return {"added": sorted(TRAIL_FEATS), "lot": lot, "lot_mean_pr_auc": float(np.mean([v["pr_auc"] for v in lot.values()]))}


def _topk(te: pd.DataFrame, p: np.ndarray) -> dict:
    k = max(1, int(0.10 * len(te)))
    idx = np.argsort(-p)[:k]
    rec = float(te["label"].values[idx].sum() / max(1, te["label"].sum()))
    look = te["kind"].isin(["kirana", "exporter", "landlord", "shop", "small_trader", "gig_worker", "student", "salaried"]).values
    thr = np.sort(p)[-k]
    fpr_look = float(((p >= thr) & look).sum() / max(1, look.sum()))
    return {"recall_top10pct": rec, "lookalike_fpr_top10pct": fpr_look}


def leave_one_typology_out(kind: str, params: dict, pos_w: float, tr: pd.DataFrame, te: pd.DataFrame,
                           feats: list[str] | None = None) -> dict:
    from sklearn.metrics import average_precision_score

    out = {}
    for t in sorted(tr.loc[tr["label"] == 1, "kind"].unique()):
        a = tr[~((tr["label"] == 1) & (tr["kind"] == t))]
        b = te[(te["label"] == 0) | (te["kind"] == t)]
        if b["label"].sum() == 0:
            continue
        m = make(kind, params, pos_w, feats).fit(X_of(a, feats), a["label"].values)
        p = m.predict_proba(X_of(b, feats))[:, 1]
        out[t] = {"pr_auc": float(average_precision_score(b["label"], p)), **_topk(b, p)}
    return out


_M = None


def load():
    global _M
    if _M is None:
        _M = joblib.load(MODEL_PATH) if MODEL_PATH.exists() else None
    return _M


def predict(features: dict, evidence: dict | None = None) -> dict | None:
    """p(mule) and the top three SHAP reasons, each linked to its transactions."""
    m = load()
    if m is None:
        return None
    x = np.array([[float(features.get(f, 0.0)) for f in m["feats"]]])
    p = float(m["model"].predict_proba(x)[0, 1])
    reasons = []
    try:
        import shap

        ex = shap.TreeExplainer(m["model"])
        sv = ex.shap_values(x)
        sv = np.array(sv[1] if isinstance(sv, list) else sv).reshape(-1)
        order = np.argsort(-sv)[:3]
        for i in order:
            f = m["feats"][i]
            if sv[i] <= 0:
                continue
            val = float(x[0, i])
            text = PLAIN.get(f, f.replace("_", " ") + " {:.2f}").format(val)
            ind = FEATURE_TO_INDICATOR.get(f)
            reasons.append({"feature": f, "text": f"{text} ({sv[i]:+.2f})", "shap": round(float(sv[i]), 4), "value": round(val, 4),
                            "evidence_txn_ids": (evidence or {}).get(ind, [])[:20] if ind else []})
    except Exception as e:  # SHAP must never block a score
        reasons.append({"feature": "_shap_error", "text": repr(e)[:120], "shap": 0.0, "value": 0.0, "evidence_txn_ids": []})
    return {"p_mule": round(p, 4), "model": m["kind"], "reasons": reasons}
