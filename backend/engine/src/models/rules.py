"""M5 rule indicator engine (blueprint §4, Phase 7): the 11 indicators exactly as specified.

Each raw measure → s = clip((x − lo)/(hi − lo), 0, 1). Two noisy-OR groups:
  R_beh  = 1 − Π_beh (1 − w_i s_i)        (indicators 1–5, 8–11; dampened by legitimacy L)
  R_evid = 1 − Π_evid (1 − w_i s_i)       (indicators 6, 7 and lawful-reply facts; never dampened)
  R'     = 1 − (1 − (1 − γL)·R_beh)(1 − R_evid),  γ = 0.5
Bands from R' alone (rules-only fallback): High ≥ 0.80, Medium 0.50–0.80, Watch 0.25–0.50, Low below.
"""
from __future__ import annotations

from ..config import CFG

R = CFG["rules"]
IND = R["indicators"]
ORDER = ["rapid_in_out", "many_small_credits", "round_figure_layering", "dormant_active", "repeated_counterparties",
         "out_of_pattern_flow", "victim_proximity", "cash_crypto_exit", "atm_spread", "night_activity", "new_account"]
LABELS = {"rapid_in_out": "Rapid in-out", "many_small_credits": "Many small credits, unrelated senders",
          "round_figure_layering": "Round-figure layering", "dormant_active": "Dormant turns active",
          "repeated_counterparties": "Repeated counterparties", "out_of_pattern_flow": "Out-of-pattern flow",
          "victim_proximity": "Victim proximity", "cash_crypto_exit": "Cash or crypto exit",
          "atm_spread": "ATM spread", "night_activity": "Night activity", "new_account": "New account"}
LAWFUL_WEIGHT = 0.9   # lawful-reply fact (e.g. ISP-confirmed IP+port login tied to the fraud console); evidence group
BANDS = CFG["fusion"]["bands"]


def ramp(x: float, lo: float, hi: float) -> float:
    if hi == lo:
        return float(x >= hi)
    return float(min(1.0, max(0.0, (x - lo) / (hi - lo))))


def band_of(p: float | None) -> str:
    if p is None:
        return "low"
    if p >= BANDS["high"]:
        return "high"
    if p >= BANDS["medium"]:
        return "medium"
    if p >= BANDS["watch"]:
        return "watch"
    return "low"


def indicators(f: dict, params: dict | None = None) -> list[dict]:
    """Per indicator: raw value, ramp score, lo/hi/weight/group. params = overrides.indicator_params."""
    P = {k: dict(v) for k, v in IND.items()}
    for k, v in (params or {}).items():
        if k in P:
            P[k].update({kk: float(vv) for kk, vv in v.items() if kk in ("lo", "hi", "weight")})
    nt_lo, nt_hi = R["near_threshold_lo_hi"]
    bl, bh = R["burst_lo_hi"]
    sl, sh = R["shared_flagged_lo_hi"]
    gate = ramp(f["rio"], P["rapid_in_out"]["lo"], P["rapid_in_out"]["hi"])
    raw = {
        "rapid_in_out": (f["rio"], gate * f["ptr_score"], f"RIO {f['rio']:.2f}, pass-through {f['ptr']:.2f}"),
        "many_small_credits": (f["new_senders_7d"] * f["entropy_in"],
                               ramp(f["new_senders_7d"] * f["entropy_in"], P["many_small_credits"]["lo"], P["many_small_credits"]["hi"]) * gate,
                               f"{f['new_senders_7d']:.0f} new senders in 7 days, entropy {f['entropy_in']:.2f}, gated by RIO"),
        "round_figure_layering": (max(f["round_share"], f["near_threshold_share"]),
                                  max(ramp(f["round_share"], P["round_figure_layering"]["lo"], P["round_figure_layering"]["hi"]),
                                      ramp(f["near_threshold_share"], nt_lo, nt_hi)),
                                  f"{f['round_share']:.0%} of debits are round thousands, {f['near_threshold_share']:.0%} sit just under 10k/50k/2L/10L"),
        "dormant_active": (f["wake_gap_days"],
                           ramp(f["wake_gap_days"], P["dormant_active"]["lo"], P["dormant_active"]["hi"]) * ramp(f["burst_ratio_log"], bl, bh),
                           f"{f['wake_gap_days']:.0f} silent days, then a burst (log10 ratio {f['burst_ratio_log']:.1f})"),
        "repeated_counterparties": (f["hhi_out"],
                                    max(ramp(f["hhi_out"], P["repeated_counterparties"]["lo"], P["repeated_counterparties"]["hi"]),
                                        ramp(f["shared_flagged"], sl, sh)),
                                    f"outgoing HHI {f['hhi_out']:.2f}; {f['shared_flagged']:.0f} counterparties shared with flagged accounts"),
        "out_of_pattern_flow": (f["out_of_pattern_share"],
                                ramp(f["out_of_pattern_share"], P["out_of_pattern_flow"]["lo"], P["out_of_pattern_flow"]["hi"]),
                                f"{f['out_of_pattern_share']:.0%} of inflow is unusually large credits that left within 24 h"),
        "victim_proximity": (f["victim_proximity"], f["victim_proximity"],
                             "hops from a complaint UTR: 1 → 1.0, 2 → 0.7, 3 → 0.5"),
        "cash_crypto_exit": (f["exit_share"], ramp(f["exit_share"], P["cash_crypto_exit"]["lo"], P["cash_crypto_exit"]["hi"]),
                             f"{f['exit_share']:.0%} of debits go to ATM, self-cheque, AEPS, crypto P2P or a jeweller"),
        "atm_spread": (f["max_atm_24h"], ramp(f["max_atm_24h"], P["atm_spread"]["lo"], P["atm_spread"]["hi"]),
                       f"{f['max_atm_24h']:.0f} distinct ATMs within 24 h"),
        "night_activity": (f["night_share"], ramp(f["night_share"], P["night_activity"]["lo"], P["night_activity"]["hi"]),
                           f"{f['night_share']:.0%} of value moved 22:00–06:00 IST"),
        "new_account": (f["account_age_days"],
                        0.0 if f["account_age_days"] < 0 else ramp(P["new_account"]["lo"] - f["account_age_days"], 0,
                                                                   P["new_account"]["lo"] - P["new_account"]["hi"]),
                        "unknown (no KYC reply)" if f["account_age_days"] < 0 else f"{f['account_age_days']:.0f} days from opening to first large credit"),
    }
    out = []
    for k in ORDER:
        x, s, text = raw[k]
        out.append({"id": k, "label": LABELS[k], "group": P[k]["group"], "raw": round(float(x), 4), "lo": P[k]["lo"],
                    "hi": P[k]["hi"], "weight": P[k]["weight"], "score": round(float(s), 4), "explanation": text})
    return out


def rule_score(f: dict, ind: list[dict], lawful_fact: bool = False, gamma: float | None = None) -> dict:
    g = float(R["gamma"] if gamma is None else gamma)
    beh = evid = 1.0
    for i in ind:
        term = 1 - i["weight"] * i["score"]
        if i["group"] == "evidence":
            evid *= term
        else:
            beh *= term
    if lawful_fact:
        evid *= 1 - LAWFUL_WEIGHT
    r_beh, r_evid = 1 - beh, 1 - evid
    L = float(f.get("legitimacy", 0.0))
    r = 1 - (1 - (1 - g * L) * r_beh) * (1 - r_evid)
    # each indicator's share of R' (for the "why" panel): leave-one-out drop
    contrib = {}
    for i in ind:
        b2 = e2 = 1.0
        for j in ind:
            if j["id"] == i["id"]:
                continue
            t = 1 - j["weight"] * j["score"]
            if j["group"] == "evidence":
                e2 *= t
            else:
                b2 *= t
        if lawful_fact:
            e2 *= 1 - LAWFUL_WEIGHT
        r2 = 1 - (1 - (1 - g * L) * (1 - b2)) * (1 - (1 - e2))
        contrib[i["id"]] = round(r - r2, 4)
    return {"R_beh": round(r_beh, 4), "R_evid": round(r_evid, 4), "L": round(L, 4), "R_prime": round(r, 4),
            "rule_band": band_of(r), "contrib": contrib, "lawful_fact": lawful_fact}
