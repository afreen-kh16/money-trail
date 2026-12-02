"""M9 timestamp correlation: IST/UTC normaliser and CGNAT-aware IP-time matcher (blueprint §4, traps 10, 12).

link(e1, e2) ⇔ ip1 = ip2 ∧ |t1 − t2| ≤ τ ∧ (port1 = port2 if CGNAT or shared),  c = b_ip · e^(−|t1−t2|/τ).
τ = 300 s, or the ISP's stated session window. A CGNAT IP without a port is never linked. Tor and VPN IPs
never create a link on their own. All subscriber, KYC and login data comes only from the lawful-response
files and is labelled "obtained via legal process (simulated)".
"""
from __future__ import annotations

import csv
import io
import re
from datetime import datetime, timedelta

from ..config import CFG, SAMPLE
from ..evidence import sha256_file
from ..normalize.values import ist_to_utc

LAW = SAMPLE / "06_lawful_responses_SIMULATED"
INF = SAMPLE / "05_infrastructure"
TAU = timedelta(seconds=int(CFG["infra"]["ip_time_tolerance_s"]))
LEGAL = "obtained via legal process (simulated)"


def _rows(p):
    return [(i + 2, r) for i, r in enumerate(csv.DictReader(io.StringIO(p.read_text(encoding="utf-8-sig"))))]


def ip_types() -> dict[str, str]:
    return {r["ip"]: r["type"] for _, r in _rows(INF / "ip_intel.csv")}


def events() -> list[dict]:
    """All timestamped network events, normalised to UTC, original timestamp and time zone kept.
    Reads the lawful replies of the current run (runctx.lawful): the uploaded ones, or the sample set."""
    from ..runctx import lawful

    ev = []

    def tag(p, n):          # event ids stay unique when a case has several replies of one kind
        return "" if n == 0 else f"{p.stem[:12]}:"

    for n, p in enumerate(lawful("bank_login")):
        sha = sha256_file(p)
        for line, r in _rows(p):
            t = datetime.strptime(r["timestamp_IST"], "%Y-%m-%d %H:%M:%S")
            port = int(r["source_port"]) if r["source_port"] not in ("", None) else None
            ev.append({"id": f"bank:{tag(p, n)}{line}", "source": "bank_login", "account": re.sub(r"\D", "", r["account_ref"]).lstrip("0"),
                       "ts_utc": ist_to_utc(t), "ts_original": r["timestamp_IST"], "tz": "IST (+05:30)", "ip": r["source_ip"],
                       "port": port or None, "what": r["event"], "device": r["device_id"],
                       "provenance": {"file_sha256": sha, "file_name": p.name, "page": None, "line": line, "label": LEGAL}})
    for n, p in enumerate(lawful("isp_cgnat")):
        sha = sha256_file(p)
        for line, r in _rows(p):
            t = datetime.strptime(r["timestamp_UTC"], "%Y-%m-%d %H:%M:%S")
            win = re.search(r"(\d{2}):(\d{2})-(\d{2}):(\d{2}) UTC session", r.get("note", ""))
            window = None
            if win:
                a = t.replace(hour=int(win.group(1)), minute=int(win.group(2)), second=0)
                b = t.replace(hour=int(win.group(3)), minute=int(win.group(4)), second=0)
                window = (a, b)
            ev.append({"id": f"isp:{tag(p, n)}{line}", "source": "isp_cgnat", "ts_utc": t, "ts_original": r["timestamp_UTC"], "tz": "UTC",
                       "ip": r["public_ip"], "port": int(r["public_port"]), "subscriber": r["subscriber_msisdn"],
                       "window": window, "what": r.get("note") or "CGNAT allocation",
                       "provenance": {"file_sha256": sha, "file_name": p.name, "page": None, "line": line, "label": LEGAL}})
    for n, p in enumerate(lawful("hosting")):
        sha = sha256_file(p)
        for i, l in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
            m = re.match(r"\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})Z\s+src\s+([\d.]+):(\S+)\s+(.+)", l)
            if m:
                port = int(m.group(3)) if m.group(3).isdigit() else None
                ev.append({"id": f"hosting:{tag(p, n)}{i}", "source": "hosting_panel", "ts_utc": datetime.fromisoformat(m.group(1)),
                           "ts_original": m.group(1) + "Z", "tz": "UTC", "ip": m.group(2), "port": port, "what": m.group(4).strip(),
                           "failed": "FAILED" in m.group(4).upper(),
                           "provenance": {"file_sha256": sha, "file_name": p.name, "page": None, "line": i, "label": LEGAL}})
    for n, p in enumerate(lawful("registrar")):
        sha = sha256_file(p)
        for i, l in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
            m = re.search(r"(Signup|Last login):\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})Z\s+from\s+([\d.]+)", l)
            if m:
                ev.append({"id": f"registrar:{tag(p, n)}{i}", "source": "registrar", "ts_utc": datetime.fromisoformat(m.group(2)),
                           "ts_original": m.group(2) + "Z", "tz": "UTC", "ip": m.group(3), "port": None, "what": m.group(1),
                           "provenance": {"file_sha256": sha, "file_name": p.name, "page": None, "line": i, "label": LEGAL}})
    return ev


def _within(a: dict, b: dict) -> tuple[bool, float]:
    """Time match: |Δt| ≤ τ, or inside the ISP's stated session window."""
    dt = abs((a["ts_utc"] - b["ts_utc"]).total_seconds())
    for x, y in ((a, b), (b, a)):
        if x.get("window") and x["window"][0] <= y["ts_utc"] <= x["window"][1]:
            return True, dt
    return dt <= TAU.total_seconds(), dt


def correlate(kyc: dict | None = None) -> dict:
    """Pairwise matches → correlation groups with explicit strength: strong / supporting / not_attributable /
    rejected (traps). Also returns accounts tied to the fraud infrastructure by a strong lawful-reply fact."""
    import math

    kyc = kyc or {}
    types = ip_types()
    ev = events()
    by_id = {e["id"]: e for e in ev}
    corr = []
    links = []          # strong pairwise links only (used to build groups)
    for i, a in enumerate(ev):
        for b in ev[i + 1:]:
            if a["ip"] != b["ip"] or a["source"] == b["source"] == "bank_login" and a.get("account") == b.get("account"):
                continue
            kind = types.get(a["ip"], "")
            ok_t, dt = _within(a, b)
            if not ok_t:
                continue
            if kind == "Tor exit":
                corr.append(_c("not_attributable", [a, b], "Tor exit: anonymous, not attributable to a person", None, dt))
                continue
            if kind == "Commercial VPN exit":
                corr.append(_c("supporting", [a, b], "same commercial VPN exit within the window — shared by many users, "
                                                     "weak on its own", ["VPN provider session log (if lawfully obtainable)"], dt))
                continue
            if kind in ("Mobile CGNAT pool", "Shared hosting"):
                if not a.get("port") or not b.get("port"):
                    corr.append(_c("rejected", [a, b], "CGNAT/shared IP without a port on one side: never linked",
                                   ["ISP record with port + exact UTC time"], dt))
                    continue
                if a["port"] != b["port"]:
                    corr.append(_c("rejected", [a, b], f"same CGNAT IP but different ports ({a['port']} vs {b['port']}): "
                                                     "different subscribers", None, dt))
                    continue
                c = 0.95 * math.exp(-dt / TAU.total_seconds())
                failed = a.get("failed") or b.get("failed")
                links.append((a["id"], b["id"], c, failed))
                continue
            # dedicated IP
            c = 0.8 * math.exp(-dt / TAU.total_seconds())
            links.append((a["id"], b["id"], c, False))
    # groups: union of CGNAT port-matched links through ISP subscriber records
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, c, failed in links:
        if not failed:
            parent[find(a)] = find(b)
    groups = {}
    for a, b, c, failed in links:
        if not failed:
            groups.setdefault(find(a), set()).update([a, b])
    mobile_of = {k: v.get("mobile") for k, v in kyc.items() if v.get("mobile")}
    operator_phones = set()
    lawful_accounts = {}
    for gid, mem in groups.items():
        es = [by_id[x] for x in sorted(mem)]
        subs = {e["subscriber"] for e in es if e.get("subscriber")}
        accts = sorted({e["account"] for e in es if e.get("account")})
        infra = [e for e in es if e["source"] in ("hosting_panel", "registrar")]
        kyc_match = [a for a in accts if mobile_of.get(a) in subs]
        strength = "strong" if subs and (kyc_match or infra) else "supporting"
        reason = (f"same CGNAT IP and port within the ISP session; ISP names subscriber {', '.join(sorted(subs))}"
                  + (f"; that is the KYC mobile of account(s) {', '.join(kyc_match)}" if kyc_match else "")
                  + ("; the same session logged in to the fraud hosting console" if infra else ""))
        corr.append(_c(strength, es, reason, None if strength == "strong" else ["ISP subscriber record"], 0.0,
                       accounts=accts, subscribers=sorted(subs), infra=bool(infra)))
        if infra and strength == "strong":
            operator_phones |= subs
            for a in kyc_match:
                lawful_accounts[a] = reason
    # failed logins: never proof of control
    for a, b, c, failed in links:
        if failed:
            ea, eb = by_id[a], by_id[b]
            subs = {e.get("subscriber") for e in (ea, eb) if e.get("subscriber")}
            corr.append(_c("supporting", [ea, eb], "same CGNAT IP and port within τ, but one event is a FAILED login "
                                                   "(no proof of control)", ["hosting provider session record for the failed login"], 0.0))
    # trap: an account whose session maps to a different subscriber than the operator is not linked to the operator
    for e in ev:
        if e["source"] == "bank_login" and types.get(e["ip"]) == "Mobile CGNAT pool":
            isp = [x for x in ev if x["source"] == "isp_cgnat" and x["port"] == e.get("port") and _within(x, e)[0]]
            subs = {x["subscriber"] for x in isp}
            if subs and not subs & operator_phones and operator_phones:
                corr.append(_c("rejected", [e] + isp, f"account {e['account']} shares the CGNAT IP {e['ip']} with the operator's "
                                                      f"session, but its port {e['port']} maps to subscriber {', '.join(sorted(subs))}, "
                                                      f"not the operator ({', '.join(sorted(operator_phones))}): not linked", None, 0.0,
                               accounts=[e["account"]]))
    # dedupe identical (strength, events) pairs
    seen, out = set(), []
    for c in corr:
        k = (c["strength"], tuple(sorted(x["source"] + str(x["provenance"]["line"]) for x in c["events"])))
        if k not in seen:
            seen.add(k)
            out.append(c)
    for i, c in enumerate(out):
        c["correlation_id"] = f"corr_{i}"
    return {"correlations": out, "events": len(ev), "lawful_fact_accounts": lawful_accounts,
            "operator_subscribers": sorted(operator_phones)}


def _c(strength, evs, reason, needs, dt, **kw) -> dict:
    return {"strength": strength, "summary": f"{strength}: " + ", ".join(f"{e['source']} {e['ip']}:{e.get('port') or '-'}" for e in evs),
            "reason": reason, "confidence": round(0.95 * __import__("math").exp(-dt / TAU.total_seconds()), 4) if strength == "strong" else
            (0.3 if strength == "supporting" else 0.0),
            "events": [{"source": e["source"], "ts_utc": e["ts_utc"].strftime("%Y-%m-%dT%H:%M:%SZ"), "ts_original": e["ts_original"],
                        "tz": e["tz"], "ip": e["ip"], "port": e.get("port"), "actor": e.get("account") or e.get("subscriber"),
                        "what": e.get("what"), "provenance": e["provenance"]} for e in evs],
            "needs": needs or [], "label": LEGAL, **kw}
