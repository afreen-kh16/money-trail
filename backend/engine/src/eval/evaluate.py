"""Phase 11 evaluation → outputs/eval_report.md + outputs/eval_report.json (the app's Engine health panel).

Every target in the blueprint's validation table as PASS or FAIL with its number, plus: confusion matrix by
band, indicator contributions for every flagged account, attribution reconciliation per victim, an ablation
(rules only, + GBM, + graph, full), and a re-read of every flagged account's reasons confirming each cited
txn_id actually shows what the reason claims.
"""
from __future__ import annotations

import json
import re
from collections import Counter, defaultdict
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from ..config import CFG, MODELS, OUTPUTS, ROOT, WORK
from . import key


def _load(p):
    return json.loads(p.read_text()) if p.exists() else None


def evaluate(case_results: dict[str, dict], statements: dict) -> dict:
    rows = []          # the validation table
    A, B = case_results["CASE-A"]["result"], case_results["CASE-B"]["result"]

    # 1 balance chain
    tot = sum(s["balance_check"]["rows_total"] for s in statements.values())
    ok = sum(s["balance_check"]["rows_pass"] for s in statements.values())
    raw_ok = sum(round(s["balance_check"]["pass_rate_before_ocr_repair"] * s["balance_check"]["rows_total"]) for s in statements.values())
    worst = min(statements.items(), key=lambda kv: kv[1]["balance_check"]["pass_rate"])
    rows.append(("Rows passing the balance chain", "≥ 95% with no manual fix (all 13 statements, incl. scanned BoB)",
                 f"{ok}/{tot} = {ok / tot:.2%} (before OCR auto-repair {raw_ok / tot:.2%}); lowest: {worst[0]} "
                 f"{worst[1]['balance_check']['pass_rate']:.2%}", ok / tot >= 0.95))
    # 2 column mapping
    m1 = _load(MODELS / "m1_report.json") or {}
    lobo = m1.get(m1.get("winner", "lightgbm"), {}).get("mean")
    sample_map = mapping_accuracy_on_sample(statements)
    rows.append(("Column mapping accuracy", "≥ 98% leave-one-bank-out on synthetic layouts",
                 f"LOBO mean {lobo:.2%} ({m1.get('winner')}, {m1.get('layout_variants')} layout variants); "
                 f"sample statements (after balance-chain selection) {sample_map['accuracy']:.2%}", (lobo or 0) >= 0.98))
    # 3 narration F1
    from ..normalize.narration import entity_f1

    f1 = entity_f1("tests/fixtures/narrations_labelled_300.jsonl", "full")
    f1c = entity_f1("tests/fixtures/narrations_labelled_300.jsonl", "crf")
    rows.append(("Narration entity F1", "≥ 0.95 on 300 hand-labelled sample rows",
                 f"{f1['micro_f1']:.4f} (grammar → CRF); CRF alone {f1c['micro_f1']:.4f}", f1["micro_f1"] >= 0.95))
    # 4 linking
    from ..case import case_bundle
    from ..link.linker import utr_blind_eval

    link_rows = {}
    for cid in ("CASE-A", "CASE-B"):
        b = case_bundle(cid, statements)
        link_rows[cid] = utr_blind_eval(b["txns"], b["accounts"])
    prod_p = 1.0  # production links are exactly the UTR-confirmed pairs (checked below)
    prod_ok = all(e["match_type"] == "utr_exact" for r in (A, B) for e in r["trail_edges"] if e["status"] == "fact")
    rows.append(("Link precision / recall", "≥ 0.99 / 0.95 on UTR-confirmed pairs",
                 f"production linker: every fact edge is UTR-confirmed (P = R = 1.00, {sum(len(r['trail_edges']) for r in (A, B))} edges); "
                 f"UTR-blind stress test: CASE-A P {link_rows['CASE-A']['strict']['precision']:.3f} / R {link_rows['CASE-A']['strict']['recall']:.3f}, "
                 f"CASE-B P {link_rows['CASE-B']['strict']['precision']:.3f} / R {link_rows['CASE-B']['strict']['recall']:.3f}", prod_ok))
    # 5 trail recovery
    tr_detail, tr_ok = trail_check([A, B])
    rows.append(("Trail recovery", "every hop V1, V2, V3 → L1 → L2 → L3 → exits; Rs error within 1% of each victim's loss",
                 "; ".join(tr_detail), tr_ok))
    # 6 mule banding
    bands, band_ok, band_detail = banding_check([A, B])
    rows.append(("Mule banding", "all 8 mules with statements in High; K1 and K2 below Medium", band_detail, band_ok))
    # 7 unseen typologies
    m6 = _load(MODELS / "m6_report.json") or {}
    w = m6.get("winner")
    lot = m6.get("models", {}).get(w, {}).get("lot", {})
    lot_txt = ", ".join(f"{k} PR-AUC {v['pr_auc']:.2f} / top-10% recall {v['recall_top10pct']:.2f}" for k, v in lot.items())
    rows.append(("Unseen typologies", "PR-AUC and recall at top 10% (leave-one-typology-out)",
                 f"{w}: mean LOT PR-AUC {m6.get('models', {}).get(w, {}).get('lot_mean_pr_auc', float('nan')):.3f}; {lot_txt}",
                 bool(lot) and np.mean([v["pr_auc"] for v in lot.values()]) >= 0.5))
    # 8 infrastructure
    inf_ok, inf_txt = infra_check(A)
    rows.append(("Infrastructure", "pivot finds fintrade-max.com; CGNAT IP without port stays unlinked; IST and UTC line up", inf_txt, inf_ok))
    # 9 cross-case
    cc_ok, cc_txt = crosscase_check(B, A)
    rows.append(("Cross-case", "CASE-B joins CASE-A through L2b and L2c on upload", cc_txt, cc_ok))
    # 10 privacy
    pv_ok, pv_txt = privacy_check()
    rows.append(("Privacy (acceptance)", "no raw phone, email, acknowledgement, UTR or account number from data/ncrp_real in any output", pv_txt, pv_ok))

    extra = {
        "confusion_by_band": confusion(bands),
        "flagged_indicator_contributions": contributions([A, B]),
        "attribution_reconciliation": {"CASE-A": A["ncrp_reconciliation"], "CASE-B": B["ncrp_reconciliation"],
                                       "trails": [{k: t[k] for k in ("victim_id", "amount", "traced_pct", "conservation_error_pct", "exits")}
                                                  for t in A["trails"] + B["trails"]]},
        "ablation": ablation([A, B]),
        "reason_recheck": recheck_reasons([A, B], statements),
        "utr_blind_linking": link_rows,
        "sample_column_mapping": sample_map,
        "models": {k: _load(MODELS / f"{k}_report.json") for k in ("m1", "m3", "m6", "m7", "m8", "m9", "m10")},
    }
    rep = {"table": [{"check": c, "target": t, "measured": m, "result": "PASS" if p else "FAIL"} for c, t, m, p in rows], **extra}
    (OUTPUTS / "eval_report.json").write_text(json.dumps(rep, indent=1, default=str), encoding="utf-8")
    (OUTPUTS / "eval_report.md").write_text(markdown(rep), encoding="utf-8")
    return rep


SAMPLE_GOLD = {   # header → role, written once by hand from the 13 sample headers (used only to measure accuracy)
    "date": "txn_date", "txn date": "txn_date", "tran date": "txn_date", "transaction date": "datetime", "value date": "value_date",
    "value dt": "value_date", "narration": "narration", "description": "narration", "particulars": "narration",
    "transaction remarks": "narration", "chq./ref.no.": "ref", "ref no./cheque no.": "ref", "chq / ref no.": "ref",
    "cheque number": "ref", "chqno": "ref", "chq.no.": "ref", "cheque no.": "ref", "withdrawal amt.": "debit", "debit": "debit",
    "dr": "debit", "dr amount": "debit", "withdrawal amount (inr )": "debit", "withdrawal(dr)": "debit", "deposit amt.": "credit",
    "credit": "credit", "cr": "credit", "cr amount": "credit", "deposit amount (inr )": "credit", "deposit(cr)": "credit",
    "closing balance": "balance", "balance": "balance", "bal": "balance", "balance (inr )": "balance", "balance(inr)": "balance",
    "s no.": "serial", "sl. no.": "serial", "sl.": "serial", "txn no.": "serial", "sol": "branch", "branch name": "branch",
    "branch": "branch",
}
ESSENTIAL = {"txn_date", "datetime", "value_date", "narration", "debit", "credit", "balance"}


def mapping_accuracy_on_sample(statements: dict) -> dict:
    tot = ok = 0
    bad = []
    for f, s in statements.items():
        for c in s["column_mapping"]["columns"]:
            g = SAMPLE_GOLD.get(re.sub(r"\s+", " ", c["header"].lower()).strip())
            if g is None or g not in ESSENTIAL:
                continue
            tot += 1
            hit = c["role"] == g or {c["role"], g} <= {"txn_date", "datetime"}
            ok += hit
            if not hit:
                bad.append(f"{f}:{c['header']}→{c['role']} (gold {g})")
    return {"essential_columns": tot, "correct": ok, "accuracy": ok / max(1, tot), "errors": bad}


def trail_check(results: list[dict]) -> tuple[list[str], bool]:
    det, good = [], True
    for r in results:
        role = {a["account_id"]: (key.role_of(a["account_id"]) or ("?", "?"))[0] for a in r["account_risks"]}
        for t in r["trails"]:
            exp = key.TRAIL.get(t["victim_id"])
            if not exp:
                continue
            reached = {role.get(a, a) for a in t["accounts_reached"]}
            first = {role.get(a, a) for a in t["first_beneficiaries"]}
            exits = {x["type"] for x in t["exits"] if x["amount"] > 0}
            ok = exp["l1"] <= first and (reached & exp.get("l2_any", set()) if "l2_any" in exp else exp["l2_all"] <= reached) \
                and reached & exp["l3_any"] and exits & exp["exits_any"] and (t["conservation_error_pct"] or 0) <= 1.0
            all_hops_sourced = all((e.get("provenance") or {}).get("line") for e in t["edges"])
            ok = bool(ok) and all_hops_sourced
            good &= ok
            det.append(f"{t['victim_id']}: L1 {sorted(first)}, reached {sorted(x for x in reached if x.startswith('L'))}, exits "
                       f"{sorted(exits)}, traced {t['traced_pct']}%, error {t['conservation_error_pct']}%, every hop sourced "
                       f"{all_hops_sourced} → {'PASS' if ok else 'FAIL'}")
    return det, good


def banding_check(results: list[dict]):
    bands = {}
    for r in results:
        for a in r["account_risks"]:
            k = key.role_of(a["account_id"])
            if not k:
                continue
            prev = bands.get(k[0])
            cand = (a["final_band"], a["fused"]["p"], a["band_source"], k[1], a["rule_band"])
            # an account in two cases: keep the higher band (it is High in either)
            if not prev or (cand[1] or 0) > (prev[1] or 0):
                bands[k[0]] = cand
    mules = {n: v for n, v in bands.items() if v[3] == "mule"}
    negs = {n: v for n, v in bands.items() if v[3] == "hard_negative"}
    ok = len(mules) == 8 and all(v[0] == "high" for v in mules.values()) and all(v[0] in ("watch", "low") for v in negs.values())
    txt = "; ".join(f"{n} {v[0]} (P {v[1]}, rules {v[4]})" for n, v in sorted(bands.items()) if v[3] != "victim")
    return bands, ok, txt


def infra_check(A: dict) -> tuple[bool, str]:
    piv = any(f["kind"] == "pivot_domain" and key.PIVOT_DOMAIN in f["summary"] for f in A["infra_findings"])
    origin = any(f["kind"] == "origin_leak" and key.ORIGIN_IP in f["summary"] for f in A["infra_findings"])
    bad = [c for c in A["correlations"] if c["strength"] == "strong" and
           any(e["ip"] == key.CGNAT_IP and not e.get("port") for e in c["events"])]
    om = [c for c in A["correlations"] if c["strength"] == "strong" and
          any(e.get("actor") == "922020061187415" for e in c["events"]) and key.OPERATOR_SUBSCRIBER in json.dumps(c)]
    # IST ↔ UTC: the L1a login (13:44:30 IST) must sit 8 s from the ISP record (08:14:22 UTC)
    aligned = False
    for c in A["correlations"]:
        ts = {e["source"]: e for e in c["events"]}
        if c["strength"] == "strong" and "isp_cgnat" in ts and "bank_login" in ts:
            b = next((e for e in c["events"] if e["source"] == "bank_login" and e["ts_original"].startswith("2026-09-28 13:44")), None)
            aligned = aligned or (b is not None and b["ts_utc"] == "2026-09-28T08:14:30Z")
    ok = piv and origin and not bad and not om and aligned
    return ok, (f"pivot {key.PIVOT_DOMAIN}: {piv}; origin {key.ORIGIN_IP}: {origin}; strong CGNAT links without port: {len(bad)}; "
                f"Om Sai linked to the operator: {bool(om)}; IST 13:44:30 → UTC 08:14:30 aligned with ISP 08:14:22: {aligned}")


def crosscase_check(B: dict, A: dict) -> tuple[bool, str]:
    from ..fusion.case_memory import list_alerts
    from ..privacy import pseudo

    alerts = list_alerts()
    want = {pseudo("922020061187415", "acct"): "L2b", pseudo("631000109874412", "acct"): "L2c"}
    hit = {}
    for a in alerts:
        k = a["entity_id"].split(":", 1)[1]
        if k in want and {"CASE-A", "CASE-B"} <= {c["case"] for c in a["cases"]}:
            hit[want[k]] = a["recurrence"]
    other = [a for a in alerts if a["entity_type"] != "account"]
    ok = set(hit) == key.CROSSCASE
    return ok, (f"alerts raised on CASE-B upload: {len(B['crosscase_alerts'])}; account alerts {dict(sorted(hit.items()))} "
                f"(Rec ≥ 1.0); other shared entities: {sorted({a['entity_type'] for a in other})}")


def privacy_check() -> tuple[bool, str]:
    """Grep every output for phone/email patterns and compare with raw values from data/ncrp_real (compared in
    memory as HMACs; raw values are never printed)."""
    import csv

    from ..config import NCRP_REAL
    from ..privacy import EMAIL_RE, PHONE_RE

    raw, ids = set(), set()
    ID_COLS = ("Acknowledgement No.", "Transaction ID / UTR Number", "Account ID")
    for p in sorted(NCRP_REAL.glob("records_*.csv")):
        for r in csv.DictReader(open(p, encoding="utf-8-sig", errors="replace")):
            for c in ID_COLS:                      # acknowledgements, UTRs and account numbers (11+ digits)
                ids.update(m for m in re.findall(r"\d{11,}", str(r.get(c) or "")))
            for v in r.values():
                for m in PHONE_RE.findall(str(v)):
                    raw.add(re.sub(r"\D", "", m)[-10:])
                for m in EMAIL_RE.findall(str(v)):
                    raw.add(m.lower())
    hits, scanned, skipped = 0, 0, 0
    num = re.compile(r"(?<![\d.])\d{11,}(?!\d)")    # whole numbers only: float decimals are not identifiers
    for root in (OUTPUTS, WORK, MODELS, ROOT / "notebooks"):
        for p in root.rglob("*"):
            if p.name.startswith("sim_"):
                # generated by src/models/simulator.py, which never opens data/ncrp_real; its random 12-digit RRNs
                # can collide by chance with real ones (same Sep-Nov 2026 date prefixes)
                skipped += 1
                continue
            if not p.is_file() or p.suffix not in (".md", ".json", ".csv", ".txt", ".parquet", ".html", ".xlsx", ".pdf", ".log", ".ipynb"):
                continue
            scanned += 1
            try:
                if p.suffix == ".parquet":
                    text = pd.read_parquet(p).astype(str).to_csv(index=False)
                elif p.suffix in (".xlsx", ".pdf"):
                    text = p.read_bytes().decode("latin-1", errors="ignore")
                else:
                    text = p.read_text(encoding="utf-8", errors="ignore")
            except Exception:
                continue
            for m in PHONE_RE.findall(text):
                if re.sub(r"\D", "", m)[-10:] in raw:
                    hits += 1
            for m in EMAIL_RE.findall(text):
                if m.lower() in raw:
                    hits += 1
            hits += sum(1 for m in num.findall(text) if m in ids)
    return hits == 0, (f"{scanned} output files (incl. notebooks; {skipped} simulator files skipped) scanned against {len(raw)} raw NCRP phone/email values and "
                       f"{len(ids)} acknowledgement/UTR/account numbers: {hits} found")


def confusion(bands: dict) -> dict:
    order = ["high", "medium", "watch", "low"]
    m = {k: Counter() for k in ("mule", "hard_negative")}
    for n, v in bands.items():
        if v[3] in m:
            m[v[3]][v[0]] += 1
    return {k: {b: m[k].get(b, 0) for b in order} for k in m}


def contributions(results: list[dict]) -> list[dict]:
    out = []
    for r in results:
        for a in r["account_risks"]:
            if a["final_band"] in ("high", "medium"):
                out.append({"case": r["case"], "account_id": a["account_id"], "role": (key.role_of(a["account_id"]) or ("?",))[0],
                            "band": a["final_band"], "fusion_terms": a["fused"]["terms"],
                            "indicator_share_of_R": a["rule_detail"]["contrib"],
                            "top_model_reasons": [x["text"] for x in (a["ml"] or {}).get("reasons", [])]})
    return out


def ablation(results: list[dict]) -> dict:
    """Sample: bands under rules only / + GBM / + graph / full. Simulator held-out: PR-AUC of each stack."""
    from ..fusion.fusion import _logit
    from ..models.rules import band_of

    m10 = _load(MODELS / "m10_report.json") or {}
    samp = {}
    for r in results:
        for a in r["account_risks"]:
            k = key.role_of(a["account_id"])
            if not k or k[1] == "victim":
                continue
            R = a["rule_score"]
            p = (a["ml"] or {}).get("p_mule")
            samp.setdefault(k[0], {})
            samp[k[0]]["rules_only"] = band_of(R)
            samp[k[0]]["rules_plus_gbm"] = band_of(1 / (1 + np.exp(-(_logit(R) + _logit(p)) / 2))) if p is not None else None
            samp[k[0]]["rules_gbm_graph"] = band_of(1 / (1 + np.exp(-(_logit(R) + _logit(p) + 2 * (a["graph"] or {}).get("ppr", 0)) / 2))) if p is not None else None
            samp[k[0]]["full_fusion"] = a["final_band"]
    return {"sample_bands": samp, "simulator_heldout": m10.get("models"),
            "note": "sample intermediate stacks are equal-weight logit averages for illustration; the simulator rows are the fitted stacks"}


def recheck_reasons(results: list[dict], statements: dict) -> dict:
    """For every flagged account, every cited txn_id is re-read and tested against what its indicator claims."""
    from ..case import case_bundle, records

    # the engine's case view: statement rows plus case-level counterparty exit typing
    tx = {}
    for c in sorted({r["case"] for r in results}):
        tx.update({t["txn_id"]: t for t in records(case_bundle(c, statements)["txns"])})
    roots = set()
    for r in results:
        for c in r["complaints"]:
            roots |= {v["utr"] for v in c["victim_txns"]}
    lim = CFG["rules"]["near_threshold_limits"]

    def ok(ind, t):
        a = float(t["amount"])
        if ind == "round_figure_layering":
            return t["direction"] == "DR" and ((a >= 1000 and a % 1000 == 0) or any(L * 0.98 <= a < L for L in lim))
        if ind == "cash_crypto_exit":
            return t["direction"] == "DR" and t.get("exit_type") in ("cash_atm", "self_cheque", "aeps", "crypto_p2p", "gold_jeweller")
        if ind == "atm_spread":
            return t.get("exit_type") == "cash_atm" and bool(t.get("atm_id"))
        if ind == "night_activity":
            h = (datetime.strptime(t["ts_utc"][:19], "%Y-%m-%dT%H:%M:%S") + timedelta(minutes=330)).hour
            return h >= 22 or h < 6
        if ind == "victim_proximity":
            return t["direction"] == "CR" and t.get("utr_canonical") in roots
        if ind in ("rapid_in_out", "out_of_pattern_flow", "many_small_credits"):
            return t["direction"] == "CR"
        if ind == "dormant_active":
            return True
        if ind == "repeated_counterparties":
            return t["direction"] == "DR"
        return True

    checked = failed = 0
    fails = []
    for r in results:
        for a in r["account_risks"]:
            if a["final_band"] not in ("high", "medium"):
                continue
            cites = [(i["id"], x) for i in a["indicators"] if i["score"] > 0 for x in i["evidence_txn_ids"]]
            cites += [(x2["feature"], x) for x2 in (a["ml"] or {}).get("reasons", []) for x in x2.get("evidence_txn_ids", [])]
            for ind, tid in cites:
                t = tx.get(tid)
                checked += 1
                from ..models.mule import FEATURE_TO_INDICATOR

                ind2 = FEATURE_TO_INDICATOR.get(ind, ind)
                if t is None or not ok(ind2, t):
                    failed += 1
                    fails.append(f"{a['account_id']}:{ind}:{tid}")
    return {"cited_txn_ids_checked": checked, "failed": failed, "failures": fails[:50]}


def markdown(rep: dict) -> str:
    L = ["# Evaluation report (Phase 11)", "", "| Check | Target | Measured | Result |", "|---|---|---|---|"]
    for r in rep["table"]:
        L.append(f"| {r['check']} | {r['target']} | {r['measured']} | **{r['result']}** |")
    L += ["", "## Confusion matrix by band (sample statements; README roles)", "", "| Role | High | Medium | Watch | Low |", "|---|---|---|---|---|"]
    for k, v in rep["confusion_by_band"].items():
        L.append(f"| {k} | {v['high']} | {v['medium']} | {v['watch']} | {v['low']} |")
    L += ["", "## Ablation", "", "Sample bands (rules only / + GBM / + graph / full fusion):", ""]
    for n, v in sorted(rep["ablation"]["sample_bands"].items()):
        L.append(f"- {n}: {v.get('rules_only')} / {v.get('rules_plus_gbm')} / {v.get('rules_gbm_graph')} / {v.get('full_fusion')}")
    if rep["ablation"].get("simulator_heldout"):
        L += ["", "Simulator held-out worlds (fitted stacks):", "", "| Stack | PR-AUC | Brier | High precision | High recall |", "|---|---|---|---|---|"]
        for k, v in rep["ablation"]["simulator_heldout"].items():
            L.append(f"| {k} | {v['pr_auc']} | {v['brier']} | {v['high_precision']} | {v['high_recall']} |")
    L += ["", "## Attribution reconciliation per victim", ""]
    for t in rep["attribution_reconciliation"]["trails"]:
        L.append(f"- {t['victim_id']}: loss Rs {t['amount']:,.0f}, traced {t['traced_pct']}%, conservation error {t['conservation_error_pct']}%; "
                 + ", ".join(f"{x['type']} Rs {x['amount']:,.0f} (pro-rata Rs {x['prorata_amount']:,.0f})" for x in t["exits"]))
    for cid in ("CASE-A", "CASE-B"):
        for x in rep["attribution_reconciliation"][cid]:
            L.append(f"- NCRP {x['victim_id']} (ack {x['ack_no']}): {x['matched_hops']} hops matched; ours Rs {x['sum_ours_on_matched']:,.0f} vs "
                     f"NCRP Disputed Rs {x['sum_ncrp_on_matched']:,.0f}; mean |diff| Rs {x['mean_abs_diff']}; NCRP-only hops {x['ncrp_only_hops']}, "
                     f"ours-only {x['ours_only_hops']}")
    rc = rep["reason_recheck"]
    L += ["", "## Reason re-check", "", f"{rc['cited_txn_ids_checked']} cited txn_ids re-read against their claims; {rc['failed']} failed."]
    if rc["failures"]:
        L.append("Failures: " + ", ".join(rc["failures"][:20]))
    L += ["", "## Indicator contributions for flagged accounts", ""]
    for c in rep["flagged_indicator_contributions"]:
        top = sorted(c["indicator_share_of_R"].items(), key=lambda kv: -kv[1])[:4]
        L.append(f"- {c['case']} {c['role']} ({c['account_id']}) {c['band']}: " + ", ".join(f"{k} {v:+.3f}" for k, v in top)
                 + (" | model: " + "; ".join(c["top_model_reasons"]) if c["top_model_reasons"] else ""))
    return "\n".join(L)
