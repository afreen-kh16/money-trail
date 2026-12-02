"""Phase 6: account features (1 h, 24 h, 7 d and full windows) and the raw measures behind the 11 M5
indicators. One function serves the sample statements and the simulator, so nothing keys on format.

Input: one account's normalised transactions (common schema) in posting order, plus case context
(victim hop, taint share, KYC opening date, dormant-since date, lawful-reply fact, shared counterparties).
"""
from __future__ import annotations

import math
from collections import Counter, defaultdict
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from ..config import CFG

R = CFG["rules"]
NEAR = [float(x) for x in R["near_threshold_limits"]]
BAND = float(R["near_threshold_band"])
EXIT_TYPES = {"cash_atm", "self_cheque", "aeps", "crypto_p2p", "gold_jeweller", "pos"}
IST = timedelta(minutes=int(CFG["time"]["ist_offset_minutes"]))

FEATURE_NAMES = [
    "n_cr", "n_dr", "log_sum_cr", "log_sum_dr", "max_cr_1h", "max_cr_24h", "max_cr_7d", "max_dr_24h",
    "max_sum_cr_24h_log", "max_sum_dr_7d_log", "uniq_in", "uniq_out", "entropy_in", "hhi_out", "rio", "ptr",
    "ptr_score", "dwell_p50_h", "dwell_p90_h", "round_share", "near_threshold_share", "night_share",
    "max_atm_24h", "exit_share", "cash_share", "crypto_share", "wake_gap_days", "burst_ratio_log",
    "out_of_pattern_share", "victim_proximity", "account_age_days", "small_credit_share", "median_cr_log",
    "new_senders_7d", "coverage", "business_hours_share", "retention", "cp_tenure", "legitimacy",
    "taint_share", "shared_flagged",
]


def _cp_key(t: dict) -> str | None:
    for k in ("cp_vpa", "cp_account_masked"):
        if t.get(k):
            return f"{k}:{str(t[k]).lower()}"
    if t.get("cp_name"):
        return "name:" + str(t["cp_name"])[:8]
    if t.get("atm_id"):
        return "atm:" + t["atm_id"]
    return None


def _ramp(x: float, lo: float, hi: float) -> float:
    if hi == lo:
        return float(x >= hi)
    return float(min(1.0, max(0.0, (x - lo) / (hi - lo))))


def _local(ts) -> datetime | None:
    if ts is None or (isinstance(ts, float) and math.isnan(ts)):
        return None
    return pd.Timestamp(ts).to_pydatetime().replace(tzinfo=None) + IST


def compute(rows: list[dict], ctx: dict) -> tuple[dict, dict]:
    """Returns (features, evidence) where evidence maps indicator id → txn_ids behind its raw measure."""
    rows = [r for r in rows if not r.get("excluded") and r.get("amount") is not None and r.get("direction")]
    f: dict = {k: 0.0 for k in FEATURE_NAMES}
    ev: dict = defaultdict(list)
    if not rows:
        return f, ev
    cr = [r for r in rows if r["direction"] == "CR"]
    dr = [r for r in rows if r["direction"] == "DR"]
    amt = lambda rs: np.array([float(r["amount"]) for r in rs]) if rs else np.zeros(0)  # noqa: E731
    acr, adr = amt(cr), amt(dr)
    sum_cr, sum_dr = float(acr.sum()), float(adr.sum())
    f["n_cr"], f["n_dr"] = len(cr), len(dr)
    f["log_sum_cr"], f["log_sum_dr"] = math.log1p(sum_cr), math.log1p(sum_dr)
    ts = [pd.Timestamp(r["ts_utc"]) if r.get("ts_utc") else None for r in rows]
    t_cr = [pd.Timestamp(r["ts_utc"]) for r in cr if r.get("ts_utc")]
    t_dr = [pd.Timestamp(r["ts_utc"]) for r in dr if r.get("ts_utc")]

    def max_in(times, amounts, hours):
        if not times:
            return 0, 0.0
        s = pd.Series(amounts[: len(times)], index=pd.DatetimeIndex(times)).sort_index()
        c = s.rolling(f"{hours}h").count().max()
        v = s.rolling(f"{hours}h").sum().max()
        return int(c), float(v)

    f["max_cr_1h"] = max_in(t_cr, acr, 1)[0]
    c24, v24 = max_in(t_cr, acr, 24)
    f["max_cr_24h"], f["max_sum_cr_24h_log"] = c24, math.log1p(v24)
    f["max_cr_7d"] = max_in(t_cr, acr, 168)[0]
    f["max_dr_24h"] = max_in(t_dr, adr, 24)[0]
    f["max_sum_dr_7d_log"] = math.log1p(max_in(t_dr, adr, 168)[1])
    # counterparties
    cin = Counter(_cp_key(r) for r in cr if _cp_key(r))
    cout = Counter()
    for r in dr:
        k = _cp_key(r)
        if k:
            cout[k] += float(r["amount"])
    f["uniq_in"], f["uniq_out"] = len(cin), len(cout)
    if cin:
        p = np.array(list(cin.values()), dtype=float)
        p /= p.sum()
        f["entropy_in"] = float(-(p * np.log(p)).sum() / math.log(max(2, len(p))))
    if cout:
        tot = sum(cout.values())
        f["hhi_out"] = float(sum((v / tot) ** 2 for v in cout.values()))
    # dwell and RIO (rapid in-out): time until debits after a credit reach 80% of it
    dwell = []
    rio_num = 0.0
    capture = float(R["dwell_capture"])
    # cumulative debits after each row; the first j with cum[j] − cum[i] ≥ need is found by binary search
    cum = np.cumsum([float(r["amount"]) if r["direction"] == "DR" else 0.0 for r in rows])
    for i, r in enumerate(rows):
        if r["direction"] != "CR":
            continue
        need, t0 = float(r["amount"]) * capture, ts[i]
        j = int(np.searchsorted(cum, cum[i] + need - 1e-9, side="left"))
        dwell_h = None
        if j < len(rows) and ts[j] is not None and t0 is not None:
            dwell_h = max(0.0, (ts[j] - t0).total_seconds() / 3600)
        if dwell_h is not None:
            dwell.append(dwell_h)
            if dwell_h <= float(R["rio_window_hours"]):
                rio_num += float(r["amount"])
                ev["rapid_in_out"].append(r["txn_id"])
    f["rio"] = rio_num / sum_cr if sum_cr else 0.0
    f["ptr"] = sum_dr / sum_cr if sum_cr else 0.0
    f["ptr_score"] = 1 - min(1.0, abs(1 - f["ptr"]) / float(R["ptr_tolerance"]))
    if dwell:
        f["dwell_p50_h"], f["dwell_p90_h"] = float(np.percentile(dwell, 50)), float(np.percentile(dwell, 90))
    else:
        f["dwell_p50_h"] = f["dwell_p90_h"] = 24 * 75.0
    # round-figure layering
    unit = float(R["round_unit"])
    if len(adr):
        rnd = [r for r in dr if float(r["amount"]) >= unit and abs(float(r["amount"]) % unit) < 0.01]
        near = [r for r in dr if any(L * (1 - BAND) <= float(r["amount"]) < L for L in NEAR)]
        f["round_share"] = len(rnd) / len(dr)
        f["near_threshold_share"] = len(near) / len(dr)
        ev["round_figure_layering"] = [r["txn_id"] for r in (near or rnd)][:200]
    # night activity (22:00–06:00 IST) on rows that carry a time
    timed = [(r, _local(r["ts_utc"])) for r in rows if r.get("ts_precision") in ("second", "minute", "decoded_hour")]
    if timed:
        night = [r for r, t in timed if t and (t.hour >= int(R["night_start_hour"]) or t.hour < int(R["night_end_hour"]))]
        tv = sum(float(r["amount"]) for r, _ in timed)
        f["night_share"] = sum(float(r["amount"]) for r in night) / tv if tv else 0.0
        ev["night_activity"] = [r["txn_id"] for r in night][:200]
        bh = [r for r, t in timed if t and 9 <= t.hour < 19]
        f["business_hours_share"] = len(bh) / len(timed)
    else:
        f["business_hours_share"] = 0.5   # unknown: neutral
    # ATM spread: distinct ATM ids within 24 h
    atm = [(pd.Timestamp(r["ts_utc"]), r.get("atm_id")) for r in dr if r.get("exit_type") == "cash_atm" and r.get("atm_id") and r.get("ts_utc")]
    if atm:
        atm.sort()
        best = 0
        for i, (t0, _) in enumerate(atm):
            ids = {a for t, a in atm[i:] if (t - t0) <= pd.Timedelta(hours=24)}
            best = max(best, len(ids))
        f["max_atm_24h"] = best
        ev["atm_spread"] = [r["txn_id"] for r in dr if r.get("exit_type") == "cash_atm"][:200]
    # exits
    if sum_dr:
        ex = [r for r in dr if r.get("exit_type") in EXIT_TYPES - {"pos"}]
        f["exit_share"] = sum(float(r["amount"]) for r in ex) / sum_dr
        f["cash_share"] = sum(float(r["amount"]) for r in ex if r["exit_type"] in ("cash_atm", "self_cheque", "aeps")) / sum_dr
        f["crypto_share"] = sum(float(r["amount"]) for r in ex if r["exit_type"] == "crypto_p2p") / sum_dr
        ev["cash_crypto_exit"] = [r["txn_id"] for r in ex][:200]
    # dormancy: longest silence before a burst, extended by KYC re-activation evidence
    days = sorted({_local(r["ts_utc"]).date() for r in rows if r.get("ts_utc")})
    period_from = ctx.get("period_from")
    gaps = []
    if days:
        if period_from:
            gaps.append(((days[0] - period_from).days, days[0]))
        gaps += [((b - a).days, b) for a, b in zip(days, days[1:])]
    g, wake = max(gaps, default=(0, None))
    if ctx.get("dormant_since") and days:
        g = max(g, (days[0] - ctx["dormant_since"]).days)
        wake = wake or days[0]
    if any("REACTIVAT" in str(r.get("narration_raw", "")).upper() for r in rows):
        g = max(g, int(R["indicators"]["dormant_active"]["hi"]))  # bank re-activation = inoperative ≥ 1 year
        wake = wake or days[0]
        ev["dormant_active"] += [r["txn_id"] for r in rows if "REACTIVAT" in str(r.get("narration_raw", "")).upper()]
    f["wake_gap_days"] = float(g)
    if wake:
        w0 = pd.Timestamp(wake)
        burst = sum(float(r["amount"]) for r in cr if r.get("ts_utc") and
                    w0 <= pd.Timestamp(_local(r["ts_utc"]).date()) <= w0 + pd.Timedelta(days=int(R["burst_days"])))
        prior = max(100.0, ctx.get("prior_monthly_avg") or 100.0)
        f["burst_ratio_log"] = math.log10(1 + burst / prior)
        ev["dormant_active"] += [r["txn_id"] for r in cr if r.get("ts_utc") and
                                 w0 <= pd.Timestamp(_local(r["ts_utc"]).date()) <= w0 + pd.Timedelta(days=14)][:50]
    # out-of-pattern: credits with robust z > 4 that leave within 24 h
    if len(acr) >= 3:
        la = np.log(acr)
        med = np.median(la)
        mad = np.median(np.abs(la - med)) or 1e-9
        z = (la - med) / (1.4826 * mad)
        oop = 0.0
        fast = set(ev["rapid_in_out"])
        for k, r in enumerate(cr):
            if z[k] > float(R["outlier_z"]) and r["txn_id"] in fast:
                oop += float(r["amount"])
                ev["out_of_pattern_flow"].append(r["txn_id"])
        f["out_of_pattern_share"] = oop / sum_cr if sum_cr else 0.0
    # many small credits from unrelated senders: max new senders in any 7-day window
    seen, firsts = set(), []
    for r in cr:
        k = _cp_key(r)
        if k and k not in seen and r.get("ts_utc"):
            seen.add(k)
            firsts.append(pd.Timestamp(r["ts_utc"]))
    if firsts:
        s = pd.Series(1, index=pd.DatetimeIndex(sorted(firsts)))
        f["new_senders_7d"] = float(s.rolling("168h").sum().max())
    if len(acr):
        f["small_credit_share"] = float((acr <= 2000).mean())
        f["median_cr_log"] = math.log1p(float(np.median(acr)))
    # context features
    f["victim_proximity"] = float(R["victim_hop_scores"].get(ctx.get("hop"), 0.0)) if ctx.get("hop") else 0.0
    f["taint_share"] = float(ctx.get("taint_share") or 0.0)
    f["shared_flagged"] = float(ctx.get("shared_flagged") or 0)
    first_large = next((pd.Timestamp(_local(r["ts_utc"]).date()) for r in cr
                        if float(r["amount"]) >= float(R["large_credit"]) and r.get("ts_utc")), None)
    if ctx.get("kyc_open") and first_large is not None:
        f["account_age_days"] = float((first_large - pd.Timestamp(ctx["kyc_open"])).days)
    else:
        f["account_age_days"] = -1.0      # unknown (KYC only arrives through a lawful reply)
    # legitimacy components
    if days:
        span = max(1, ((ctx.get("period_to") or days[-1]) - (period_from or days[0])).days + 1)
        f["coverage"] = len(days) / span
    f["retention"] = float(min(1.0, max(0.0, 1 - f["ptr"])))
    weeks = defaultdict(set)
    for r in rows:
        k = _cp_key(r)
        if k and r.get("ts_utc"):
            weeks[k].add(pd.Timestamp(r["ts_utc"]).isocalendar()[1])
    if weeks:
        f["cp_tenure"] = sum(1 for w in weeks.values() if len(w) >= 2) / len(weeks)
    f["legitimacy"] = float(np.mean([f["coverage"], f["business_hours_share"], f["retention"], f["cp_tenure"]]))
    ev["victim_proximity"] = list(ctx.get("root_txn_ids") or [])
    ev["many_small_credits"] = [r["txn_id"] for r in cr if float(r["amount"]) <= 2000][:200]
    ev["repeated_counterparties"] = [r["txn_id"] for r in dr if _cp_key(r) and cout and
                                     _cp_key(r) == max(cout, key=cout.get)][:200]
    ev["new_account"] = []
    return f, ev
