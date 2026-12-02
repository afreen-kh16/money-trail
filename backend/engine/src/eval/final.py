"""outputs/FINAL.md — the final evaluation table, every assumption made, and the five biggest risks if this
went live in a real unit (build prompt, Reporting)."""
from __future__ import annotations

import json

from ..config import OUTPUTS

ASSUMPTIONS = [
    "The validation key is rebuilt from the dataset README story (src/eval/key.py), as the blueprint prescribes.",
    "Case manifests: CASE-A = complaints V1, V2 + the statements on their trail + K1, K2; CASE-B = complaint V3 + the statements "
    "on its trail. CASE-A is uploaded first, CASE-B second (cross-case memory sees them in that order).",
    "PaddleOCR PP-OCRv5 weights were downloaded once at setup; after that the engine runs fully offline.",
    "OCR runs with PaddleOCR's oneDNN disabled (a paddle 3.3 bug on Windows); Tesseract 5 is the logged fallback.",
    "M6 uses class weights (w+ = N−/N+) rather than focal loss — the prompt allows either; class weights keep predict_proba exact "
    "for SHAP and calibration.",
    "Optuna budget is 10 trials per learner, the same for each, within the blueprint's 'up to 100' (cut from 40 at the user's request).",
    "The CatBoost challenger was dropped at the user's request: with monotone constraints it ran over an hour and never beat LightGBM "
    "(an earlier 10-trial run, with trail features, tied at PR-AUC 1.0). M6 benchmarks LightGBM against XGBoost only; "
    "config mule.learners restores it.",
    "The recurrence degree is normalised by the measured NCRP p99 fan-out (12 per account × acknowledgement; the blueprint "
    "quotes 20). With the literal formula two L2 appearances can never reach the 1.0 alert line.",
    "Taint crosses accounts only along fact edges (UTR-exact or officer-confirmed). Credits from victims who did not complain and "
    "are not in the NCRP exports are treated as clean money.",
    "Other victims' money is taken from every NCRP export the unit holds (all cases read all exports): layer-1 incoming UTRs on "
    "the transfer, hold and 'less than 500' sheets, plus deeper-layer incoming UTRs and every row's outgoing UTR. An internal "
    "UTR edge always takes precedence, so NCRP only colours credits the case cannot explain itself.",
    "Attribution is FIFO fraud-funds-first (config trail.attribution): all victim money, "
    "oldest first, leaves before any clean money. Two carve-outs: a complainant's own account holds money returned to it "
    "('returned to victim', never re-spent), and a payee the account was already paying before its first victim-money credit "
    "(a real shop's supplier) is paid from the account's own money first. Exits and transfers to case accounts never get "
    "the carve-out. Pro-rata remains the sensitivity band.",
    "An exit type belongs to the counterparty: a payee typed as a P2P seller or jeweller in one row (VPA or truncation-aware "
    "name, ≥ 8 characters) is the same exit in every row; case accounts are never anchors.",
    "Dormancy: a bank 'ACCOUNT REACTIVATED' row is read as inoperative for at least the indicator's upper bound (365 days); the "
    "KYC reply's 'dormant since' date is used when present.",
    "Victim proximity comes from the M4 trail (hop with taint ≥ max(Rs 100, 1% of loss)), not from raw graph distance.",
    "The domain-risk model is trained on a synthetic labelled set: no public phishing/benign list was supplied and live lookups "
    "are forbidden.",
    "node2vec needs pyg-lib (no Windows build); the challenger uses the spectral factorisation node2vec approximates (NetMF).",
    "M6 and M7 use own-behaviour features only. The blueprint lists victim proximity among M6's monotone features, but taint "
    "share, victim proximity and shared-flagged counterparties depend on which victims a case holds, and the simulator computes "
    "them against every victim in its world. With them, M6 scored the shared mules 0.9999 in CASE-A and 0.01-0.06 in CASE-B. "
    "They still reach the band through M5 (R') and the fusion taint term.",
    "Simulator fix found through the sample (disclosed): K1 scored High because simulated shops had at most 5 distinct "
    "senders (external customers had no VPA and were dropped or collapsed), so M6 read 'many senders' as a mule sign. "
    "External UPI counterparties now carry a VPA, as real UPI narrations do. No threshold or model was fitted to the "
    "sample; the simulator was corrected and everything downstream retrained.",
    "Bank and IFSC-prefix target encoding is not used: the simulator has no bank layouts (deliberately), so a learned bank effect "
    "would be noise; identifiers are HMAC-hashed and never model inputs.",
    "A failed hosting-panel login on the same CGNAT IP:port is 'supporting' at most — a failed login proves no control.",
    "The ISP's stated session window ('08:10–08:30 UTC session') replaces τ = 300 s when present (blueprint: 'or the stated session window').",
    "The 300 narration labels were drafted by the CRF (independent of the grammar) and corrected line by line by hand (41 rows changed).",
    "The NCRP real-data archive was used only after HMAC pseudonymisation; its R4C clearance still needs written confirmation.",
    "An NCRP amount of Rs 100 crore or more is read as an identifier typed into the amount cell and stored as missing (one such "
    "cell had leaked a raw identifier into work/ncrp_trails.parquet before the fix). The privacy grep covers phones, emails and "
    "acknowledgement/UTR/account numbers; complainant names are pseudonymised at ingest but not grep-checked (fuzzy name "
    "matching would flood the check with false hits).",
]

RISKS = [
    ("Simulator-to-reality gap", "M6, M7 and M10 learn from simulated behaviour, and the simulated mules are too easy: M6 reaches PR-AUC 0.999 on unseen typologies and "
     "the unsupervised Isolation Forest 0.67, so these scores say little about real performance. K2 (a legitimate exporter) "
     "sits at P 0.47, just under the Medium line of 0.50. A real unit's customer base, new typologies or "
     "bank-specific products could shift scores; monitor feature PSI monthly (retrain past 0.2) and keep rules (M5) as the floor."),
    ("Over-trust in model bands", "Officers may read High as proof. Every band must stay labelled an inference with its reasons and "
     "transactions; only UTR-confirmed edges and lawful replies are evidence, and reports exclude inferences by default."),
    ("Victim-proximity collateral", "Shops, landlords or merchants who merely received money from a mule get victim proximity (an "
     "evidence term that is never dampened). Freezes or notices based on proximity alone would hurt innocent people."),
    ("OCR and layout drift", "A new bank layout or a poor scan can break the balance chain; the mapping-review gate catches it, but "
     "a busy unit may override reviews. OCR on CPU is slow (~75 s/page) and could back up the queue."),
    ("Privacy of real NCRP data", "The training archive holds real complainants' data. The HMAC key must stay on-premises, models "
     "must never be exported with raw identifiers, and the archive's use needs R4C's written clearance."),
]


def write(rep: dict) -> None:
    L = ["# DhanSutra engine — final evaluation", "", "| Check | Target | Measured | Result |", "|---|---|---|---|"]
    for r in rep["table"]:
        L.append(f"| {r['check']} | {r['target']} | {r['measured']} | **{r['result']}** |")
    L += ["", "## Assumptions", ""] + [f"{i}. {a}" for i, a in enumerate(ASSUMPTIONS, 1)]
    L += ["", "## Five biggest risks if this went live", ""] + [f"{i}. **{t}.** {d}" for i, (t, d) in enumerate(RISKS, 1)]
    (OUTPUTS / "FINAL.md").write_text("\n".join(L), encoding="utf-8")
