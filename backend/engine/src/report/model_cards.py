"""A model card for each of M1–M10: purpose, data, metrics, limits, failure modes (blueprint Phase 12)."""
from __future__ import annotations

import json
from datetime import date

from ..config import MODELS

CARDS = {
    "M1": ("Layout and column mapper", "Read any statement (Excel, CSV, text PDF, scan) into the common schema.",
           "PaddleOCR PP-OCRv5 (runner-up Tesseract 5) for scans; LightGBM column classifier (runner-up logistic regression) on "
           "header char 2–4-gram TF-IDF + value statistics; Hungarian assignment; mapping chosen by Σ log p + 5·Q(balance chain).",
           "Synthetic statements from 32 layout families (7 bank-like + 25 generic), never the 13 sample statements.", "m1_report.json",
           ["Gutter-based PDF columns assume a ruled/aligned table; free-form PDFs need the mapping screen.",
            "OCR at 300 dpi; PaddleOCR on CPU is slow (~75 s/page); results cached by file hash."],
           ["A statement whose balance column is missing cannot be proven by the chain → mapping-review record.",
            "Two rows that close the chain from the same balance are resolved by a 40-step lookahead; deeper ties fall back to date order."]),
    "M2": ("Narration extractor", "Pull channel, UTR, counterparty name, VPA, IFSC, masked account, bank and purpose from narrations.",
           "Bank-specific regex grammar first; linear-chain CRF (sklearn-crfsuite) for the rest.",
           "6,000 template narrations with augmentation (names truncated, case and separator changes); evaluated on 300 hand-reviewed sample rows.",
           "m2_report.json", ["Grammars cover the 7 sample bank families; other banks fall to the CRF."],
           ["Purpose words such as 'P2P' are read as crypto-exit hints; an ordinary ICICI P2P transfer on a trail could be over-typed."]),
    "M3": ("Transaction and entity linker", "Match a debit in one statement to its credit in another; merge aliases of an account.",
           "Exact canonical UTR = fact; otherwise blocking on equal amount within 72 h, calibrated pair scorer (LightGBM vs "
           "Fellegi–Sunter, winner kept), τ for precision 0.99, max-weight one-to-one matching on log-odds.",
           "Simulated transfer pairs with hard negatives (same amount minutes apart).", "m3_report.json",
           ["Non-UTR links are candidates until an officer confirms them; taint never crosses a candidate edge."],
           ["Identical same-day transfers between the same two accounts are indistinguishable without a UTR."]),
    "M4": ("Trail attribution engine", "Follow each victim's rupees hop by hop to the exits.",
           "FIFO lots with per-source taint vectors, opening balance as a clean lot, lowest-intermediate-balance cap, pro-rata band.",
           "No training (arithmetic).", None, ["Other victims of the same accounts are taken from NCRP layer-1 rows; unknown victims are treated as clean money."],
           ["Missing statements stop the trail at an 'external — needs bank request' exit."]),
    "M5": ("Rule indicator engine", "Score the 11 blueprint indicators, each with its transactions.",
           "Ramp scores, weighted noisy-OR in behavioural and evidence groups, legitimacy dampener γ = 0.5.", "No training (blueprint defaults).",
           None, ["Thresholds are blueprint defaults; tuning happens only on simulator worlds."],
           ["Victim proximity (w 0.9) can lift an innocent shop that sold goods to a mule; fusion and the officer must weigh it."]),
    "M6": ("Supervised mule classifier", "Probability that an account is a mule, with the top three SHAP reasons.",
           "LightGBM / XGBoost (CatBoost challenger dropped) with monotone constraints and class weights, Optuna on world-grouped folds; winner by "
           "leave-one-typology-out PR-AUC.", "Agent-based simulator: 40 worlds × 500 accounts, ~8% mules, 7 typologies, 8 look-alikes.",
           "m6_report.json", ["Trained only on simulated behaviour; real typologies not in the simulator may be missed.", "Uses own-behaviour features only: victim proximity, taint share and shared-flagged counterparties vary with which victims a case holds, so they enter through M5 and the fusion taint term."],
           ["Distribution shift between simulator and a real bank's customer base."]),
    "M7": ("Anomaly and sleeper detector", "Catch behaviour no rule describes; group accounts that wake together.",
           "Isolation Forest (challenger LOF); HDBSCAN on Jaccard distance of 6-hour activity bins in the 14 days after waking.",
           "Simulator accounts (unsupervised).", "m7_report.json", ["Clusters are for officer review only, never auto-flagged."],
           ["Accounts active for the whole period never 'wake' and are not clustered."]),
    "M8": ("Graph risk and role model", "Spread risk from victims; tell layering, cash-out, crypto exit and hub apart.",
           "Amount-weighted Personalized PageRank (α 0.15, hubs absorbing); GraphSAGE vs GAT vs embedding+LightGBM for roles.",
           "Pseudonymised NCRP trails (371,521 transfer rows), split by acknowledgement.", "m8_report.json",
           ["Roles are shown to the officer but do not change the band."],
           ["Crypto-exit has 3 NCRP nodes, so the role model cannot learn it; layer vs frozen is a bank action, weakly visible in structure."]),
    "M9": ("Infrastructure intelligence", "Score domains, pivot to related infrastructure, tie IPs to events across time zones.",
           "Domain-risk logistic regression (challenger LightGBM); specificity-weighted noisy-OR link scorer; CGNAT-aware IP-time matcher.",
           "Offline snapshots and simulated lawful replies; domain-risk labels are synthetic (no public list supplied, no live lookups).",
           "m9_report.json", ["Geolocation, VPN, Tor and hosting attribution are indicative only."],
           ["A CGNAT IP without a port is never linked; a failed login is supporting evidence at most."]),
    "M10": ("Fusion and case memory", "One calibrated risk band per account; silent cross-case alerts.",
            "Stacked logistic regression on out-of-fold scores + isotonic calibration (challengers: LightGBM meta-learner, Platt); "
            "role-weighted recurrence with degree normalised by the NCRP p99 fan-out.", "Simulator out-of-fold scores; calibration on held-out worlds.",
            "m10_report.json", ["Falls back to the rule score R′ if any model is missing."],
            ["Calibration is only as good as the simulator's resemblance to real cases."]),
}


def write_cards() -> list[str]:
    d = MODELS / "cards"
    d.mkdir(parents=True, exist_ok=True)
    out = []
    for k, (name, purpose, algo, data, rep, limits, failures) in CARDS.items():
        metrics = json.loads((MODELS / rep).read_text()) if rep and (MODELS / rep).exists() else None
        card = {"model": k, "name": name, "purpose": purpose, "algorithm": algo, "data": data, "metrics": metrics,
                "limits": limits, "failure_modes": failures, "date": date.today().isoformat(),
                "guardrails": ["facts vs inferences: model outputs are labelled inferences",
                               "never trained on the 13 sample statements", "seeds fixed (config.yaml)"]}
        (d / f"{k}.json").write_text(json.dumps(card, indent=1, default=str))
        out.append(k)
    return out
