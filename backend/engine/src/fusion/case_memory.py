"""M10 case memory (blueprint §4, Phase 10): exact-match entity index, role-weighted recurrence, exclusion
list, silent cross-case alerts. Entities are stored as HMAC pseudonyms (privacy guardrail); the display
value is returned to the app only for the case that owns it.

Rec(e) = Σ_{c ∈ cases(e)} w_role(e, c) / log2(2 + deg(e)),  deg(e) = fan-out(e) / degree_norm (measured NCRP p99 = 12)
Alert when an entity sits in ≥ 2 cases with Rec ≥ 1.0. Payment aggregators, CDNs, shared hosts, VPN/Tor
exits, CGNAT pools and public resolvers are on the exclusion list.
"""
from __future__ import annotations

import json
import math
import sqlite3
from datetime import datetime, timezone

from ..config import CFG
from ..evidence import connect
from ..privacy import pseudo

F = CFG["fusion"]
RW = F["role_weights"]
DEG_NORM = float(F["degree_norm"])
INTERMEDIARY_KINDS = {"cdn", "shared_hosting", "cgnat", "vpn", "tor", "payment_aggregator", "public_resolver"}


def entity_key(etype: str, value: str) -> str:
    kind = {"account": "acct", "phone": "phone", "utr": "utr"}.get(etype, "id")
    return f"{etype}:{pseudo(value, kind)}"


def rec_value(rows: list[tuple]) -> float:
    """rows: (case_id, role_weight, fanout) for one entity."""
    if not rows:
        return 0.0
    per_case = {}
    fan = 0
    for case, w, fo in rows:
        per_case[case] = max(per_case.get(case, 0.0), float(w))
        fan = max(fan, int(fo or 0))
    deg = fan / DEG_NORM
    return sum(per_case.values()) / math.log2(2 + deg)


def register_case(case_id: str, entities: list[dict], con: sqlite3.Connection | None = None) -> dict:
    """entities: [{type, value, role, fanout, display?, intermediary_kind?}]. Re-registering a case replaces it."""
    own = con is None
    con = con or connect()
    con.execute("DELETE FROM entity_index WHERE case_id=?", (case_id,))
    for e in entities:
        key = entity_key(e["type"], e["value"])
        if e.get("intermediary_kind") in INTERMEDIARY_KINDS:
            con.execute("INSERT OR REPLACE INTO exclusions VALUES (?,?)", (key, e["intermediary_kind"]))
            continue
        w = float(RW.get(e["role"], 0.5))
        con.execute("INSERT OR REPLACE INTO entity_index VALUES (?,?,?,?,?,?)",
                    (key, e["type"], case_id, e["role"], w, int(e.get("fanout") or 0)))
    con.commit()
    alerts = refresh_alerts(con, case_id)
    # app integration: a display string for the shared entity, so the app never has to un-hash an alert
    shown = {entity_key(e["type"], e["value"]): e.get("display") or e["value"] for e in entities}
    for a in alerts:
        a.setdefault("entity_display", shown.get(a["entity_id"]))
    version = bump_version(con)
    if own:
        con.close()
    return {"case_id": case_id, "registered": len(entities), "new_alerts": alerts, "case_memory_version": version}


def bump_version(con) -> str:
    n = con.execute("SELECT COUNT(*) FROM entity_index").fetchone()[0]
    v = f"cm-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S')}-{n}"
    con.execute("INSERT OR REPLACE INTO meta VALUES ('case_memory_version', ?)", (v,))
    con.commit()
    return v


def version(con=None) -> str:
    own = con is None
    con = con or connect()
    r = con.execute("SELECT v FROM meta WHERE k='case_memory_version'").fetchone()
    if own:
        con.close()
    return r[0] if r else "cm-empty"


def recurrence(entity_key_: str, con) -> tuple[float, list]:
    rows = con.execute("SELECT case_id, role_weight, fanout FROM entity_index WHERE entity_key=?", (entity_key_,)).fetchall()
    return rec_value(rows), rows


def refresh_alerts(con, trigger_case: str | None = None) -> list[dict]:
    excl = {r[0] for r in con.execute("SELECT entity_key FROM exclusions")}
    out = []
    keys = con.execute("SELECT entity_key, entity_type, COUNT(DISTINCT case_id) FROM entity_index GROUP BY entity_key, entity_type "
                       "HAVING COUNT(DISTINCT case_id) >= ?", (int(F["alert_min_cases"]),)).fetchall()
    for key, etype, n in keys:
        if key in excl:
            continue
        rec, rows = recurrence(key, con)
        if rec < float(F["alert_min_rec"]):
            continue
        cases = sorted({r[0] for r in rows})
        aid = f"alert:{key}"
        exists = con.execute("SELECT 1 FROM alerts WHERE alert_id=?", (aid,)).fetchone()
        roles = con.execute("SELECT case_id, role, role_weight FROM entity_index WHERE entity_key=?", (key,)).fetchall()
        payload = [{"case": c, "role": r, "role_weight": w} for c, r, w in roles]
        con.execute("INSERT OR REPLACE INTO alerts VALUES (?,?,?,?,?,?)",
                    (aid, key, etype, json.dumps(payload), rec, datetime.now(timezone.utc).isoformat()))
        if not exists:
            out.append({"alert_id": aid, "entity_id": key, "entity_type": etype, "cases": payload,
                        "recurrence": round(rec, 3), "trigger_case": trigger_case})
    con.commit()
    return out


def list_alerts(since: str | None = None) -> list[dict]:
    con = connect()
    q = "SELECT alert_id, entity_key, entity_type, cases, recurrence, created_utc FROM alerts"
    rows = con.execute(q + (" WHERE created_utc >= ?" if since else ""), (since,) if since else ()).fetchall()
    con.close()
    return [{"alert_id": a, "entity_id": k, "entity_type": t, "cases": json.loads(c), "recurrence": round(r, 3),
             "created_utc": ts} for a, k, t, c, r, ts in rows]


def case_entities(case_id: str, bundle: dict, link: dict, trails: dict, infra: dict | None = None) -> list[dict]:
    """Entities a case contributes, with the role each played (from the trails and the infrastructure graph)."""
    from collections import defaultdict

    hop = defaultdict(lambda: 99)
    exit_acct = set()
    for tr in trails["trails"]:
        for e in tr["edges"]:
            a = e["to"].get("account_id")
            if a:
                hop[a] = min(hop[a], e["hop_level"])
            if e["to"].get("exit_type") and e["from"].get("account_id"):
                exit_acct.add(e["from"]["account_id"])
    fan = defaultdict(set)
    T = bundle["txns"]
    for r in T[T["direction"] == "DR"].itertuples():
        k = r.cp_vpa if isinstance(r.cp_vpa, str) else (r.cp_name if isinstance(r.cp_name, str) else None)
        if k:
            fan[r.account_id].add(k)
    victims = {str(c.get("victim_account")).lstrip("0") for c in bundle["complaints"]}
    ents = []
    for a in bundle["accounts"].itertuples():
        digits = "".join(ch for ch in str(a.number) if ch.isdigit()).lstrip("0")
        if digits in victims or hop[a.account_id] > 3:
            continue
        h = hop[a.account_id]
        role = "l1_beneficiary" if h == 1 else ("exit" if a.account_id in exit_acct and h >= 3 else ("l2" if h == 2 else "l3"))
        ents.append({"type": "account", "value": digits, "role": role, "fanout": len(fan[a.account_id]),
                     "display": a.account_id})
    for c in bundle["complaints"]:
        for i in c.get("indicators", []):
            if i["type"] in ("phone", "vpa"):
                ents.append({"type": i["type"], "value": i["value"], "role": "phone" if i["type"] == "phone" else "upi", "fanout": 0})
    if infra:
        from ..infra.infra import domain_family

        g = infra["graph"]
        # a case's own domains: those its complaints name (app cases, ids like case_…), plus the snapshot's
        # case_indicators.csv rows labelled with this case id (demo cases CASE-A / CASE-B)
        named = {str(i["value"]).lower() for c in bundle["complaints"] for i in c.get("indicators", []) if i["type"] == "domain"}
        case_domains = {eid for eid, e in g.entities.items() if e["type"] == "domain"
                        and (e["attributes"].get("case") == case_id or str(e["value"]).lower() in named)}
        # a case owns its complaint domains plus unclaimed pivot domains linked to them (L ≥ 0.5);
        # it never registers another case's complaint domains, so cross-case hits stay independent
        linked = set(case_domains)
        for l in infra["links"]:
            ends = {l["from"], l["to"]}
            if l["score"] >= 0.5 and ends & case_domains:
                for x in ends - case_domains:
                    if not g.entities[x]["attributes"].get("case"):
                        linked.add(x)
        fam = {x for d in linked for x in domain_family(g, d)}
        ips = {r["to"] for r in g.relations if r["type"] == "resolves_to" and r["from"] in fam}
        for ip in ips:
            e = g.entities[ip]
            ents.append({"type": "ip", "value": e["value"], "role": "shared_hosting" if e["is_intermediary"] else "dedicated_ip",
                         "intermediary_kind": e.get("intermediary_kind"), "fanout": 0})
        for r in g.relations:
            if r["type"] == "same_hosting_customer" and r["from"] in ips:
                ents.append({"type": "hosting_customer", "value": g.entities[r["to"]]["value"], "role": "dedicated_ip", "fanout": 0})
        for d in linked:
            ents.append({"type": "domain", "value": g.entities[d]["value"], "role": "dedicated_ip", "fanout": 0})
    # dedupe (type, value) keeping the strongest role
    best = {}
    for e in ents:
        k = (e["type"], str(e["value"]).lower())
        if k not in best or RW.get(e["role"], 0) > RW.get(best[k]["role"], 0):
            best[k] = e
    return list(best.values())
