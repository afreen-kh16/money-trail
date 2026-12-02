"""Case context for account features: victim hop and taint share (M4), KYC dates (lawful replies),
complainant (victim) accounts, and counterparties shared with flagged accounts (two-pass)."""
from __future__ import annotations

import csv
import io
import re
from collections import defaultdict
from datetime import date, datetime

import pandas as pd

from ..case import records
from ..normalize.values import parse_datetime


def load_kyc(path=None) -> dict[str, dict]:
    """Bank KYC lawful reply → {account digits: {kyc_open, dormant_since, mobile, ...}}.
    Every value from this file is labelled 'obtained via legal process (simulated)'."""
    from ..runctx import lawful

    out = {}
    paths = [path] if path else lawful("bank_kyc")
    for r in (r for p in paths if p.exists() for r in csv.DictReader(io.StringIO(p.read_text(encoding="utf-8-sig")))):
        acct = re.sub(r"\D", "", r.get("account", "")).lstrip("0")
        opened = parse_datetime(r.get("account_opened"))[0]
        m = re.search(r"dormant since (\d{4})-(\d{2})", r.get("note", ""), re.I)
        out[acct] = {"kyc_open": opened.date() if opened else None,
                     "dormant_since": date(int(m.group(1)), int(m.group(2)), 1) if m else None,
                     "mobile": r.get("registered_mobile"), "email": r.get("email"), "holder": r.get("holder"),
                     "kyc_mode": r.get("kyc_mode"), "note": r.get("note"),
                     "label": "obtained via legal process (simulated)"}
    return out


def account_context(bundle: dict, trails: dict, kyc: dict, lawful_facts: set | None = None) -> dict[str, dict]:
    txns, accts = bundle["txns"], bundle["accounts"]
    victims = {re.sub(r"\D", "", c.get("victim_account") or "").lstrip("0") for c in bundle["complaints"]}
    hop: dict[str, int] = {}
    root_txn = defaultdict(list)
    for tr in trails["trails"]:
        for e in tr["edges"]:
            a = e["to"].get("account_id")
            if a:
                hop[a] = min(hop.get(a, 99), e["hop_level"])
                if e["edge_id"].startswith("root_"):
                    root_txn[a].append(e["credit_txn_id"])
    att = trails["attribution"]
    tainted_in = defaultdict(float)
    by_id = {r["txn_id"]: r for r in records(txns)}
    for k, f in att["debit_taint_fifo"].items():
        e = att["edge_by_debit"].get(k)
        if e:
            tainted_in[e["to_account"]] += sum(f.values())      # complaint victims and other NCRP victims alike
    roots = trails.get("roots", {})
    for t in by_id.values():
        if t["direction"] == "CR" and t.get("utr_canonical") in roots:
            tainted_in[t["account_id"]] += float(t["amount"])
    out = {}
    for a in accts.itertuples():
        digits = re.sub(r"\D", "", str(a.number)).lstrip("0")
        k = kyc.get(digits, {})
        rows = txns[txns["account_id"] == a.account_id]
        sum_cr = float(rows.loc[rows["direction"] == "CR", "amount"].sum())
        pf = parse_datetime(a.period_from)[0]
        pt = parse_datetime(a.period_to)[0]
        out[a.account_id] = {
            "hop": hop.get(a.account_id) if hop.get(a.account_id, 99) <= 3 else None,
            "taint_share": min(1.0, tainted_in[a.account_id] / sum_cr) if sum_cr else 0.0,
            "kyc_open": k.get("kyc_open"), "dormant_since": k.get("dormant_since"),
            "is_victim": digits in victims, "lawful_fact": a.account_id in (lawful_facts or set()),
            "period_from": pf.date() if pf else None, "period_to": pt.date() if pt else None,
            "root_txn_ids": root_txn.get(a.account_id, []), "holder": a.holder, "kyc": k or None,
        }
    return out


def neighbours(edges: list[dict]) -> dict[str, set]:
    nb = defaultdict(set)
    for e in edges:
        if e["status"] == "fact":
            nb[e["from_account"]].add(e["to_account"])
            nb[e["to_account"]].add(e["from_account"])
    return nb
