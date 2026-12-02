"""Draft information requests (blueprint Phase 12): bank, registrar, hosting, ISP (and telecom), each with the
exact identifiers, timestamp, time zone and port where relevant, filled from 07_request_templates/.
Drafts are for officer approval and are never sent by the engine."""
from __future__ import annotations

import re
from collections import defaultdict

from ..config import SAMPLE
from ..infra.correlate import events, ip_types

TPL = SAMPLE / "07_request_templates"
BANK_ORG = {"SBI": "State Bank of India", "HDFC": "HDFC Bank", "ICICI": "ICICI Bank", "AXIS": "Axis Bank",
            "KOTAK": "Kotak Mahindra Bank", "PNB": "Punjab National Bank", "BOB": "Bank of Baroda"}
IFSC_ORG = {"SBIN": "State Bank of India", "HDFC": "HDFC Bank", "ICIC": "ICICI Bank", "UTIB": "Axis Bank",
            "KKBK": "Kotak Mahindra Bank", "PUNB": "Punjab National Bank", "BARB": "Bank of Baroda"}


def _fill(name: str, **kw) -> str:
    p = TPL / name
    t = p.read_text(encoding="utf-8") if p.exists() else ""
    for k, v in kw.items():
        t = t.replace("{" + k + "}", str(v))
    return t


def request_suggestions(case_id: str, b: dict, trails: dict, risks: list[dict], infra: dict, corr: dict) -> list[dict]:
    out = []
    acc = b["accounts"].set_index("account_id")
    case_no = f"{case_id} / NCRP " + ", ".join(c["ack_no"] for c in b["complaints"])
    # banks: every account in the High band, with the traced UTRs through it
    edges_by_acct = defaultdict(list)
    for tr in trails["trails"]:
        for e in tr["edges"]:
            for side in ("from", "to"):
                a = e[side].get("account_id")
                if a:
                    edges_by_acct[a].append(e)
    for r in risks:
        if r["is_victim"] or r["final_band"] != "high":
            continue
        a = acc.loc[r["account_id"]]
        es = sorted({(e.get("utr") or "", e["ts_utc"], e["amount"]) for e in edges_by_acct[r["account_id"]] if e.get("utr")},
                    key=lambda x: x[1])
        table = "\n".join(f"| {u} | {t} (UTC) | Rs {amt:,.2f} |" for u, t, amt in es[:40])
        org = BANK_ORG.get(a["bank"], a["bank"])
        text = _fill("bank_request_TEMPLATE.md", org=org, case_no=case_no, account_no=a["number"], ifsc=a["ifsc"],
                     from_dt=a["period_from"], to_dt=a["period_to"], utr_table="| UTR | Time | Amount |\n|---|---|---|\n" + table)
        out.append({"target_type": "bank", "org": org, "identifiers": {"account_no": a["number"], "ifsc": a["ifsc"]},
                    "period": {"from": a["period_from"], "to": a["period_to"]},
                    "utr_table": [{"utr": u, "ts": t, "amount": amt} for u, t, amt in es[:40]],
                    "reason": r["band_reason"], "related_entity_ids": [r["account_id"]],
                    "draft": {"template": "bank_request_TEMPLATE.md", "text": text}})
    # banks for exits that left the case statements (e.g. the jeweller, external beneficiaries)
    ext = defaultdict(lambda: {"amount": 0.0, "utrs": []})
    for tr in trails["trails"]:
        for e in tr["edges"]:
            if e["to"].get("exit_type") in ("external_needs_bank_request", "gold_jeweller") and e["victim_amount"] >= 1000:
                key = e["to"].get("external")
                ext[key]["amount"] += e["victim_amount"]
                ext[key]["utrs"].append((e.get("utr"), e["ts_utc"], e["amount"]))
                ext[key]["type"] = e["to"]["exit_type"]
    txn = {t["utr_canonical"]: t for t in b["txns"].to_dict("records") if isinstance(t.get("utr_canonical"), str)}
    for name, v in sorted(ext.items(), key=lambda kv: -kv[1]["amount"])[:8]:
        ifsc = next((txn[u]["cp_ifsc"] for u, _, _ in v["utrs"] if u in txn and isinstance(txn[u].get("cp_ifsc"), str)), None)
        org = IFSC_ORG.get((ifsc or "")[:4], "the beneficiary bank (identify from UTR)")
        table = "\n".join(f"| {u} | {t} (UTC) | Rs {a:,.2f} |" for u, t, a in v["utrs"][:30] if u)
        text = _fill("bank_request_TEMPLATE.md", org=org, case_no=case_no, account_no=f"credited by the UTRs below (beneficiary '{name}')",
                     ifsc=ifsc or "unknown", from_dt="01-09-2026", to_dt="15-11-2026", utr_table="| UTR | Time | Amount |\n|---|---|---|\n" + table)
        out.append({"target_type": "bank", "org": org, "identifiers": {"beneficiary_name": name, "ifsc": ifsc or ""},
                    "utr_table": [{"utr": u, "ts": t, "amount": a} for u, t, a in v["utrs"][:30] if u],
                    "reason": f"{v['type'].replace('_', ' ')}: Rs {v['amount']:,.0f} of victim money left the case statements here",
                    "related_entity_ids": [], "draft": {"template": "bank_request_TEMPLATE.md", "text": text}})
    # registrars and hosting from the infrastructure graph
    g = infra["graph"]
    linked = {f["entity_ids"][0] for f in infra["findings"] if f["kind"] in ("pivot_domain", "origin_leak")} | set(infra["seeds"])
    by_reg = defaultdict(list)
    for eid in linked:
        e = g.entities.get(eid)
        if e and e["type"] == "domain" and e["attributes"].get("registrar"):
            by_reg[e["attributes"]["registrar"]].append(e["value"])
    for reg, doms in sorted(by_reg.items()):
        out.append({"target_type": "registrar", "org": reg, "identifiers": {"domains": ", ".join(sorted(doms))},
                    "reason": "registrant account, contacts, signup/login IPs with exact time and time zone, other domains in the account",
                    "related_entity_ids": [f"domain:{d}" for d in doms],
                    "draft": {"template": "registrar_request_TEMPLATE.md",
                              "text": _fill("registrar_request_TEMPLATE.md", org=reg, case_no=case_no, domains=", ".join(sorted(doms)))}})
    for eid, e in g.entities.items():
        if e["type"] == "ip" and e["attributes"].get("ip_type") == "Cloud / VPS":
            out.append({"target_type": "hosting", "org": e["attributes"].get("provider"),
                        "identifiers": {"ip": e["value"], "asn": e["attributes"].get("asn")},
                        "period": {"from": "2026-05-01", "to": "2026-11-20"},
                        "reason": e["attributes"].get("note") or "dedicated server in the fraud infrastructure (indicative)",
                        "related_entity_ids": [eid],
                        "draft": {"template": "hosting_request_TEMPLATE.md",
                                  "text": _fill("hosting_request_TEMPLATE.md", org=e["attributes"].get("provider"), case_no=case_no,
                                                ip=e["value"], asn=e["attributes"].get("asn"), from_dt="2026-05-01", to_dt="2026-11-20")}})
    # ISP: CGNAT events with a port but no subscriber record yet (port + exact UTC time are mandatory)
    types = ip_types()
    ev = events()
    isp = [x for x in ev if x["source"] == "isp_cgnat"]
    for x in ev:
        if x["source"] in ("hosting_panel", "bank_login") and types.get(x["ip"]) == "Mobile CGNAT pool" and x.get("port"):
            answered = any(i["port"] == x["port"] and abs((i["ts_utc"] - x["ts_utc"]).total_seconds()) <= 300 or
                           (i.get("window") and i["window"][0] <= x["ts_utc"] <= i["window"][1] and i["port"] == x["port"]) for i in isp)
            if answered:
                continue
            ts = x["ts_utc"].strftime("%Y-%m-%dT%H:%M:%SZ")
            out.append({"target_type": "isp", "org": "MobileCo India 4G (demo)", "identifiers": {"ip": x["ip"], "port": str(x["port"]),
                        "timestamp_utc": ts}, "reason": f"{x['source']} event '{x['what']}' — subscriber not yet identified",
                        "related_entity_ids": [f"ip:{x['ip']}"],
                        "draft": {"template": "isp_cgnat_request_TEMPLATE.md",
                                  "text": _fill("isp_cgnat_request_TEMPLATE.md", org="MobileCo India 4G (demo)", case_no=case_no,
                                                ip=x["ip"], port=x["port"], ts=ts, tz="UTC")}})
    # telecom: phones from complaints and the operator subscriber (no template supplied: same Sec 94 header)
    phones = {i["value"] for c in b["complaints"] for i in c["indicators"] if i["type"] == "phone"} | set(corr.get("operator_subscribers", []))
    for ph in sorted(phones):
        text = (f"To,\nThe Nodal Officer, telecom service provider of {ph}\n\nSub: Request for information in case FIR/Complaint No. "
                f"{case_no} (cyber-enabled financial fraud)\nRef: Notice under Section 94 BNSS, 2023\n\nPlease provide subscriber details "
                f"(CAF/KYC), activation date, IMEI history and point-of-sale for {ph}.\n\n(No telecom template was supplied; drafted "
                f"with the same header as 07_request_templates.)")
        out.append({"target_type": "telecom", "org": "telecom service provider", "identifiers": {"phone": ph},
                    "reason": "phone in the complaints / ISP-identified subscriber of the operator session",
                    "related_entity_ids": [f"phone:{ph}"], "draft": {"template": None, "text": text}})
    for r in out:
        r["status"] = "draft — for officer approval, never sent by the engine"
    return out
