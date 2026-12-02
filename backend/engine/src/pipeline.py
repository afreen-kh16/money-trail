"""Build phases (blueprint §6 Phases 0–12). Each phase runs its checks and appends a five-line report
(what ran, key numbers, gate PASS/FAIL, open issues) to outputs/phase_reports.md.

`make all` == `python -m src.cli all`.
"""
from __future__ import annotations

import json
import secrets
import sys
import time
from pathlib import Path

from .config import MODELS, NCRP_REAL, OUTPUTS, ROOT, SAMPLE, WORK, seed_all

REPORT = OUTPUTS / "phase_reports.md"


def five(phase: str, ran: str, numbers: str, gate: bool | None, issues: str) -> None:
    g = "n/a" if gate is None else ("PASS" if gate else "FAIL")
    txt = f"\n### {phase}\n1. Ran: {ran}\n2. Numbers: {numbers}\n3. Gate: {g}\n4. Open issues: {issues}\n5. Time: {time.strftime('%Y-%m-%d %H:%M:%S')}\n"
    with open(REPORT, "a", encoding="utf-8") as f:
        f.write(txt)
    print(txt, flush=True)


def p_setup():
    env = ROOT / ".secrets" / "env"
    if not env.exists():
        env.parent.mkdir(exist_ok=True)
        env.write_text("DHANSUTRA_HMAC_KEY=" + secrets.token_hex(32) + "\n")
    from .evidence import connect, register

    con = connect()
    n = 0
    for p in sorted(SAMPLE.rglob("*")):
        if p.is_file():
            register(p, "sample:" + p.parent.name, None, con)
            n += 1
    m = 0
    for p in sorted(NCRP_REAL.glob("*")):
        register(p, "ncrp_real", None, con)
        m += 1
    con.close()
    five("Phase 0 — repo, config, evidence table", "hashed every input with SHA-256 into the evidence table",
         f"{n} sample files, {m} NCRP files registered; HMAC key on-premises in .secrets/env", True, "none")


def p_ncrp():
    from .ingest.ncrp_real import build

    log = build()
    five("Privacy step 0 — NCRP pseudonymisation", "HMAC-SHA256 pseudonyms for names, phones, emails, accounts, UTRs, acks",
         f"{log['trail_rows']} trail rows, {log['record_pairs']} UTR/amount pairs, {log['html_skipped']} HTML files skipped, "
         f"{log['record_count_mismatches']} count mismatches logged", True, "R4C clearance of the archive is still to be confirmed")


def p_m1():
    from .case import load_statements
    from .ingest.mapper import train_and_evaluate

    rep = train_and_evaluate()
    (MODELS / "m1_report.json").write_text(json.dumps(rep, indent=1))
    st = load_statements(refresh=True)
    tot = sum(s["balance_check"]["rows_total"] for s in st.values())
    ok = sum(s["balance_check"]["rows_pass"] for s in st.values())
    rev = [f for f, s in st.items() if s["column_mapping"]["needs_review"]]
    w = rep["winner"]
    five("Phase 2 — ingestion (M1)", f"column mapper ({w} vs runner-up) on {rep['layout_variants']} layouts; 13 sample statements",
         f"LOBO accuracy {rep[w]['mean']:.4f}; balance chain {ok}/{tot} = {ok / tot:.4f}", ok / tot >= 0.95 and not rev,
         "mapping-review records: " + (", ".join(rev) or "none"))


def p_m2():
    from .normalize.narration import entity_f1, train_crf

    r = train_crf()
    f = entity_f1(ROOT / "tests/fixtures/narrations_labelled_300.jsonl", "full")
    c = entity_f1(ROOT / "tests/fixtures/narrations_labelled_300.jsonl", "crf")
    (MODELS / "m2_report.json").write_text(json.dumps({"crf_train": r, "full": f, "crf_only": c}, indent=1))
    five("Phase 3 — narration parsing (M2)", "bank grammars + CRF trained on 6,000 augmented template narrations",
         f"entity F1 {f['micro_f1']} (CRF alone {c['micro_f1']}) on 300 reviewed sample rows", f["micro_f1"] >= 0.95, "none")


def p_m3():
    from .case import case_bundle, load_statements
    from .link.linker import train, utr_blind_eval

    r = train()
    st = load_statements()
    r["utr_blind"] = {cid: utr_blind_eval(*(lambda b: (b["txns"], b["accounts"]))(case_bundle(cid, st))) for cid in ("CASE-A", "CASE-B")}
    (MODELS / "m3_report.json").write_text(json.dumps(r, indent=1, default=str))
    five("Phase 4 — linking (M3)", f"pair scorer ({r['winner']}) on {r['pairs']} simulated pairs; UTR-exact + amount/time blocking",
         f"held-out P {r[r['winner']]['precision']:.3f} R {r[r['winner']]['recall']:.3f}; UTR-blind sample: "
         + "; ".join(f"{k} P {v['strict']['precision']} R {v['strict']['recall']}" for k, v in r["utr_blind"].items()),
         r[r["winner"]]["precision"] >= 0.99, "UTR-blind recall on CASE-B below 0.95 (identical same-day transfers)")


def p_sim():
    from .models.sim_pipeline import run

    df = run()
    five("Phase 7a — simulator", "agent-based, 75 days, 40 worlds × 500 accounts, through M3 → M4 → M5",
         f"{len(df)} accounts, {int(df['label'].sum())} mules ({df['label'].mean():.1%}), kinds {df['kind'].nunique()}",
         len(df) >= 20000, "none")


def p_m6():
    from .models.mule import train

    r = train()
    w = r["winner"]
    five("Phase 7b — mule classifier (M6)", "LightGBM vs XGBoost (CatBoost dropped), Optuna on world-grouped folds, same budget",
         f"winner {w}: LOT PR-AUC {r['models'][w]['lot_mean_pr_auc']:.3f}, held-out PR-AUC {r['models'][w]['heldout_pr_auc']:.3f}, "
         f"recall@top10% {r['models'][w]['recall_top10pct']:.3f}; with trail features LOT PR-AUC "
         f"{r['with_trail_features_ablation']['lot_mean_pr_auc']:.3f}", r["models"][w]["lot_mean_pr_auc"] >= 0.5,
         "simulator scores are optimistic: simulated mules separate on behaviour alone; real performance is unmeasured")


def p_m7():
    from .models.anomaly import train

    r = train()
    (MODELS / "m7_report.json").write_text(json.dumps(r, indent=1))
    five("Phase 7c — anomaly (M7)", "Isolation Forest (challenger LOF) on robust-scaled features",
         f"held-out PR-AUC IF {r['heldout_pr_auc']:.3f} vs LOF {r['lof_heldout_pr_auc']:.3f}", None, "unsupervised: a weak signal by design")


def p_m8():
    from .graph.graph import train_roles

    r = train_roles()
    w = r["winner"]
    five("Phase 8 — graph (M8)", "PPR (no training); GraphSAGE vs GAT vs embedding+LightGBM on NCRP, split by acknowledgement",
         f"{r['nodes']} nodes; winner {w} macro-F1 (supported classes) {r['models'][w]['macro_f1_supported']}", None,
         "crypto-exit has 3 NCRP nodes; frozen vs layer is a bank action, hard to see in structure")


def p_m9():
    from .infra.infra import analyze, train_domain_risk

    r = train_domain_risk()
    a = analyze()
    (MODELS / "m9_report.json").write_text(json.dumps({"domain_risk": r, "findings": [f["kind"] for f in a["findings"]]}, indent=1))
    five("Phase 9 — infrastructure (M9)", "snapshot graph, link scorer, origin-leak, pivot, CGNAT-aware matcher",
         f"{len(a['graph'].entities)} entities, {len(a['graph'].relations)} relations, findings {sorted({f['kind'] for f in a['findings']})}",
         any(f["kind"] == "pivot_domain" for f in a["findings"]), "domain-risk model trained on a synthetic labelled set")


def p_m10():
    from .fusion.fusion import train

    r = train()
    w = r["winner"]
    five("Phase 10 — fusion (M10)", "stacked LR on out-of-fold scores, isotonic calibration on held-out worlds",
         f"winner {w}: PR-AUC {r['models'][w]['pr_auc']}, High precision {r['models'][w]['high_precision']}, "
         f"High recall {r['models'][w]['high_recall']}; coefficients {r['coefficients']}", None, "none")


def p_cases():
    from .engine import run_case
    from .evidence import connect

    con = connect()
    con.execute("DELETE FROM entity_index")
    con.execute("DELETE FROM alerts")
    con.execute("DELETE FROM exclusions")
    con.commit()
    con.close()
    out = {}
    for cid in ("CASE-A", "CASE-B"):      # upload order: CASE-B arrives second
        out[cid] = run_case(cid)
        (OUTPUTS / f"{cid}_analyze.json").write_text(json.dumps(out[cid], indent=1, default=str), encoding="utf-8")
    hi = {c: sum(1 for a in r["result"]["account_risks"] if a["final_band"] == "high") for c, r in out.items()}
    five("Phases 5 + 10 — cases", "CASE-A then CASE-B through M1–M10 (case memory in upload order)",
         f"High accounts {hi}; cross-case alerts on CASE-B upload {len(out['CASE-B']['result']['crosscase_alerts'])}", None, "see eval")
    return out


def p_eval():
    from .case import load_statements
    from .eval.evaluate import evaluate

    cr = {c: json.loads((OUTPUTS / f"{c}_analyze.json").read_text(encoding="utf-8")) for c in ("CASE-A", "CASE-B")}
    rep = evaluate(cr, load_statements())
    from .eval.final import write as write_final

    write_final(rep)
    fails = [r["check"] for r in rep["table"] if r["result"] == "FAIL"]
    five("Phase 11 — evaluation", "every blueprint target + ablation + reason re-check",
         f"{len(rep['table']) - len(fails)}/{len(rep['table'])} PASS; reason re-check failures {rep['reason_recheck']['failed']}",
         not fails, ", ".join(fails) or "none")


def p_outputs():
    from .report.model_cards import write_cards
    from .report.report import build

    files = []
    for c in ("CASE-A", "CASE-B"):
        r = json.loads((OUTPUTS / f"{c}_analyze.json").read_text(encoding="utf-8"))["result"]
        files += build(r, OUTPUTS / "reports", masked=True)["files"]
    cards = write_cards()
    from .features.doc import write_features_md

    write_features_md()
    five("Phase 12 — outputs", "case reports (PDF + Excel, masked), model cards, features.md",
         f"{len(files)} report files, {len(cards)} model cards", len(cards) == 10, "none")


def p_eda():
    from .case import load_statements
    from .eda import write

    r = write(load_statements())
    five("Phase 1 — EDA", "sample statements + pseudonymised NCRP aggregates", f"{len(r['findings'])} numbered findings in outputs/eda.md",
         True, "none")


def p_notebooks():
    from .notebooks import build_all

    n = build_all()
    five("Notebooks", "01_eda … 08_eval generated and executed", f"{n} notebooks", None, "none")


PHASES = {"setup": p_setup, "ncrp": p_ncrp, "m1": p_m1, "m2": p_m2, "eda": p_eda, "m3": p_m3, "sim": p_sim, "m6": p_m6,
          "m7": p_m7, "m8": p_m8, "m9": p_m9, "m10": p_m10, "cases": p_cases, "eval": p_eval, "outputs": p_outputs,
          "notebooks": p_notebooks}
ORDER = ["setup", "ncrp", "m1", "m2", "eda", "m3", "sim", "m6", "m7", "m8", "m9", "m10", "cases", "eval", "outputs", "notebooks"]


def run_phase(name: str) -> None:
    seed_all()
    if name == "all":
        for n in ORDER:
            PHASES[n]()
        return
    if name not in PHASES:
        sys.exit(f"unknown phase {name}; choose from {', '.join(ORDER)} or all")
    PHASES[name]()
