"""M9 infrastructure intelligence (blueprint §3–4, Phase 9). Offline snapshots only: no lookups, no probing.

- Parse RDAP, DNS, passive DNS, CT, subdomains and IP intel into entities and relations with validity
  windows and source references (file SHA-256 + line).
- Specificity-weighted link scorer: L(i,j) = 1 − Π_{a∈S_ij} (1 − b_type(a) / log2(2 + n_a)), n_a = unrelated
  domains on artifact a, so a crowded CDN / shared host / CGNAT pool adds almost nothing.
- Origin-leak detector: a subdomain, MX or SPF IP outside the CDN's ASN, passive DNS before the CDN date,
  or CT SANs naming admin./pay. hosts.
- Pivot: domains in no complaint that link to complaint domains.
- Domain-risk logistic model over ~12 readable features (coefficients a court can read).
Geolocation, VPN, Tor and hosting attribution are labelled indicative.
"""
from __future__ import annotations

import csv
import io
import ipaddress
import json
import math
import re
from collections import Counter, defaultdict
from datetime import datetime
from itertools import combinations
from pathlib import Path

import joblib
import numpy as np

from ..config import CFG, MODELS, SAMPLE, SEED
from ..evidence import sha256_file

INF = SAMPLE / "05_infrastructure"
LAW = SAMPLE / "06_lawful_responses_SIMULATED"
W = CFG["infra"]["base_weights"]
CROWDED = {"CDN / reverse proxy": 1000, "Shared hosting": 500, "Commercial VPN exit": 5000, "Tor exit": 10000,
           "Mobile CGNAT pool": 10000}
LEGAL = "obtained via legal process (simulated)"


def _rows(p: Path) -> list[tuple[int, dict]]:
    txt = p.read_text(encoding="utf-8-sig")
    return [(i + 2, r) for i, r in enumerate(csv.DictReader(io.StringIO(txt)))]


def _prov(p: Path, line: int | None = None) -> dict:
    return {"file_sha256": sha256_file(p), "file_name": p.name, "page": None, "line": line}


class Graph:
    def __init__(self):
        self.entities: dict[str, dict] = {}
        self.relations: list[dict] = []

    def ent(self, typ: str, value: str, prov: dict | None = None, **attrs) -> str:
        v = value.strip().lower() if typ in ("domain", "subdomain", "email", "nameserver", "vpa") else value.strip()
        eid = f"{typ}:{v}"
        e = self.entities.setdefault(eid, {"entity_id": eid, "type": typ, "value": v, "display": value.strip(),
                                           "attributes": {}, "is_intermediary": False, "indicative": False, "sources": []})
        e["attributes"].update({k: x for k, x in attrs.items() if x not in (None, "")})
        if prov and prov not in e["sources"]:
            e["sources"].append(prov)
        return eid

    def rel(self, a: str, b: str, typ: str, prov: dict, status: str = "fact", valid_from=None, valid_to=None,
            confidence: float = 1.0, note: str | None = None) -> None:
        rid = f"r{len(self.relations)}"
        self.relations.append({"relation_id": rid, "from": a, "to": b, "type": typ, "status": status,
                               "confidence": round(confidence, 4), "valid_from": valid_from, "valid_to": valid_to,
                               "evidence": [prov], "note": note})


def build_graph(complaint_indicators: list[dict] | None = None) -> Graph:
    g = Graph()
    # IP intel
    ipinfo = {}
    for line, r in _rows(INF / "ip_intel.csv"):
        p = _prov(INF / "ip_intel.csv", line)
        typ = r["type"]
        inter = {"CDN / reverse proxy": "cdn", "Shared hosting": "shared_hosting", "Commercial VPN exit": "vpn",
                 "Tor exit": "tor", "Mobile CGNAT pool": "cgnat"}.get(typ)
        eid = g.ent("ip", r["ip"], p, asn=r["asn"], as_name=r["as_name"], provider=r["org"], ip_type=typ,
                    country=r["country"], region=r["region"], reverse_dns=r["reverse_dns"], version=r["version"], note=r["note"])
        g.entities[eid]["is_intermediary"] = inter is not None
        g.entities[eid]["intermediary_kind"] = inter
        g.entities[eid]["indicative"] = True       # geolocation / hosting attribution is indicative only
        asn = g.ent("asn", f"AS{r['asn']}", p, name=r["as_name"])
        g.rel(eid, asn, "announced_by", p)
        ipinfo[r["ip"]] = r
    # RDAP
    for p in sorted((INF / "whois_rdap").glob("*.json")):
        d = json.loads(p.read_text(encoding="utf-8"))
        pv = _prov(p)
        ev = {e["eventAction"]: e["eventDate"] for e in d.get("events", [])}
        reg = next((x for x in d.get("entities", []) if "registrar" in x.get("roles", [])), None)
        regn = next((x for x in d.get("entities", []) if "registrant" in x.get("roles", [])), None)
        regname = reg["vcardArray"][1][0][3] if reg else None
        redacted = bool(regn and "REDACTED" in json.dumps(regn).upper())
        dom = g.ent("domain", d["ldhName"], pv, created=ev.get("registration"), expires=ev.get("expiration"),
                    registrar=regname, registrant_redacted=redacted)
        if regname:
            g.rel(dom, g.ent("registrar", regname, pv), "registered_with", pv)
        for ns in d.get("nameservers", []):
            g.rel(dom, g.ent("nameserver", ns["ldhName"], pv), "same_ns", pv)
    # current DNS
    p = INF / "dns_current_snapshot.json"
    dns = json.loads(p.read_text())
    pv = _prov(p)
    snap = dns.get("snapshot_utc")
    for name, recs in dns["records"].items():
        typ = "subdomain" if name.count(".") > 1 and not name.endswith((".co.in",)) else "domain"
        nid = g.ent(typ, name, pv)
        for a in recs.get("A", []) + recs.get("AAAA", []):
            g.rel(nid, g.ent("ip", a, pv), "resolves_to", pv, valid_from=snap, valid_to=snap)
        for mx in recs.get("MX", []):
            g.rel(g.ent("subdomain", mx, pv), nid, "mail_server_for", pv)
        for t in recs.get("TXT", []):
            for ip in re.findall(r"ip4:([\d.]+)", t):
                g.rel(g.ent("ip", ip, pv), nid, "spf_sender_for", pv)
        for c in recs.get("CNAME", []):
            g.rel(nid, g.ent("subdomain", c, pv), "cname_to", pv)
        for ns in recs.get("NS", []):
            g.rel(nid, g.ent("nameserver", ns, pv), "same_ns", pv)
    # passive DNS
    for line, r in _rows(INF / "passive_dns_history.csv"):
        pv = _prov(INF / "passive_dns_history.csv", line)
        typ = "subdomain" if r["name"].count(".") > 1 else "domain"
        g.rel(g.ent(typ, r["name"], pv), g.ent("ip", r["value"], pv), "resolves_to", pv,
              valid_from=r["first_seen"], valid_to=r["last_seen"], note=r.get("note"))
    # CT
    for line, r in _rows(INF / "ct_log_certificates.csv"):
        pv = _prov(INF / "ct_log_certificates.csv", line)
        cert = g.ent("certificate", r["crtsh_id"], pv, issuer=r["issuer"], logged_at=r["logged_at"], common_name=r["common_name"])
        for san in r["san_names"].split(";"):
            san = san.strip()
            typ = "subdomain" if san.count(".") > 1 else "domain"
            g.rel(g.ent(typ, san, pv), cert, "same_certificate", pv, valid_from=r["logged_at"])
    # subdomains
    for line, r in _rows(INF / "subdomains_discovered.csv"):
        pv = _prov(INF / "subdomains_discovered.csv", line)
        sub = g.ent("subdomain", f"{r['subdomain']}.{r['domain']}", pv, note=r["note"])
        g.rel(sub, g.ent("domain", r["domain"], pv), "subdomain_of", pv)
        g.rel(sub, g.ent("ip", r["resolves_to"], pv), "resolves_to", pv, note=r["note"])
    # case indicators
    for line, r in _rows(INF / "case_indicators.csv"):
        pv = _prov(INF / "case_indicators.csv", line)
        typ = {"upi": "vpa"}.get(r["type"], r["type"])
        e = g.ent(typ, r["indicator"], pv, case=r["case"], source=r["source"])
        g.entities[e]["attributes"]["in_complaint"] = True
    for ind in complaint_indicators or []:
        if ind["type"] in ("domain", "phone", "vpa"):
            e = g.ent(ind["type"], ind["value"], ind.get("provenance"))
            g.entities[e]["attributes"]["in_complaint"] = True
    lawful_replies(g)
    return g


def lawful_replies(g: Graph) -> None:
    """Registrar and hosting replies (text) → registrant/customer entities. Labelled as legal-process data."""
    from ..runctx import lawful

    for p in lawful("registrar"):
        t = p.read_text(encoding="utf-8")
        pv = {**_prov(p), "label": LEGAL}
        acct = re.search(r"Account ID:\s*(\S+)", t)
        aid = g.ent("registrar_account", acct.group(1) if acct else "registrar-account", pv)
        em = re.search(r"Registrant email:\s*(\S+)", t)
        ph = re.search(r"Registrant phone:\s*([+\d.]+)", t)
        if em:
            g.rel(aid, g.ent("email", em.group(1), pv), "registrant_contact", pv)
        if ph:
            g.rel(aid, g.ent("phone", "+" + re.sub(r"\D", "", ph.group(1)), pv), "registrant_contact", pv)
        dl = re.search(r"Domains in this account:\s*(.+)", t)
        for d in (dl.group(1).split(",") if dl else []):
            g.rel(g.ent("domain", d.strip(), pv), aid, "registered_in_account", pv)
        for m in re.finditer(r"(Signup|Last login):\s*(\S+)\s+from\s+([\d.:a-f]+)", t, re.I):
            g.rel(aid, g.ent("ip", m.group(3), pv), "logged_in_from", pv, valid_from=m.group(2), note=m.group(1))
    for p in lawful("hosting"):
        t = p.read_text(encoding="utf-8")
        pv = {**_prov(p), "label": LEGAL}
        cm = re.search(r"Customer:\s*(\S+)", t)
        cid = g.ent("hosting_customer", cm.group(1) if cm else "hosting-customer", pv)
        em = re.search(r"email:\s*(\S+)", t)
        ph = re.search(r"phone:\s*(\+?\d+)", t)
        if em:
            g.rel(cid, g.ent("email", em.group(1), pv), "registrant_contact", pv)
        if ph:
            g.rel(cid, g.ent("phone", ph.group(1), pv), "registrant_contact", pv)
        for ip in re.findall(r"(?:VPS|mail)\s+([\d.]+)", t):
            g.rel(g.ent("ip", ip, pv), cid, "same_hosting_customer", pv)


# ------------------------------------------------------------------ link scorer
def artifacts_of(g: Graph, eid: str) -> list[tuple[str, str, float]]:
    """(artifact entity, artifact type key, n_a crowding) shared-able artifacts of one domain/subdomain."""
    out = []
    ips_cust = {r["from"]: r["to"] for r in g.relations if r["type"] == "same_hosting_customer"}
    for r in g.relations:
        if r["from"] != eid and r["to"] != eid:
            continue
        other = r["to"] if r["from"] == eid else r["from"]
        o = g.entities[other]
        if r["type"] == "same_certificate":
            out.append((other, "cert_san", 1))
        elif r["type"] == "registered_in_account":
            out.append((other, "registrant_contact", 1))
        elif r["type"] in ("registered_with", "same_ns"):
            out.append((other, "registrar_or_ns", 50))
        elif r["type"] == "resolves_to" and o["type"] == "ip":
            kind = o["attributes"].get("ip_type", "")
            if kind in CROWDED:
                out.append((other, "tor" if kind == "Tor exit" else "shared_host_cdn_vpn", CROWDED[kind]))
            else:
                out.append((other, "dedicated_vps_ip", 1))
                if other in ips_cust:
                    out.append((ips_cust[other], "hosting_customer", 1))
                net = ".".join(o["value"].split(".")[:3]) if "." in o["value"] else None
                if net:
                    out.append((f"net24:{net}", "origin_net", 2))      # only counts against a mail/SPF IP
        elif r["type"] in ("spf_sender_for", "mail_server_for"):
            ip = other if o["type"] == "ip" else None
            if ip and "." in g.entities[ip]["value"]:
                out.append((f"net24:{'.'.join(g.entities[ip]['value'].split('.')[:3])}", "mail_net", 2))
    return out


def domain_family(g: Graph, eid: str) -> list[str]:
    """A domain plus its subdomains (admin./pay./panel. of the same registrable domain)."""
    base = g.entities[eid]["value"]
    return [x for x, e in g.entities.items() if e["type"] in ("domain", "subdomain") and
            (e["value"] == base or e["value"].endswith("." + base))]


def link_score(g: Graph, a: str, b: str) -> tuple[float, list[dict]]:
    A = {(x, t): n for f in domain_family(g, a) for x, t, n in artifacts_of(g, f)}
    B = {(x, t): n for f in domain_family(g, b) for x, t, n in artifacts_of(g, f)}
    shared = {k for k in set(A) & set(B) if k[1] not in ("origin_net", "mail_net")}
    # SPF/MX IP in the origin's /24: one side's mail network equals the other side's origin network
    for (x, t), n in list(A.items()):
        if t in ("origin_net", "mail_net"):
            other = "mail_net" if t == "origin_net" else "origin_net"
            if (x, other) in B:
                A[(x, "spf_mx_slash24")] = B[(x, "spf_mx_slash24")] = n
                shared.add((x, "spf_mx_slash24"))
    prod, parts = 1.0, []
    best = {}
    for x, t in shared:
        w = float(W[t]) / math.log2(2 + max(A[(x, t)], B[(x, t)]))
        if w > best.get(x, (0, None))[0]:
            best[x] = (w, t)
    for x, (w, t) in best.items():
        prod *= 1 - w
        parts.append({"artifact": x, "type": t, "weight": round(w, 4)})
    return 1 - prod, sorted(parts, key=lambda p: -p["weight"])


# ------------------------------------------------------------------ findings
def origin_leaks(g: Graph) -> list[dict]:
    out = []
    for eid, e in g.entities.items():
        if e["type"] != "domain":
            continue
        cur = [r["to"] for r in g.relations if r["from"] == eid and r["type"] == "resolves_to" and r["valid_from"] == r["valid_to"] and r["valid_from"]]
        cdn = [ip for ip in cur if g.entities[ip]["attributes"].get("ip_type") == "CDN / reverse proxy"]
        if not cdn:
            continue
        cdn_asn = {g.entities[ip]["attributes"].get("asn") for ip in cdn}
        cdn_since = min((r["valid_from"] for r in g.relations if r["from"] == eid and r["type"] == "resolves_to"
                         and r["to"] in cdn and r["valid_from"] and len(r["valid_from"]) == 10), default=None)
        cands = defaultdict(list)
        for sub in domain_family(g, eid):
            for r in g.relations:
                if r["from"] == sub and r["type"] == "resolves_to" and g.entities[r["to"]]["type"] == "ip":
                    ip = g.entities[r["to"]]
                    if ip["attributes"].get("asn") not in cdn_asn and ip["attributes"].get("ip_type") not in CROWDED:
                        if sub != eid:
                            cands[r["to"]].append(f"{g.entities[sub]['value']} resolves outside the CDN ({r.get('note') or 'subdomain'})")
                        elif cdn_since and r["valid_to"] and r["valid_to"] < cdn_since:
                            cands[r["to"]].append(f"passive DNS {r['valid_from']}–{r['valid_to']}, before the CDN date {cdn_since}")
        for r in g.relations:
            if r["type"] in ("spf_sender_for",) and r["to"] == eid:
                ip = r["from"]
                cands[ip].append("SPF sender IP outside the CDN")
        for r in g.relations:
            if r["type"] == "same_certificate" and r["from"] in domain_family(g, eid) and r["from"] != eid:
                cands_note = f"CT certificate {g.entities[r['to']]['value']} lists {g.entities[r['from']]['value']}"
                for ip_r in g.relations:
                    if ip_r["from"] == r["from"] and ip_r["type"] == "resolves_to":
                        cands[ip_r["to"]].append(cands_note)
        if cands:
            # the origin: the candidate with most independent signals; same-/24 mail servers are supporting
            ranked = sorted(cands.items(), key=lambda kv: -len(set(kv[1])))
            origin = ranked[0][0]
            out.append({"finding_id": f"origin_leak:{e['value']}", "kind": "origin_leak",
                        "summary": f"{e['value']} sits behind a CDN ({', '.join(g.entities[c]['value'] for c in cdn)}); "
                                   f"its origin leaks as {g.entities[origin]['value']} via {len(set(ranked[0][1]))} independent signals",
                        "entity_ids": [eid, origin] + [c for c, _ in ranked[1:]], "relation_ids": [],
                        "evidence": {g.entities[c]["value"]: sorted(set(v)) for c, v in ranked},
                        "confidence": round(1 - 0.5 ** len(set(ranked[0][1])), 3), "indicative": True})
    return out


def domain_features(g: Graph, eid: str, first_complaint: str = "2026-09-18") -> dict:
    e = g.entities[eid]
    v = e["value"]
    label = v.split(".")[0]
    created = e["attributes"].get("created")
    age = (datetime.fromisoformat(first_complaint) - datetime.fromisoformat(created[:10])).days if created else 365
    sans = [r for r in g.relations if r["type"] == "same_certificate" and r["from"] in domain_family(g, eid)]
    certs = [g.entities[r["to"]]["attributes"].get("logged_at") for r in sans]
    first_cert = min([c for c in certs if c], default=None)
    reg_to_cert = (datetime.fromisoformat(first_cert[:10]) - datetime.fromisoformat(created[:10])).days if (first_cert and created) else 60
    behind_cdn = any(g.entities[r["to"]]["attributes"].get("ip_type") == "CDN / reverse proxy"
                     for r in g.relations if r["from"] == eid and r["type"] == "resolves_to")
    ns = [g.entities[r["to"]]["value"] for r in g.relations if r["from"] == eid and r["type"] == "same_ns"]
    counts = Counter(label)
    H = -sum(c / len(label) * math.log2(c / len(label)) for c in counts.values()) if label else 0.0
    kw = sum(k in v for k in CFG["infra"]["scam_keywords"])
    tld = v.rsplit(".", 1)[-1]
    return {"log_age_days": math.log1p(max(0, age)), "redacted": float(bool(e["attributes"].get("registrant_redacted"))),
            "tld_prior": {"com": 0.3, "in": 0.2, "org": 0.2, "net": 0.4, "app": 0.7, "club": 0.8, "xyz": 0.9, "top": 0.9}.get(tld, 0.5),
            "entropy": H, "scam_keywords": float(kw), "san_count": float(len({r["from"] for r in sans})),
            "reg_to_cert_days": float(max(0, reg_to_cert)), "behind_cdn": float(behind_cdn),
            "ns_prior": 0.6 if any("dnsowl" in n or "registrar-servers" in n for n in ns) else 0.3,
            "hyphens": float(v.count("-")), "digits": float(sum(c.isdigit() for c in label)), "length": float(len(label))}


DOMAIN_FEATS = ["log_age_days", "redacted", "tld_prior", "entropy", "scam_keywords", "san_count", "reg_to_cert_days",
                "behind_cdn", "ns_prior", "hyphens", "digits", "length"]


def train_domain_risk(n: int = 4000) -> dict:
    """L2 logistic regression (challenger LightGBM). No public phishing/benign list was supplied and live
    lookups are forbidden, so the labelled set is synthetic: feature distributions for scam and benign domains
    taken from published phishing-measurement findings (young, privacy-redacted, cheap TLDs, keyword-laden,
    certificate within days, CDN-fronted). The coefficients are reported so a court can read them."""
    import lightgbm as lgb
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import roc_auc_score
    from sklearn.preprocessing import StandardScaler

    rng = np.random.RandomState(SEED)
    X, y = [], []
    for i in range(n):
        bad = rng.rand() < 0.4
        X.append([math.log1p(rng.exponential(60 if bad else 1500)), float(rng.rand() < (0.85 if bad else 0.35)),
                  rng.choice([0.3, 0.7, 0.8, 0.9, 0.4], p=[0.4, 0.2, 0.15, 0.15, 0.1] if bad else [0.7, 0.05, 0.02, 0.03, 0.2]),
                  rng.normal(3.4 if bad else 3.1, 0.4), float(rng.poisson(1.2 if bad else 0.15)), float(rng.poisson(3 if bad else 2)),
                  float(rng.exponential(5 if bad else 60)), float(rng.rand() < (0.45 if bad else 0.3)),
                  rng.choice([0.6, 0.3], p=[0.7, 0.3] if bad else [0.3, 0.7]), float(rng.poisson(1.3 if bad else 0.3)),
                  float(rng.poisson(0.6 if bad else 0.2)), float(rng.normal(14 if bad else 9, 4))])
        y.append(int(bad))
    X, y = np.array(X), np.array(y)
    cut = int(0.8 * n)
    sc = StandardScaler().fit(X[:cut])
    lr = LogisticRegression(C=1.0, max_iter=2000).fit(sc.transform(X[:cut]), y[:cut])
    gb = lgb.LGBMClassifier(n_estimators=200, random_state=SEED, verbose=-1).fit(X[:cut], y[:cut])
    res = {"synthetic_domains": n, "logreg_auc": float(roc_auc_score(y[cut:], lr.predict_proba(sc.transform(X[cut:]))[:, 1])),
           "lightgbm_auc": float(roc_auc_score(y[cut:], gb.predict_proba(X[cut:])[:, 1])),
           "coefficients": dict(zip(DOMAIN_FEATS, [round(float(c), 3) for c in lr.coef_[0]])),
           "note": "synthetic labelled set (no public list supplied; no live lookups allowed)"}
    res["winner"] = "logreg" if res["logreg_auc"] >= res["lightgbm_auc"] - 0.01 else "lightgbm"
    joblib.dump({"scaler": sc, "lr": lr, "gb": gb, "winner": res["winner"]}, MODELS / "m9_domain_risk.joblib")
    return res


def domain_risk(g: Graph, eid: str) -> dict:
    p = MODELS / "m9_domain_risk.joblib"
    if not p.exists():
        train_domain_risk()
    m = joblib.load(p)
    f = domain_features(g, eid)
    x = np.array([[f[k] for k in DOMAIN_FEATS]])
    prob = float(m["lr"].predict_proba(m["scaler"].transform(x))[0, 1]) if m["winner"] == "logreg" else float(m["gb"].predict_proba(x)[0, 1])
    return {"domain_risk": round(prob, 4), "features": {k: round(v, 3) for k, v in f.items()}}


def analyze(complaint_indicators: list[dict] | None = None, pivot_min: float = 0.5) -> dict:
    g = build_graph(complaint_indicators)
    domains = [eid for eid, e in g.entities.items() if e["type"] == "domain"]
    seeds = [eid for eid in domains if g.entities[eid]["attributes"].get("in_complaint")]
    findings, links = [], []
    for a, b in combinations(sorted(domains), 2):
        s, parts = link_score(g, a, b)
        if s > 0:
            links.append({"from": a, "to": b, "score": round(s, 4), "shared": parts})
            g.rel(a, b, "linked_infrastructure", {"file_name": "M9 link scorer", "line": None}, status="inference",
                  confidence=s, note="; ".join(f"{p['type']} {p['artifact']} ({p['weight']})" for p in parts[:4]))
    for eid in domains:
        g.entities[eid]["attributes"].update(domain_risk(g, eid))
    findings += origin_leaks(g)
    for eid in domains:
        if eid in seeds:
            continue
        best = sorted([l for l in links if eid in (l["from"], l["to"]) and ({l["from"], l["to"]} - {eid}) & set(seeds)],
                      key=lambda l: -l["score"])
        if best and best[0]["score"] >= pivot_min:
            l = best[0]
            other = l["to"] if l["from"] == eid else l["from"]
            findings.append({"finding_id": f"pivot:{g.entities[eid]['value']}", "kind": "pivot_domain",
                             "summary": f"{g.entities[eid]['value']} is in no complaint but links to {g.entities[other]['value']} "
                                        f"(L = {l['score']:.2f}: " + ", ".join(p["type"] for p in l["shared"][:3]) + ")",
                             "entity_ids": [eid, other], "relation_ids": [], "confidence": l["score"],
                             "evidence": l["shared"], "indicative": False})
    # cross-case infrastructure: entities whose domains belong to different cases
    case_of = {eid: g.entities[eid]["attributes"].get("case") for eid in domains}
    for l in links:
        ca, cb = case_of.get(l["from"]), case_of.get(l["to"])
        if ca and cb and ca != cb and l["score"] >= 0.5:
            findings.append({"finding_id": f"cross_case:{l['from']}|{l['to']}", "kind": "cross_case_infra",
                             "summary": f"{g.entities[l['from']]['value']} ({ca}) and {g.entities[l['to']]['value']} ({cb}) "
                                        f"share infrastructure (L = {l['score']:.2f}: " + ", ".join(p["type"] for p in l["shared"][:3]) + ")",
                             "entity_ids": [l["from"], l["to"]], "relation_ids": [], "confidence": l["score"], "evidence": l["shared"]})
    # registrant / customer phone = phone in a complaint
    comp_phones = {eid for eid, e in g.entities.items() if e["type"] == "phone" and e["attributes"].get("in_complaint")}
    for r in g.relations:
        if r["type"] == "registrant_contact" and r["to"] in comp_phones:
            findings.append({"finding_id": f"registrant_phone:{r['from']}", "kind": "registrant_matches_complaint",
                             "summary": f"{g.entities[r['from']]['type'].replace('_', ' ')} {g.entities[r['from']]['value']} "
                                        f"lists {g.entities[r['to']]['value']}, the WhatsApp number in the complaints ({LEGAL})",
                             "entity_ids": [r["from"], r["to"]], "relation_ids": [r["relation_id"]], "confidence": 0.95})
    return {"graph": g, "links": links, "findings": findings, "seeds": seeds}
