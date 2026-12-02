"""M4 trail attribution engine (blueprint §3–4, Phase 5). Pure arithmetic anyone can re-run.

Each credit opens a lot k with remaining r_k and taint vector τ_k (share per source UTR); the opening
balance is a clean lot. A debit D consumes the oldest lots first; with trail.attribution = fifo_fraud_first
(default) every tainted lot, oldest first, is spent before any clean lot:
    x_k = min(r_k, D − Σ_{j<k} x_j),  T_v = Σ_k x_k τ_{k,v},  τ_out_v = T_v / D.
Cap: Taint_v(t) ≤ min_{u∈[t0,t]} B(u) (lowest intermediate balance). Pro-rata is the sensitivity band:
T_v^prorata = D · Taint_v(t⁻)/B(t⁻). Expand forward in time only; an edge is reported for a source when its
share ≥ max(Rs 100, 1% of that victim's loss); stop at exits (ATM, self-cheque, POS, AEPS, crypto P2P,
jeweller) or at an external account that needs a bank request. Taint crosses accounts only along fact
edges (UTR-exact or officer-confirmed); candidate edges are shown, never followed.
"""
from __future__ import annotations

import re
from collections import defaultdict, deque

import pandas as pd

from ..case import records

from ..config import CFG

MIN_ABS = float(CFG["trail"]["min_taint_abs"])
MIN_FRAC = float(CFG["trail"]["min_taint_frac"])
FRAUD_FIRST = CFG["trail"]["attribution"] == "fifo_fraud_first"
EPS = 1e-6


def _add(a: dict, b: dict, w: float = 1.0) -> None:
    for k, v in b.items():
        a[k] = a.get(k, 0.0) + v * w


class Ledger:
    """One account's FIFO lots plus the pro-rata pool, replayed in posting order."""

    def __init__(self, opening: float, fraud_first: bool = FRAUD_FIRST):
        self.fraud_first = fraud_first
        self.fifo: deque = deque()      # fraud_first: tainted lots only; otherwise every lot
        self.clean: deque = deque()     # fraud_first: clean lots, spent after all tainted money
        if opening and opening > 0:
            (self.clean if fraud_first else self.fifo).append([float(opening), {}])
        self.pool: dict = {}            # pro-rata: absolute taint per source
        self.balance = float(opening or 0)
        self.min_bal_since = {}         # LIBR: lowest balance since each source first arrived

    def credit(self, amount: float, tau: dict) -> None:
        if self.fraud_first:
            t = min(1.0, sum(tau.values()))
            if t > EPS:                 # split a partly tainted credit into its tainted and clean parts
                self.fifo.append([amount * t, {k: v / t for k, v in tau.items()}])
            if amount * (1 - t) > EPS:
                self.clean.append([amount * (1 - t), {}])
        else:
            self.fifo.append([amount, dict(tau)])
        _add(self.pool, tau, amount)
        self.balance += amount
        for k in tau:
            self.min_bal_since.setdefault(k, self.balance)
        self._libr()

    def debit(self, amount: float, own_business: bool = False) -> tuple[dict, dict]:
        """Returns (FIFO absolute taint per source, pro-rata absolute taint per source). own_business: a payment
        the account was already making before any fraud money arrived draws its own clean money first."""
        out_f: dict = {}
        need = amount
        for q in ((self.clean, self.fifo) if own_business else (self.fifo, self.clean)):
            while need > EPS and q:
                lot = q[0]
                x = min(lot[0], need)
                _add(out_f, lot[1], x)
                lot[0] -= x
                need -= x
                if lot[0] <= EPS:
                    q.popleft()
        # pro-rata over the balance just before the debit
        out_p: dict = {}
        if self.balance > EPS:
            frac = min(1.0, amount / self.balance)
            for k, v in list(self.pool.items()):
                take = v * frac
                out_p[k] = take
                self.pool[k] = v - take
        self.balance -= amount
        for k in self.min_bal_since:
            self.min_bal_since[k] = min(self.min_bal_since[k], self.balance)
        self._libr()
        return out_f, out_p

    def _libr(self) -> None:
        """Lowest-intermediate-balance cap: tainted money can never exceed the lowest balance seen since
        it arrived; with FIFO this holds by construction, so the cap only bites on the pro-rata pool."""
        tot = sum(self.pool.values())
        cap = max(0.0, self.balance)
        if tot > cap + 0.01 and tot > 0:
            s = cap / tot
            for k in self.pool:
                self.pool[k] *= s

    def remaining(self) -> tuple[dict, dict]:
        f: dict = {}
        for amt, tau in list(self.fifo) + list(self.clean):
            _add(f, tau, amt)
        return f, dict(self.pool)


def victim_id(c: dict) -> str:
    """V1 / V2 / V3 from the NCRP-style complaint name (complaint_<ack>_V1.md); an uploaded complaint named
    otherwise gets V-<acknowledgement number>."""
    vid = c["file"].split("_")[-1].replace(".md", "")
    return vid if re.fullmatch(r"V\d+", vid) else f"V-{c.get('ack_no') or vid}"


def roots_from_case(complaints: list[dict], ncrp: list[dict], txns: pd.DataFrame) -> dict[str, dict]:
    """Victim roots: every complaint UTR, plus NCRP layer-1 credit UTRs of other acknowledgements (other
    victims of the same accounts), so FIFO lots carry the right owner. Keyed by canonical UTR."""
    roots: dict[str, dict] = {}
    for c in complaints:
        vid = victim_id(c)
        for v in c["victim_txns"]:
            roots[v["utr"]] = {"utr": v["utr"], "victim": vid, "ack_no": c["ack_no"], "amount": v["amount"],
                               "ts_local": v["ts_local"], "source": "complaint", "victim_loss": c.get("total_loss")}
    credits = set(txns.loc[txns["direction"] == "CR", "utr_canonical"].dropna())
    for wb in ncrp:
        for r in wb["rows"]:
            # layer 1 = a victim's own payment into the first beneficiary, whatever the bank did next with it
            # (transferred on, put on hold, or listed on the "less than 500" sheet)
            if r["layer"] == 1 and r["sheet_type"] in ("transfer", "hold", "small") and r["in_utr"] \
                    and r["in_utr"] not in roots and r["in_utr"] in credits:
                roots[r["in_utr"]] = {"utr": r["in_utr"], "victim": f"ACK:{r['ack_no']}", "ack_no": r["ack_no"],
                                      "amount": None, "ts_local": None, "source": "ncrp_layer1", "victim_loss": None}
    for wb in ncrp:
        for r in wb["rows"]:
            # every other NCRP mention: NCRP's bank-action trail already marks the credit as acknowledgement X's money
            # (deeper-layer incoming UTRs on any sheet, incl. ATM/cheque; and each row's outgoing UTR, which is the
            # next account's credit), e.g. another case's victims arriving from an account with no statement here.
            # attribute() lets an internal UTR edge take precedence, so this only colours credits the case cannot
            # explain itself.
            for u in ((r["in_utr"] if (r["layer"] or 0) >= 2 else None), r.get("out_utr")):
                if u and u not in roots and u in credits:
                    roots[u] = {"utr": u, "victim": f"ACK:{r['ack_no']}", "ack_no": r["ack_no"], "amount": None,
                                "ts_local": None, "source": "ncrp_onward", "victim_loss": None}
    return roots


def _payee(r: dict) -> str | None:
    from ..normalize.narration import canon_name

    return canon_name(r.get("cp_name")) if isinstance(r.get("cp_name"), str) else (
        r["cp_vpa"].lower() if isinstance(r.get("cp_vpa"), str) else None)


def _own_business_debits(rows_by_acct: dict, root_credit: dict, edge_by_credit: dict, edge_by_debit: dict) -> set[str]:
    """Debits to a payee the account was already paying before its first victim-money credit (a real shop's
    supplier, a household's bills): the account's own business, funded from its own money first. Exits and
    transfers to case accounts are never own business, so fraud money still leaves first along the trail."""
    out = set()
    for rows in rows_by_acct.values():
        first = next((i for i, r in enumerate(rows) if r["direction"] == "CR" and
                      (r["txn_id"] in root_credit or r["txn_id"] in edge_by_credit)), None)
        if first is None:
            continue
        pre = {_payee(r) for r in rows[:first] if r["direction"] == "DR"} - {None}
        out |= {r["txn_id"] for r in rows[first:] if r["direction"] == "DR" and not r.get("exit_type")
                and r["txn_id"] not in edge_by_debit and _payee(r) in pre}
    return out


def attribute(txns: pd.DataFrame, accounts: pd.DataFrame, edges: list[dict], roots: dict[str, dict],
              max_iter: int = 30, sinks: set[str] | None = None) -> dict:
    """sinks: complainants' own accounts. Victim money that comes back to them (task-scam 'commissions') is
    returned money: it is held there and reported, never spent again as fraud money."""
    sinks = sinks or set()
    T = txns[~txns["excluded"]].sort_values(["account_id", "posting_order"])
    fact_edges = [e for e in edges if e["status"] == "fact"]
    edge_by_credit = {e["credit_txn_id"]: e for e in fact_edges}
    edge_by_debit = {e["debit_txn_id"]: e for e in fact_edges}
    opening = dict(zip(accounts["account_id"], accounts["opening_balance"]))
    rows_by_acct = {a: records(g) for a, g in T.groupby("account_id")}
    root_credit = {}
    for a, rows in rows_by_acct.items():
        for r in rows:
            u = r.get("utr_canonical")
            if r["direction"] == "CR" and u in roots and not (roots[u]["source"] == "ncrp_onward" and r["txn_id"] in edge_by_credit):
                root_credit[r["txn_id"]] = u
    own_business = _own_business_debits(rows_by_acct, root_credit, edge_by_credit, edge_by_debit)
    out_f: dict[str, dict] = {}      # debit txn_id → absolute taint per source (FIFO)
    out_p: dict[str, dict] = {}
    for it in range(max_iter):
        new_f, new_p, remain = {}, {}, {}
        for a, rows in rows_by_acct.items():
            L = Ledger(opening.get(a, 0.0))
            held: dict = {}
            for r in rows:
                amt = float(r["amount"] or 0)
                if r["direction"] == "CR":
                    if r["txn_id"] in root_credit:
                        tau = {root_credit[r["txn_id"]]: 1.0}
                    elif r["txn_id"] in edge_by_credit:
                        src = out_f.get(edge_by_credit[r["txn_id"]]["debit_txn_id"], {})
                        tau = {k: v / amt for k, v in src.items()} if amt > 0 else {}
                    else:
                        tau = {}
                    if a in sinks and tau:
                        _add(held, tau, amt)    # returned to the victim: stops here
                        tau = {}
                    L.credit(amt, tau)
                else:
                    f, p = L.debit(amt, own_business=r["txn_id"] in own_business)
                    new_f[r["txn_id"]], new_p[r["txn_id"]] = f, p
            rf, rp = L.remaining()
            if held:
                _add(rf, held)
                _add(rp, held)
            remain[a] = (rf, rp)
        delta = max((abs(new_f.get(k, {}).get(s, 0) - out_f.get(k, {}).get(s, 0))
                     for k in set(new_f) | set(out_f) for s in set(new_f.get(k, {})) | set(out_f.get(k, {}))), default=0)
        out_f, out_p = new_f, new_p
        if delta < 0.01 and it > 0:
            break
    return {"debit_taint_fifo": out_f, "debit_taint_prorata": out_p, "remaining": remain, "iterations": it + 1,
            "edge_by_debit": edge_by_debit}


def build_trails(case_id: str, txns: pd.DataFrame, accounts: pd.DataFrame, edges: list[dict], roots: dict,
                 complaints: list[dict]) -> dict:
    """Per-victim and per-root-UTR trails in the contract shape (TrailEdge / Trail)."""
    vic = {re.sub(r"\D", "", str(c.get("victim_account") or "")).lstrip("0") for c in complaints} - {""}
    sinks = {a for a in accounts["account_id"] if re.sub(r"\D", "", str(a).split(":")[-1]).lstrip("0") in vic}
    att = attribute(txns, accounts, edges, roots, sinks=sinks)
    by_id = {r["txn_id"]: r for r in records(txns)}
    holder = dict(zip(accounts["account_id"], accounts["holder"]))
    victims = defaultdict(list)
    for u, r in roots.items():
        victims[r["victim"]].append(u)
    loss = {}
    for c in complaints:
        vid = victim_id(c)
        loss[vid] = c.get("total_loss") or sum(v["amount"] for v in c["victim_txns"])
    root_acct = {}
    for t in txns.itertuples():
        if t.direction == "CR" and t.utr_canonical in roots:
            root_acct[t.utr_canonical] = t.account_id

    def share(d: dict, srcs: list[str]) -> float:
        return sum(d.get(s, 0.0) for s in srcs)

    # indexes so each victim only touches the debits that carry its money
    debits_of_src = defaultdict(set)
    for k, f in att["debit_taint_fifo"].items():
        for s_ in f:
            debits_of_src[s_].add(k)
    for k, f in att["debit_taint_prorata"].items():
        for s_, v in f.items():
            if v > 0.005:
                debits_of_src[s_].add(k)
    credit_of_utr = {}
    for t in by_id.values():
        if t["direction"] == "CR" and t.get("utr_canonical") in roots:
            credit_of_utr.setdefault(t["utr_canonical"], t)
    trails, all_edges = [], {}
    for vid, srcs in sorted(victims.items()):
        if not vid.startswith("V"):
            continue                       # other NCRP victims are tracked as lot owners, reported in aggregate
        L = loss.get(vid) or 0.0
        thr = max(MIN_ABS, MIN_FRAC * L)
        edges_v, exits = [], defaultdict(float)
        exits_pr = defaultdict(float)
        hop = {root_acct[s]: 1 for s in srcs if s in root_acct}
        # victim → L1 root edges (the complaint transactions themselves)
        for s in srcs:
            if s not in root_acct:
                continue
            cr = credit_of_utr[s]
            e = {"edge_id": f"root_{s}", "hop_level": 1, "from": {"external": f"victim {vid}"},
                 "to": {"account_id": cr["account_id"]}, "debit_txn_id": None, "credit_txn_id": cr["txn_id"], "utr": s,
                 "amount": float(cr["amount"]), "victim_amount": float(cr["amount"]), "ts_utc": cr["ts_utc"],
                 "channel": cr["channel"], "match_type": "utr_exact", "match_score": 1.0, "status": "fact",
                 "origin_breakdown": [{"case": case_id, "victim_utr": s, "amount": float(cr["amount"])}],
                 "prorata_amount": float(cr["amount"]), "provenance": _prov(cr)}
            edges_v.append(e)
        # walk debits in time order so hop levels grow forward in time
        mine = set().union(*[debits_of_src.get(s_, set()) for s_ in srcs]) if srcs else set()
        dkeys = sorted(mine, key=lambda k: (str(by_id[k]["ts_utc"]), k))
        for k in dkeys:
            f = att["debit_taint_fifo"].get(k, {})
            amt_v = share(f, srcs)
            pr_v = share(att["debit_taint_prorata"].get(k, {}), srcs)
            d = by_id[k]
            if att["edge_by_debit"].get(k) is None and max(amt_v, pr_v) > 0:
                # exits are summed from every debit; the threshold below only decides what is drawn
                xt = d.get("exit_type") or "external_needs_bank_request"
                exits[xt] += amt_v
                exits_pr[xt] += pr_v
            if max(amt_v, pr_v) < thr:
                continue
            src_acct = d["account_id"]
            h = hop.get(src_acct, 1)
            breakdown = [{"case": case_id, "victim_utr": s, "amount": round(f.get(s, 0.0), 2)} for s in srcs if f.get(s, 0.0) > 0.005]
            e_link = att["edge_by_debit"].get(k)
            base = {"debit_txn_id": k, "utr": d.get("utr_canonical"), "amount": float(d["amount"]),
                    "victim_amount": round(amt_v, 2), "prorata_amount": round(pr_v, 2), "ts_utc": d["ts_utc"],
                    "channel": d.get("channel"), "origin_breakdown": breakdown, "provenance": _prov(d)}
            if e_link:
                hop[e_link["to_account"]] = min(hop.get(e_link["to_account"], 99), h + 1)
                edges_v.append({**base, "edge_id": e_link["edge_id"], "hop_level": h + 1,
                                "from": {"account_id": src_acct}, "to": {"account_id": e_link["to_account"]},
                                "credit_txn_id": e_link["credit_txn_id"], "match_type": e_link["match_type"],
                                "match_score": e_link["p_link"], "status": e_link["status"],
                                "credit_provenance": e_link["credit_provenance"]})
            else:
                xt = d.get("exit_type") or "external_needs_bank_request"
                ext = d.get("cp_name") or d.get("cp_vpa") or d.get("atm_id") or "external"
                edges_v.append({**base, "edge_id": f"x_{k}", "hop_level": h + 1, "from": {"account_id": src_acct},
                                "to": {"external": ext, "exit_type": xt}, "credit_txn_id": None,
                                "match_type": "exit" if d.get("exit_type") else "external", "match_score": 1.0,
                                "status": "fact"})
        still = []
        for a, (rf, rp) in att["remaining"].items():
            v = share(rf, srcs)
            if v >= 0.005:
                still.append({"account_id": a, "holder": holder.get(a), "amount": round(v, 2),
                              "prorata_amount": round(share(rp, srcs), 2)})
        exit_total = sum(exits.values())
        held = sum(x["amount"] for x in still)
        # small leaks below the reporting threshold are still counted in the conservation check
        all_out = sum(share(att["debit_taint_fifo"].get(k, {}), srcs) for k in mine
                      if att["edge_by_debit"].get(k) is None)
        rooted = sum(float(e["amount"]) for e in edges_v if e["edge_id"].startswith("root_"))
        trails.append({
            "case": case_id, "victim_id": vid, "victim_utrs": srcs, "amount": L, "rooted_amount": rooted,
            "first_beneficiaries": sorted({root_acct[s] for s in srcs if s in root_acct}),
            "edge_ids": [e["edge_id"] for e in edges_v], "edges": edges_v,
            "exits": [{"type": k, "amount": round(v, 2), "prorata_amount": round(exits_pr[k], 2)} for k, v in sorted(exits.items())],
            "still_in_accounts": sorted(still, key=lambda x: -x["amount"]),
            "traced_pct": round(100 * (exit_total + held) / L, 2) if L else None,
            "conservation_error_pct": round(100 * abs(rooted - (all_out + held)) / L, 3) if L else None,
            "accounts_reached": sorted({e["to"].get("account_id") for e in edges_v if e["to"].get("account_id")}),
            "max_hop": max([e["hop_level"] for e in edges_v] or [0]),
        })
        for e in edges_v:
            all_edges.setdefault(e["edge_id"], e)
    others = [s for s, r in roots.items() if not r["victim"].startswith("V")]
    return {"trails": trails, "iterations": att["iterations"], "other_victim_roots": len(others),
            "attribution": att, "roots": roots}


def _prov(t: dict) -> dict:
    return {"file_sha256": t["sha256"], "file_name": t["source_file"], "page": t.get("page"), "line": t.get("line"),
            "txn_id": t["txn_id"]}


def reconcile_ncrp(trails: dict, ncrp: list[dict], complaints: list[dict]) -> list[dict]:
    """Compare our FIFO share per onward transfer with NCRP 'Disputed Amount' for the same acknowledgement."""
    out = []
    ack_of = {victim_id(c): c["ack_no"] for c in complaints}
    for tr in trails["trails"]:
        ack = ack_of.get(tr["victim_id"])
        ours = defaultdict(float)
        for e in tr["edges"]:
            if e.get("utr") and not e["edge_id"].startswith("root_"):
                ours[e["utr"]] += e["victim_amount"]
        theirs = defaultdict(float)
        n = 0
        seen = set()   # BankAction_CompleteTrail repeats every per-acknowledgement row: count each once
        for wb in ncrp:
            for r in wb["rows"]:
                if r["ack_no"] == ack and r["sheet_type"] == "transfer" and r.get("out_utr") and r["disputed_amount"]:
                    key = (r["from_account"], r["in_utr"], r["out_utr"], r["disputed_amount"])
                    if key in seen:
                        continue
                    seen.add(key)
                    theirs[r["out_utr"]] += r["disputed_amount"]
                    n += 1
        common = set(ours) & set(theirs)
        diff = [abs(ours[u] - theirs[u]) for u in common]
        out.append({"victim_id": tr["victim_id"], "ack_no": ack, "ncrp_rows": n, "our_hops_with_utr": len(ours),
                    "matched_hops": len(common), "ncrp_only_hops": len(set(theirs) - set(ours)),
                    "ours_only_hops": len(set(ours) - set(theirs)),
                    "sum_ours_on_matched": round(sum(ours[u] for u in common), 2),
                    "sum_ncrp_on_matched": round(sum(theirs[u] for u in common), 2),
                    "mean_abs_diff": round(sum(diff) / len(diff), 2) if diff else None,
                    "within_1pct_of_loss": round(sum(1 for x in diff if x <= 0.01 * (tr["amount"] or 0)) / max(1, len(diff)), 4)})
    return out
