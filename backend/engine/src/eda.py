"""Phase 1 EDA (notebook 01 + outputs/eda.md). Every finding is a numbered statement with its number and the
design decision it changes; findings that change nothing are dropped. NCRP figures are aggregates over the
pseudonymised parquet only — no raw value from data/ncrp_real is ever printed."""
from __future__ import annotations

import json
from collections import Counter

import numpy as np
import pandas as pd

from .config import OUTPUTS, WORK


def sample_profile(statements: dict) -> dict:
    out = {}
    for fname, r in statements.items():
        t = pd.DataFrame(r["transactions"])
        ts = pd.to_datetime(t["ts_utc"])
        ist_h = (ts + pd.Timedelta(minutes=330)).dt.hour[t["ts_precision"].isin(["second", "minute", "decoded_hour"])]
        out[fname] = {
            "method": r["statement"]["method"], "bank": r["statement"]["bank"], "rows": len(t),
            "date_from": str(ts.min())[:10], "date_to": str(ts.max())[:10],
            "null_share": {c: round(float(t[c].isna().mean()), 3) for c in ("utr_canonical", "cp_name", "cp_vpa", "balance")},
            "precision": dict(Counter(t["ts_precision"])),
            "utr_forms": dict(Counter(t["utr_canonical"].dropna().map(lambda u: "rrn" if u.isdigit() else ("neft" if len(u) == 16 else "rtgs")))),
            "channels": dict(Counter(t["channel"])),
            "inflow": round(float(t.loc[t.direction == "CR", "amount"].sum()), 2),
            "outflow": round(float(t.loc[t.direction == "DR", "amount"].sum()), 2),
            "active_days": int(ts.dt.date.nunique()),
            "log10_amount_quartiles": [round(float(x), 2) for x in np.percentile(np.log10(t["amount"].astype(float) + 1), [25, 50, 75])],
            "night_share_rows": round(float(((ist_h >= 22) | (ist_h < 6)).mean()), 3) if len(ist_h) else None,
            "balance_pass": r["balance_check"]["pass_rate"],
        }
    return out


def ncrp_profile() -> dict:
    df = pd.read_parquet(WORK / "ncrp_trails.parquet")
    log = json.loads((WORK / "ncrp_ingest_log.json").read_text())
    tf = df[df["sheet_type"] == "transfer"].copy()
    tf["ts"] = pd.to_datetime(tf["ts_local"], errors="coerce")
    # dwell: parent hop into X (out_utr = u) → X's next onward transfer that cites u as its incoming UTR
    par = tf[["to_account", "out_utr", "ts", "ack_no"]].rename(columns={"to_account": "acct", "out_utr": "utr", "ts": "t_in"})
    ch = tf[["from_account", "in_utr", "ts", "ack_no"]].rename(columns={"from_account": "acct", "in_utr": "utr", "ts": "t_out"})
    j = ch.merge(par, on=["acct", "utr", "ack_no"]).dropna(subset=["t_in", "t_out"])
    dwell = ((j["t_out"] - j["t_in"]).dt.total_seconds() / 60)
    dwell = dwell[dwell >= 0]
    fo = tf.groupby(["from_account", "ack_no"])["to_account"].nunique()
    acks_per_acct = pd.concat([tf[["from_account", "ack_no"]].rename(columns={"from_account": "a"}),
                               tf[["to_account", "ack_no"]].rename(columns={"to_account": "a"})]).groupby("a")["ack_no"].nunique()
    amt = tf["amount"].dropna()
    return {
        "workbooks": log["workbooks"], "html_skipped": log["html_skipped"], "transfer_rows": int(len(tf)),
        "sheet_rows": log["sheet_rows"], "record_pairs": log["record_pairs"], "record_count_mismatches": log["record_count_mismatches"],
        "layer_max": int(tf["layer"].max()), "layer_quantiles": [float(x) for x in np.percentile(tf["layer"].dropna(), [50, 90, 99])],
        "dwell_minutes": {"n": int(len(dwell)), "median": round(float(dwell.median()), 1), "p25": round(float(dwell.quantile(.25)), 1),
                          "share_le_2min": round(float((dwell <= 2).mean()), 3), "share_le_24h": round(float((dwell <= 1440).mean()), 3)},
        "fanout": {"p50": float(fo.quantile(.5)), "p99": float(fo.quantile(.99)), "p999": float(fo.quantile(.999)), "max": int(fo.max())},
        "accounts_in_several_acks": int((acks_per_acct >= 2).sum()), "accounts_total": int(len(acks_per_acct)),
        "max_acks_one_account": int(acks_per_acct.max()),
        "utr_out_forms": {str(k): int(v) for k, v in tf["out_utr_form"].value_counts(dropna=False).items()},
        "amount_quantiles": [round(float(x), 0) for x in amt.quantile([.25, .5, .75, .99])],
        "round_thousand_share": round(float(((amt >= 1000) & (amt % 1000 == 0)).mean()), 3),
        "near_threshold_share": round(float(amt.apply(lambda a: any(L * .98 <= a < L for L in (10000, 50000, 200000, 1000000))).mean()), 3),
    }


def findings(sp: dict, npf: dict) -> list[dict]:
    F = []
    n_rows = sum(v["rows"] for v in sp.values())
    dated = sum(v["precision"].get("date", 0) + v["precision"].get("decoded_hour", 0) for v in sp.values())
    dec = sum(v["precision"].get("decoded_hour", 0) for v in sp.values())
    F.append((f"{dated} of {n_rows} sample rows ({dated / n_rows:.0%}) come from date-only banks; UTR decoding restores the hour on "
              f"{dec} of them ({dec / max(1, dated):.0%}).",
              "Decode Y-DDD-HH from RRNs for date-only rows (trap 4); linking compares time intervals, not points; night share "
              "uses only timed rows."))
    forms = Counter()
    for v in sp.values():
        forms.update(v["utr_forms"])
    F.append((f"UTR form mix in the sample: {dict(forms)}.", "Canonicalise and decode all three forms; HDFC's 16-digit zero-padded RRNs "
              "must drop leading zeros or every HDFC↔other-bank link is lost."))
    kir = max(sp.items(), key=lambda kv: kv[1]["rows"])
    F.append((f"One statement ({kir[0]}) holds {kir[1]['rows']} of {n_rows} rows ({kir[1]['rows'] / n_rows:.0%}).",
              "Per-row features must be O(n log n) (dwell via cumulative sums + binary search) and the debit column of a 98%-credit "
              "account is sparse — PDF column gutters may not drop rare columns as noise."))
    F.append((f"NCRP: median dwell from credit to the next onward debit {npf['dwell_minutes']['median']} min; "
              f"{npf['dwell_minutes']['share_le_2min']:.0%} within 2 min; {npf['dwell_minutes']['share_le_24h']:.0%} within 24 h "
              f"(n = {npf['dwell_minutes']['n']} matched hops).",
              "RIO uses a 24 h window (captures the bulk); simulator mule dwell is drawn from minutes to hours; M3 blocks equal amounts "
              "within 72 h."))
    F.append((f"NCRP fan-out per (account, acknowledgement): p50 {npf['fanout']['p50']:.0f}, p99 {npf['fanout']['p99']:.0f}, "
              f"p99.9 {npf['fanout']['p999']:.0f}, max {npf['fanout']['max']}.",
              f"Hubs (fan-out above p99.9 = {npf['fanout']['p999']:.0f}) are absorbing nodes in PPR; recurrence normalises degree by the "
              f"p99 order of magnitude (config degree_norm)."))
    F.append((f"NCRP layers reach {npf['layer_max']} (median {npf['layer_quantiles'][0]:.0f}, p99 {npf['layer_quantiles'][2]:.0f}).",
              "Trail expansion has no fixed depth limit; it stops on taint threshold or exits."))
    F.append((f"{npf['accounts_in_several_acks']} of {npf['accounts_total']} NCRP accounts appear in ≥ 2 acknowledgements "
              f"(max {npf['max_acks_one_account']}).", "Cross-case recurrence must be role- and degree-weighted, or busy accounts "
              "and aggregators alert on every case."))
    F.append((f"NCRP transfer amounts: {npf['round_thousand_share']:.0%} are round thousands and {npf['near_threshold_share']:.0%} sit "
              f"within 2% below 10k/50k/2L/10L.", "Round-figure layering gets a modest weight (0.45) and needs a second signal to reach High."))
    F.append((f"Of 209 '.xlsx' NCRP files, {npf['html_skipped']} are HTML portal pages; {npf['record_count_mismatches']} complaint-register "
              f"rows pack unequal numbers of UTRs and amounts.", "Detect by magic bytes and skip with a log; explode UTR/amount cells as "
              "aligned pairs and log mismatches (traps 7 and 8)."))
    crypto = npf["sheet_rows"].get("VASP Withdrawal", 0)
    F.append((f"Only {crypto} NCRP rows sit in the VASP (crypto) sheet; cash-out sheets hold "
              f"{sum(npf['sheet_rows'].get(k, 0) for k in ('Withdrawal through ATM', 'Cash Withdrawal through Cheque', 'AEPS', 'Withdrawal through POS'))} rows.",
              "The GraphSAGE role model cannot learn crypto-exit from NCRP; crypto exits are detected from narrations (USDT/P2P) instead."))
    return [{"id": i + 1, "finding": f, "changes": c} for i, (f, c) in enumerate(F)]


def write(statements: dict) -> dict:
    sp = sample_profile(statements)
    npf = ncrp_profile()
    fs = findings(sp, npf)
    lines = ["# EDA findings (Phase 1)", "", "Each finding is a numbered statement with its number and the design decision it changes.",
             "NCRP figures are aggregates over pseudonymised data; no raw value is shown.", ""]
    for f in fs:
        lines += [f"{f['id']}. {f['finding']}", f"   - **Changes:** {f['changes']}"]
    lines += ["", "## Sample statements", "", "| File | Method | Bank | Rows | Active days | Inflow | Outflow | Balance pass |",
              "|---|---|---|---|---|---|---|---|"]
    for k, v in sp.items():
        lines.append(f"| {k} | {v['method']} | {v['bank']} | {v['rows']} | {v['active_days']} | {v['inflow']:,.0f} | {v['outflow']:,.0f} | {v['balance_pass']} |")
    (OUTPUTS / "eda.md").write_text("\n".join(lines), encoding="utf-8")
    (OUTPUTS / "eda.json").write_text(json.dumps({"sample": sp, "ncrp": npf, "findings": fs}, indent=1, default=str))
    return {"sample": sp, "ncrp": npf, "findings": fs}
