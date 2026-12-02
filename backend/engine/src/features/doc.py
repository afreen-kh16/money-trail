"""features.md: formula, window and expected direction for each feature (blueprint Phase 6)."""
from __future__ import annotations

from ..config import OUTPUTS

DOC = [
    ("n_cr, n_dr", "count of credits / debits", "full", "↑ weakly"),
    ("log_sum_cr, log_sum_dr", "log1p of total credited / debited value", "full", "↑ weakly"),
    ("max_cr_1h / 24h / 7d, max_dr_24h", "largest number of credits (debits) in any rolling window", "1 h, 24 h, 7 d", "↑"),
    ("max_sum_cr_24h_log, max_sum_dr_7d_log", "log1p of the largest value moved in a rolling window", "24 h, 7 d", "↑"),
    ("uniq_in, uniq_out", "distinct counterparties (VPA, masked account, name prefix, ATM)", "full", "↑ in, ↓/↑ out"),
    ("entropy_in", "normalised Shannon entropy of senders", "full", "↑"),
    ("hhi_out", "Σ s_j² over outgoing value shares (repeated counterparties)", "full", "↑"),
    ("rio", "Σ credits whose dwell ≤ 24 h ÷ Σ credits; dwell = time until later debits reach 80% of the credit", "24 h", "↑ (monotone)"),
    ("ptr, ptr_score", "debits ÷ credits; 1 − clip(|1 − PTR| / 0.15)", "full", "ptr_score ↑"),
    ("dwell_p50_h, dwell_p90_h", "quantiles of dwell in hours", "full", "↓"),
    ("round_share", "share of debits that are multiples of Rs 1,000", "full", "↑"),
    ("near_threshold_share", "share of debits within 2% below Rs 10k, 50k, 2 lakh, 10 lakh", "full", "↑ (monotone)"),
    ("night_share", "share of value moved 22:00–06:00 IST (timed rows only)", "full", "↑"),
    ("max_atm_24h", "most distinct ATM ids within 24 h", "24 h", "↑"),
    ("exit_share, cash_share, crypto_share", "share of debit value to ATM / self-cheque / AEPS / crypto P2P / jeweller", "full", "↑"),
    ("wake_gap_days", "longest silence before activity (period start, gaps, KYC dormant-since, re-activation row)", "full", "↑"),
    ("burst_ratio_log", "log10(1 + 14-day credits after waking ÷ prior monthly average, floor Rs 100)", "14 d", "↑ (monotone)"),
    ("out_of_pattern_share", "value of credits with robust z > 4 that left within 24 h ÷ inflow", "24 h", "↑ (monotone)"),
    ("victim_proximity", "hop from a complaint UTR on the M4 trail: 1 → 1.0, 2 → 0.7, 3 → 0.5", "case", "↑ (monotone)"),
    ("taint_share", "traced victim money credited ÷ total credits (M4)", "case", "↑"),
    ("account_age_days", "days from KYC opening to the first credit ≥ Rs 10,000 (−1 if no KYC reply)", "full", "↓"),
    ("small_credit_share, median_cr_log", "share of credits ≤ Rs 2,000; log1p median credit", "full", "context"),
    ("new_senders_7d", "most first-time senders in any 7-day window", "7 d", "↑"),
    ("coverage, business_hours_share, retention, cp_tenure", "legitimacy components (days active ÷ period; 09–19 IST share; "
     "1 − PTR; counterparties seen in ≥ 2 weeks)", "full", "↓ (legitimacy)"),
    ("shared_flagged", "counterparties that are themselves flagged in the first M5 pass", "case", "↑"),
]
ENCODING = ("Encoding for the learned models: amounts as log1p (robust scaling inside M7 and the GNN); hour enters as the IST "
            "night/business-hour shares (sine/cosine of hour is used for row-level models and is not needed at account level); "
            "channel shares are one-hot means; bank/IFSC prefix are not model inputs (the simulator has no bank layout, so nothing "
            "can key on format); identifiers are HMAC-hashed and never model inputs.")


def write_features_md() -> None:
    L = ["# Features (Phase 6)", "", "| Feature | Formula | Window | Expected direction for mule risk |", "|---|---|---|---|"]
    L += [f"| {a} | {b} | {c} | {d} |" for a, b, c, d in DOC]
    L += ["", ENCODING]
    (OUTPUTS / "features.md").write_text("\n".join(L), encoding="utf-8")
