"""Case orchestrator: M1 → M10 for one case, returning every contract object (WORK_SPLIT.md §6).

One path serves the API (/v1/case/{id}/analyze), the CLI, the reports and the evaluation, so what the
officer sees is exactly what was evaluated.
"""
from __future__ import annotations

import hashlib
import json
import re
import uuid
from collections import defaultdict
from datetime import datetime, timezone

from .case import case_bundle, load_statements, records
from .config import CONTRACT_VERSION, ENGINE_VERSION, MODELS
from .evidence import save_run
from .features.context import load_kyc
from .fusion import case_memory
from .fusion.fusion import fuse
from .graph.graph import case_ppr, case_roles
from .infra.correlate import correlate
from .infra.infra import analyze as infra_analyze
from .link.linker import link_case
from .models import anomaly, mule
from .models.case_rules import score_case_rules
from .trail.attribution import build_trails, reconcile_ncrp, roots_from_case


def model_versions() -> dict:
    out = {}
    for k, f in [("M1", "m1_column_mapper.joblib"), ("M2", "m2_crf.joblib"), ("M3", "m3_pair_scorer.joblib"),
                 ("M6", "m6_mule.joblib"), ("M7", "m7_isoforest.joblib"), ("M8", "m8_roles.joblib"),
                 ("M9", "m9_domain_risk.joblib"), ("M10", "m10_fusion.joblib")]:
        p = MODELS / f
        out[k] = (f"{k.lower()}-" + hashlib.sha256(p.read_bytes()).hexdigest()[:10]) if p.exists() else "missing"
    out["M4"] = "fifo-libr-1"
    out["M5"] = "rules-blueprint-11"
    return out


def envelope(result: dict, run_id: str | None = None, overrides: dict | None = None, warnings: list | None = None) -> dict:
    return {"contract_version": CONTRACT_VERSION, "engine_version": ENGINE_VERSION, "model_versions": model_versions(),
            "case_memory_version": case_memory.version(), "run_id": run_id or str(uuid.uuid4()),
            "overrides_applied": overrides or {}, "warnings": warnings or [], "result": result}


def run_case(case_id: str, overrides: dict | None = None, statements: dict | None = None, register_memory: bool = True,
             progress=None, files: list[dict] | None = None, run_id: str | None = None) -> dict:
    """files: the case's uploaded, analysis-ready files (app cases); None = the demo manifest in case.CASES.
    register_memory=False is the app's dry run (previews): case memory is not touched and no alert is raised."""
    if files is not None:
        from . import runctx
        from .case import files_bundle, files_replies, files_statements

        with runctx.replies(files_replies(files)):
            st = files_statements(files, overrides, progress)
            return _run(case_id, overrides or {}, files_bundle(case_id, files, st), register_memory, progress, run_id)
    overrides = overrides or {}
    statements = statements or load_statements()
    if overrides.get("column_map") or overrides.get("row_exclusions") or overrides.get("cell_corrections"):
        statements = _reingest(statements, overrides)
    return _run(case_id, overrides, case_bundle(case_id, statements), register_memory, progress, run_id)


def _run(case_id: str, overrides: dict, b: dict, register_memory: bool, progress, run_id: str | None) -> dict:
    P = progress or (lambda *_: None)
    P({"stage": "link"})
    link = link_case(b["txns"], b["accounts"], overrides)
    P({"stage": "trail"})
    roots = roots_from_case(b["complaints"], b["ncrp"], b["txns"])
    trails = build_trails(case_id, b["txns"], b["accounts"], link["edges"], roots, b["complaints"])
    recon = reconcile_ncrp(trails, b["ncrp"], b["complaints"])
    P({"stage": "infra"})
    kyc = load_kyc()
    inds = [i for c in b["complaints"] for i in c["indicators"]]
    infra = infra_analyze(inds)
    corr = correlate(kyc)
    lawful_accounts = {a for a in b["accounts"]["account_id"]
                       if re.sub(r"\D", "", a.split(":")[1]).lstrip("0") in corr["lawful_fact_accounts"]}
    P({"stage": "risk"})
    rules = score_case_rules(b, link, trails, kyc, lawful_accounts, overrides.get("indicator_params"))
    ppr = case_ppr(link["edges"], trails, b["txns"])
    roles = case_roles(link["edges"], b["txns"])
    # case memory first (Rec feeds fusion)
    ents = case_memory.case_entities(case_id, b, link, trails, infra)
    mem = case_memory.register_case(case_id, ents) if register_memory else {"new_alerts": []}
    con = case_memory.connect()
    acct_rec = {}
    for e in ents:
        if e["type"] == "account" and e.get("display"):
            acct_rec[e["display"]] = case_memory.recurrence(case_memory.entity_key("account", e["value"]), con)[0]
    con.close()
    risks = []
    for aid, v in rules.items():
        f, ctx = v["features"], v["context"]
        ml = mule.predict(f, {i["id"]: i["evidence_txn_ids"] for i in v["indicators"]})
        an = anomaly.score(f)
        fz = fuse(v["rules"]["R_prime"], ml["p_mule"] if ml else None, an["z"] if an else None, ppr.get(aid),
                  f["taint_share"], acct_rec.get(aid, 0.0), is_victim=ctx["is_victim"])
        top = sorted(v["indicators"], key=lambda i: -i["weight"] * i["score"])[:3]
        reason = ("complainant (victim) account — kept out of mule banding" if ctx["is_victim"] else
                  f"{fz['band_source']}: P = {fz['p']}; strongest indicators: " +
                  "; ".join(f"{i['label']} ({i['score']:.2f})" for i in top if i["score"] > 0))
        risks.append({
            "account_id": aid, "holder": ctx["holder"], "is_victim": ctx["is_victim"],
            "indicators": v["indicators"], "legitimacy": {"L": v["rules"]["L"], "components": {
                k: round(f[k], 4) for k in ("coverage", "business_hours_share", "retention", "cp_tenure")}},
            "rule_score": v["rules"]["R_prime"], "rule_band": v["rules"]["rule_band"], "rule_detail": v["rules"],
            "ml": ml, "anomaly": an,
            "graph": {"ppr": round(ppr.get(aid, 0.0), 4), "ppr_z": None, "roles": roles.get(aid)} if ppr else None,
            "taint_share": round(f["taint_share"], 4), "recurrence": round(acct_rec.get(aid, 0.0), 4),
            "fused": {"p": fz["p"], "terms": fz["terms"]}, "final_band": fz["final_band"], "band_source": fz["band_source"],
            "band_reason": reason, "victim_hop": ctx["hop"],
            "lawful_fact": ctx["lawful_fact"], "kyc": ctx.get("kyc"),
        })
    risks.sort(key=lambda r: -(r["fused"]["p"] or -1))
    P({"stage": "sleepers"})
    rows_by = defaultdict(list)
    for r in records(b["txns"].sort_values(["account_id", "posting_order"])):
        rows_by[r["account_id"]].append(r)
    cps = defaultdict(set)
    for e in link["edges"]:
        cps[e["from_account"]].add(e["to_account"])
        cps[e["to_account"]].add(e["from_account"])
    victims = {r["account_id"] for r in risks if r["is_victim"]}
    pf = min((c["period_from"] for c in (x["context"] for x in rules.values()) if c["period_from"]), default=None)
    sleepers = anomaly.sleeper_clusters(rows_by, pf, cps, exclude=victims)
    from .report.requests import request_suggestions

    reqs = request_suggestions(case_id, b, trails, risks, infra, corr)
    g = infra["graph"]
    result = {
        "case": case_id,
        "statements": [s["statement"] for s in b["statements"].values()],
        "column_mappings": [s["column_mapping"] for s in b["statements"].values()],
        "balance_checks": [s["balance_check"] for s in b["statements"].values()],
        "mapping_reviews": [s["mapping_review"] for s in b["statements"].values() if s["mapping_review"]],
        "complaints": [{k: v for k, v in c.items()} for c in b["complaints"]],
        "trail_edges": [e for e in link["edges"]],
        "trails": [{k: v for k, v in t.items()} for t in trails["trails"]],
        "ncrp_reconciliation": recon,
        "account_risks": risks,
        "sleeper_clusters": sleepers,
        "entities": list(g.entities.values()), "relations": g.relations, "infra_findings": infra["findings"],
        "infra_links": infra["links"],
        "correlations": corr["correlations"], "operator_subscribers": corr["operator_subscribers"],
        "request_suggestions": reqs,
        "crosscase_alerts": mem.get("new_alerts", []),
        "case_entities_registered": len(ents),
        "linking": {"tau": link["tau"], "block_window_hours": link["block_window_hours"], "vpa_aliases": link["aliases"]["vpa"]},
        "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    env = envelope(result, run_id, overrides=overrides)
    from .schema import validate_case

    validate_case(env)                          # every contract object is schema-valid before it leaves
    # dry runs are kept apart so the GET endpoints and reports keep reading the last real run
    save_run(env["run_id"], case_id, "analyze" if register_memory else "analyze_dry", env["model_versions"], overrides,
             _slim(result))
    return env


def _slim(result: dict) -> dict:
    """What the engine store keeps per run (enough for the GET endpoints and reports)."""
    keep = ["case", "trails", "account_risks", "sleeper_clusters", "infra_findings", "correlations", "request_suggestions",
            "crosscase_alerts", "statements", "balance_checks", "ncrp_reconciliation", "entities", "relations", "trail_edges",
            "generated_utc"]
    return {k: result[k] for k in keep}


def _reingest(statements: dict, overrides: dict) -> dict:
    from .case import ST, ingest_statement_file

    out = dict(statements)
    touched = set(overrides.get("column_map", {}) or {})
    for key in ("row_exclusions", "cell_corrections"):
        for x in overrides.get(key, []) or []:
            touched.add(x["txn_id"].split(":")[0])
    for fname, r in statements.items():
        if r["statement"]["statement_id"] in touched:
            out[fname] = ingest_statement_file(ST / fname, overrides=overrides)
    return out
