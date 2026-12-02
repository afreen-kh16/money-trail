"""M3 transaction and entity linker (blueprint §3–4, Phase 4).

1. Exact canonical UTR in a debit of account A and a credit of account B → fact edge (utr_exact).
2. Account entity resolution: full number, masked suffix + IFSC/bank, VPA and truncated name are merged
   into one account node; aliases are learned from the UTR-exact links themselves.
3. Remaining debits: block on equal amount within 72 h; score pairs with a calibrated LightGBM over
   x = [UTR equal, amount equal, log(1+minutes apart), name sim, IFSC equal, mask suffix equal, VPA equal,
   UTR date consistent]; accept P ≥ τ (τ set for precision 0.99); keep one partner per row by
   max-weight matching on log-odds. Accepted non-UTR edges are "matched_amount_time" candidates; lower
   scores stay "suggested". Only utr_exact edges (or officer-confirmed ones) are facts.
Challenger: Fellegi–Sunter (m/u log-likelihood ratios, what Splink fits), kept as the no-label fallback.
"""
from __future__ import annotations

import math
import random
import re
from collections import defaultdict
from datetime import datetime, timedelta

import joblib
import numpy as np
import pandas as pd
from rapidfuzz.distance import JaroWinkler

from ..config import CFG, MODELS, SEED
from ..normalize.narration import canon_name
from ..normalize.values import decode_utr

BLOCK_H = float(CFG["linking"]["block_window_hours"])
TARGET_P = float(CFG["linking"]["target_precision"])
MIN_PREFIX = int(CFG["linking"]["min_prefix_len"])
FEATS = ["utr_equal", "amount_equal", "log_minutes", "name_sim", "ifsc_equal", "mask_equal", "vpa_equal",
         "utr_date_consistent"]
MODEL_PATH = MODELS / "m3_pair_scorer.joblib"


def name_sim(a: str | None, b: str | None) -> float:
    """sim(a,b) = max(JW(a,b), lcp/min(|a|,|b|) · 1[min ≥ 6]) on canonical names (blueprint §4)."""
    a, b = canon_name(a), canon_name(b)
    if not a or not b:
        return 0.0
    jw = JaroWinkler.similarity(a, b)
    m = min(len(a), len(b))
    lcp = 0
    for x, y in zip(a, b):
        if x != y:
            break
        lcp += 1
    return max(jw, (lcp / m) if m >= MIN_PREFIX else 0.0)


PREC_SPAN = {"date": timedelta(days=1), "decoded_hour": timedelta(hours=1), "minute": timedelta(minutes=1),
             "second": timedelta(seconds=1)}


def gap_minutes(a: dict, b: dict) -> float:
    """Distance between two timestamps as intervals: a date-only row covers its whole IST day, a row with
    a UTR-decoded hour covers that hour. Comparing points would put a same-day credit 14 h 'before' its debit."""
    if a.get("ts") is None or b.get("ts") is None:
        return 1e4
    ta, tb = pd.Timestamp(a["ts"]), pd.Timestamp(b["ts"])
    ea = ta + PREC_SPAN.get(a.get("ts_precision") or "second", timedelta(seconds=1))
    eb = tb + PREC_SPAN.get(b.get("ts_precision") or "second", timedelta(seconds=1))
    gap = max(timedelta(0), tb - ea, ta - eb)
    return gap.total_seconds() / 60


def _digits(s) -> str:
    return re.sub(r"\D", "", str(s or ""))


# ------------------------------------------------------------------ account registry and aliases
class Accounts:
    def __init__(self, accounts: pd.DataFrame):
        self.rows = {r.account_id: r for r in accounts.itertuples()}
        self.by_number = {_digits(r.number).lstrip("0"): r.account_id for r in accounts.itertuples()}
        self.vpa: dict[str, str] = {}
        self.names: dict[str, set] = defaultdict(set)
        for r in accounts.itertuples():
            if canon_name(r.holder):
                self.names[r.account_id].add(canon_name(r.holder))

    def learn(self, account_id: str, cp: dict) -> None:
        if cp.get("cp_vpa"):
            self.vpa.setdefault(cp["cp_vpa"].lower(), account_id)
        if cp.get("cp_name"):
            self.names[account_id].add(cp["cp_name"])

    def resolve(self, t: dict) -> tuple[str | None, str, float]:
        """Counterparty of one transaction → internal account (if it has a statement in the case)."""
        own = t["account_id"]
        if t.get("cp_vpa") and t["cp_vpa"].lower() in self.vpa and self.vpa[t["cp_vpa"].lower()] != own:
            return self.vpa[t["cp_vpa"].lower()], "vpa", 0.98
        mask = _digits(t.get("cp_account_masked"))
        if not (mask or t.get("cp_name") or t.get("cp_ifsc")):
            return None, "", 0.0                      # nothing below can score: skip the per-account loop
        best, how, score = None, "", 0.0
        for aid, r in self.rows.items():
            if aid == own:
                continue
            num = _digits(r.number)
            s = 0.0
            if mask and len(mask) >= 3 and num.endswith(mask):
                s += 0.6
                bank_hint = (t.get("cp_bank") or "")[:4].upper()
                if bank_hint and (r.ifsc or "").startswith(bank_hint):
                    s += 0.3
            ns = max([name_sim(t.get("cp_name"), n) for n in self.names[aid]] or [0.0])
            if ns >= 0.9:
                s += 0.5 * ns
            if t.get("cp_ifsc") and r.ifsc and t["cp_ifsc"].upper() == r.ifsc.upper():
                s += 0.4
            if s > score:
                best, score = aid, s
                how = "mask+bank" if mask and s >= 0.9 else ("ifsc+name" if s >= 0.8 else "name")
        if score >= 0.8:
            return best, how, min(0.97, score)
        return None, "", 0.0


# ------------------------------------------------------------------ pair features
def pair_features(d: dict, c: dict, accts: Accounts | None, hide_utr: bool = False) -> list[float]:
    """d = debit row (sender side), c = credit row (receiver side)."""
    utr_eq = 0.0 if hide_utr else float(bool(d.get("utr_canonical")) and d.get("utr_canonical") == c.get("utr_canonical"))
    amt_eq = float(abs(float(d["amount"]) - float(c["amount"])) <= 0.01)
    dt = gap_minutes(d, c)
    # names: what the sender wrote about the receiver vs what we know of the receiver, and the reverse
    recv_names = accts.names.get(c["account_id"], set()) if accts else {c.get("holder") or ""}
    send_names = accts.names.get(d["account_id"], set()) if accts else {d.get("holder") or ""}
    if not d.get("cp_name") and not c.get("cp_name"):
        ns = -1.0          # no name on either side: unknown, not a mismatch
    else:
        # each side that wrote a name must agree with the account it names: min over the sides present,
        # so "VIKRAM" on the debit cannot hide "R K ENTERPRISES" on the credit
        sides = []
        if d.get("cp_name"):
            sides.append(max([name_sim(d["cp_name"], n) for n in recv_names] + [0.0]))
        if c.get("cp_name"):
            sides.append(max([name_sim(c["cp_name"], n) for n in send_names] + [0.0]))
        ns = min(sides)
    recv_ifsc = (accts.rows[c["account_id"]].ifsc if accts and c["account_id"] in accts.rows else c.get("ifsc")) or ""
    send_ifsc = (accts.rows[d["account_id"]].ifsc if accts and d["account_id"] in accts.rows else d.get("ifsc")) or ""
    ifsc_eq = float(bool(d.get("cp_ifsc")) and d["cp_ifsc"].upper() == recv_ifsc.upper()) or \
        float(bool(c.get("cp_ifsc")) and c["cp_ifsc"].upper() == send_ifsc.upper())
    recv_num = _digits(accts.rows[c["account_id"]].number if accts and c["account_id"] in accts.rows else c.get("account_no"))
    send_num = _digits(accts.rows[d["account_id"]].number if accts and d["account_id"] in accts.rows else d.get("account_no"))
    m1, m2 = _digits(d.get("cp_account_masked")), _digits(c.get("cp_account_masked"))
    mask_eq = float((len(m1) >= 3 and recv_num.endswith(m1)) or (len(m2) >= 3 and send_num.endswith(m2)))
    vpa_eq = -1.0          # no VPA known for either side
    if accts:
        known = [(d.get("cp_vpa"), c["account_id"]), (c.get("cp_vpa"), d["account_id"])]
        known = [(v.lower(), a) for v, a in known if v and v.lower() in accts.vpa]
        if known:
            vpa_eq = float(any(accts.vpa[v] == a for v, a in known))
    elif d.get("_vpa_owner") is not None or c.get("_vpa_owner") is not None:
        vpa_eq = float(d.get("_vpa_owner") == c["account_id"] or c.get("_vpa_owner") == d["account_id"])
    du, cu = decode_utr(d.get("utr_canonical"))[0], decode_utr(c.get("utr_canonical"))[0]
    if hide_utr or du is None or cu is None:
        cons = 0.5
    else:
        cons = float(abs((du.date() - cu.date()).days) <= 1)
    return [utr_eq, amt_eq, math.log1p(dt), ns, ifsc_eq, mask_eq, vpa_eq, cons]


# ------------------------------------------------------------------ training data (pair simulator)
def simulate_pairs(n_transfers: int = 6000, seed: int = SEED) -> pd.DataFrame:
    """Transfers seen from both sides with realistic noise, plus hard negatives (same amount, same day,
    different counterparty). UTRs are hidden on a share of rows so the model learns non-UTR evidence."""
    from ..ingest.synth import rand_fields, rand_name

    rng = random.Random(seed)
    accts = []
    for i in range(400):
        name = rand_name(rng)
        f = rand_fields(rng, datetime(2026, 1, 1), "IMPS", "DR")
        accts.append({"account_id": f"A{i}", "holder": name, "ifsc": f.ifsc, "account_no": f.acct,
                      "vpa": f"{name.split()[0].lower()}{i}@ybl"})
    X, y, groups = [], [], []
    t0 = datetime(2026, 9, 1)
    for k in range(n_transfers):
        a, b = rng.sample(accts, 2)
        ch = rng.choice(["IMPS", "UPI", "NEFT", "RTGS"])
        ts = t0 + timedelta(minutes=rng.randint(0, 75 * 1440))
        lag = {"IMPS": rng.uniform(0, 2), "UPI": rng.uniform(0, 2), "NEFT": rng.uniform(0, 240), "RTGS": rng.uniform(0, 60)}[ch]
        amt = float(rng.choice([rng.randint(1, 200) * 500, round(rng.uniform(100, 200000), 2), 49999.0, 50000.0]))
        utr = f"6{ts.timetuple().tm_yday:03d}{ts.hour:02d}{rng.randint(0, 999999):06d}"
        trunc = rng.choice([None, 10, 8, 18, 15])
        d = {"account_id": a["account_id"], "amount": amt, "ts": ts, "utr_canonical": utr if rng.random() > 0.3 else None,
             "cp_name": (b["holder"][:trunc] if trunc else b["holder"]) if rng.random() > 0.1 else None,
             "cp_ifsc": b["ifsc"] if rng.random() < 0.3 else None,
             "cp_account_masked": "XX" + b["account_no"][-4:] if rng.random() < 0.35 else None,
             "cp_vpa": b["vpa"] if ch == "UPI" and rng.random() < 0.6 else None, "holder": a["holder"], "ifsc": a["ifsc"],
             "account_no": a["account_no"]}
        d["_vpa_owner"] = b["account_id"] if d["cp_vpa"] and rng.random() < 0.7 else None
        c = {"account_id": b["account_id"], "amount": amt, "ts": ts + timedelta(minutes=lag),
             "utr_canonical": utr if rng.random() > 0.3 else None,
             "cp_name": (a["holder"][:trunc] if trunc else a["holder"]) if rng.random() > 0.1 else None,
             "cp_ifsc": a["ifsc"] if rng.random() < 0.3 else None,
             "cp_account_masked": "XX" + a["account_no"][-4:] if rng.random() < 0.35 else None,
             "cp_vpa": a["vpa"] if ch == "UPI" and rng.random() < 0.4 else None, "holder": b["holder"], "ifsc": b["ifsc"],
             "account_no": b["account_no"]}
        c["_vpa_owner"] = a["account_id"] if c["cp_vpa"] and rng.random() < 0.7 else None
        X.append(pair_features(d, c, None))
        y.append(1)
        groups.append(k)
        # hard negatives: same amount, within hours, different sender or receiver (blueprint: same-amount, same-day)
        for _ in range(rng.choice([1, 2, 3])):
            e = rng.choice([x for x in accts if x["account_id"] not in (a["account_id"], b["account_id"])])
            c2 = dict(c)
            c2.update({"account_id": e["account_id"], "holder": e["holder"], "ifsc": e["ifsc"], "account_no": e["account_no"],
                       # mule fan-outs send identical amounts minutes apart: half the negatives are that close
                       "ts": ts + timedelta(minutes=rng.uniform(-30, 90) if rng.random() < 0.5 else rng.uniform(-600, 1200)),
                       "utr_canonical": (f"6{ts.timetuple().tm_yday:03d}{ts.hour:02d}{rng.randint(0, 999999):06d}"
                                         if rng.random() > 0.3 else None),
                       "cp_name": rand_name(rng) if rng.random() > 0.1 else None,
                       "cp_ifsc": None, "cp_account_masked": "XX" + str(rng.randint(1000, 9999)) if rng.random() < 0.3 else None,
                       "cp_vpa": None, "_vpa_owner": None})
            if d.get("_vpa_owner") is None and rng.random() < 0.3:
                c2["cp_vpa"] = f"x{rng.randint(1, 999)}@ybl"
                c2["_vpa_owner"] = e["account_id"] if rng.random() < 0.5 else None
            X.append(pair_features(d, c2, None))
            y.append(0)
            groups.append(k)
    df = pd.DataFrame(X, columns=FEATS)
    df["y"] = y
    df["group"] = groups
    return df


def train(seed: int = SEED) -> dict:
    import lightgbm as lgb
    from sklearn.isotonic import IsotonicRegression
    from sklearn.metrics import average_precision_score
    from sklearn.naive_bayes import BernoulliNB

    df = simulate_pairs(seed=seed)
    g = df["group"].values
    rng = np.random.RandomState(seed)
    ug = np.unique(g)
    rng.shuffle(ug)
    cut1, cut2 = int(0.6 * len(ug)), int(0.8 * len(ug))
    tr, ca, te = (np.isin(g, ug[:cut1]), np.isin(g, ug[cut1:cut2]), np.isin(g, ug[cut2:]))
    X, y = df[FEATS].values, df["y"].values
    gbm = lgb.LGBMClassifier(n_estimators=300, learning_rate=0.05, num_leaves=15, random_state=seed, verbose=-1)
    gbm.fit(X[tr], y[tr])
    iso = IsotonicRegression(out_of_bounds="clip").fit(gbm.predict_proba(X[ca])[:, 1], y[ca])
    p_te = iso.predict(gbm.predict_proba(X[te])[:, 1])
    tau = choose_tau(iso.predict(gbm.predict_proba(X[ca])[:, 1]), y[ca], TARGET_P)
    # Fellegi–Sunter challenger: binarised agreement patterns, m/u probabilities (naive Bayes = FS weights)
    Xb = _binarise(X)
    fs = BernoulliNB(alpha=1.0).fit(Xb[tr], y[tr])
    iso_fs = IsotonicRegression(out_of_bounds="clip").fit(fs.predict_proba(Xb[ca])[:, 1], y[ca])
    tau_fs = choose_tau(iso_fs.predict(fs.predict_proba(Xb[ca])[:, 1]), y[ca], TARGET_P)
    p_fs = iso_fs.predict(fs.predict_proba(Xb[te])[:, 1])
    res = {"pairs": int(len(df)), "positives": int(y.sum()),
           "lightgbm": _pr(p_te, y[te], tau) | {"pr_auc": float(average_precision_score(y[te], p_te))},
           "fellegi_sunter": _pr(p_fs, y[te], tau_fs) | {"pr_auc": float(average_precision_score(y[te], p_fs))}}
    # held-out metric = recall at the operating point chosen for precision 0.99 (what the case needs)
    ok = {k: res[k]["precision"] >= TARGET_P - 0.005 for k in ("lightgbm", "fellegi_sunter")}
    res["winner"] = max(("lightgbm", "fellegi_sunter"), key=lambda k: (ok[k], res[k]["recall"], res[k]["pr_auc"]))
    joblib.dump({"gbm": gbm, "iso": iso, "tau": tau, "fs": fs, "iso_fs": iso_fs, "tau_fs": tau_fs,
                 "winner": res["winner"]}, MODEL_PATH)
    return res


def _binarise(X):
    Xb = X.copy()
    Xb[:, 2] = (X[:, 2] <= math.log1p(240)).astype(float)   # within 4 h
    Xb[:, 3] = (X[:, 3] >= 0.85).astype(float)
    Xb[:, 7] = (X[:, 7] >= 0.75).astype(float)
    return Xb


def choose_tau(p: np.ndarray, y: np.ndarray, target: float) -> float:
    order = np.argsort(-p)
    best = 0.999
    tp = fp = 0
    for i in order:
        tp += y[i]
        fp += 1 - y[i]
        if tp and tp / (tp + fp) >= target:
            best = float(p[i])
    return max(best, 0.5)


def _pr(p, y, tau):
    pred = p >= tau
    tp = int((pred & (y == 1)).sum())
    fp = int((pred & (y == 0)).sum())
    fn = int((~pred & (y == 1)).sum())
    return {"precision": tp / max(1, tp + fp), "recall": tp / max(1, tp + fn), "tau": float(tau)}


_M = None


def model():
    global _M
    if _M is None:
        if not MODEL_PATH.exists():
            train()
        _M = joblib.load(MODEL_PATH)
    return _M


def score(features: list[list[float]]) -> np.ndarray:
    m = model()
    if not features:
        return np.array([])
    X = np.array(features)
    if m.get("winner") == "fellegi_sunter":
        return m["iso_fs"].predict(m["fs"].predict_proba(_binarise(X))[:, 1])
    return m["iso"].predict(m["gbm"].predict_proba(X)[:, 1])


def operating_tau() -> float:
    m = model()
    return float(m["tau_fs"] if m.get("winner") == "fellegi_sunter" else m["tau"])


# ------------------------------------------------------------------ linking a case
def link_case(txns: pd.DataFrame, accounts: pd.DataFrame, overrides: dict | None = None,
              hide_utr: bool = False, exact_only: bool = False) -> dict:
    """Returns edges between internal accounts + counterparty resolution for every debit/credit."""
    from scipy.optimize import linear_sum_assignment

    overrides = overrides or {}
    match = overrides.get("matching", {}) or {}
    block_h = float(match.get("block_window_hours", BLOCK_H))
    tau = float(match.get("link_threshold", operating_tau()))
    accts = Accounts(accounts)
    T = txns[~txns["excluded"]].copy()
    rows = [{k: (None if isinstance(v, float) and math.isnan(v) else v) for k, v in r.items()}
            for r in T.to_dict("records")]
    by_id = {r["txn_id"]: r for r in rows}
    # exits (ATM, self-cheque, POS, AEPS) and cash/KYC rows are never one side of an account-to-account transfer
    linkable = lambda r: not r.get("exit_type") in ("cash_atm", "self_cheque", "pos", "aeps") and         r.get("channel") not in ("ATM", "CHEQUE", "CASH", "KYC")  # noqa: E731
    debits = [r for r in rows if r["direction"] == "DR" and linkable(r)]
    credits = [r for r in rows if r["direction"] == "CR" and linkable(r)]
    edges = []
    used_d, used_c = set(), set()
    # 1. exact UTR (facts)
    if not hide_utr:
        cr_by_utr = defaultdict(list)
        for c in credits:
            if c.get("utr_canonical"):
                cr_by_utr[c["utr_canonical"]].append(c)
        for d in debits:
            u = d.get("utr_canonical")
            for c in cr_by_utr.get(u, []) if u else []:
                if c["account_id"] == d["account_id"] or c["txn_id"] in used_c:
                    continue
                if abs(float(c["amount"]) - float(d["amount"])) > 0.01:
                    continue
                edges.append(_edge(d, c, "utr_exact", 1.0, "fact"))
                used_d.add(d["txn_id"])
                used_c.add(c["txn_id"])
                accts.learn(c["account_id"], d)   # what the sender wrote names the receiver
                accts.learn(d["account_id"], c)
                break
    # 1b. entity resolution from non-UTR evidence: a VPA written next to a name + IFSC/mask that resolves
    #     to a case account becomes that account's alias (merges VPA, masked suffix, IFSC, truncated name)
    tried = set()     # resolve() depends only on these fields, so each combination is tried once
    for t in rows:
        if t.get("cp_vpa") and t["cp_vpa"].lower() not in accts.vpa:
            k = (t["cp_vpa"].lower(), t["account_id"], t.get("cp_name"), t.get("cp_account_masked"), t.get("cp_ifsc"), t.get("cp_bank"))
            if k in tried:
                continue
            tried.add(k)
            aid, how, sc = accts.resolve({**t, "cp_vpa": None})
            if aid and sc >= 0.85:
                accts.vpa[t["cp_vpa"].lower()] = aid
    # 2. entity merges from overrides (officer / approved MERGE_ENTITIES)
    for m in overrides.get("entity_merges", []) or []:
        ids = m.get("entity_ids", [])
        target = next((i for i in ids if i in accts.rows), None)
        for i in ids:
            if target and i.startswith("vpa:"):
                accts.vpa[i[4:].lower()] = target
    # 3. amount + time blocking for the rest
    cand = []
    if exact_only:
        debits = []
    cr_by_amt = defaultdict(list)
    for c in credits:
        if c["txn_id"] not in used_c:
            cr_by_amt[round(float(c["amount"]), 2)].append(c)
    for d in debits:
        if d["txn_id"] in used_d:
            continue
        for c in cr_by_amt.get(round(float(d["amount"]), 2), []):
            if c["account_id"] == d["account_id"]:
                continue
            dt_h = (pd.Timestamp(c["ts"]) - pd.Timestamp(d["ts"])).total_seconds() / 3600
            # date-only rows carry ±1 day uncertainty
            slack = 24 if "date" in (d.get("ts_precision"), c.get("ts_precision")) else 0
            if -slack - 1 <= dt_h <= block_h + slack:
                cand.append((d, c))
    feats = [pair_features(d, c, accts, hide_utr=hide_utr) for d, c in cand]
    probs = score(feats) if feats else np.array([])
    if cand:
        D = sorted({d["txn_id"] for d, _ in cand})
        C = sorted({c["txn_id"] for _, c in cand})
        di, ci = {k: i for i, k in enumerate(D)}, {k: i for i, k in enumerate(C)}
        W = np.full((len(D), len(C)), 1e6)
        for (d, c), p in zip(cand, probs):
            p = min(max(p, 1e-6), 1 - 1e-6)
            # max-weight matching on log-odds; calibrated scores saturate near 1 for repeated same-amount
            # transfers between the same accounts, so the time gap breaks ties (closest credit wins)
            gap_h = gap_minutes(d, c) / 60
            W[di[d["txn_id"]], ci[c["txn_id"]]] = -math.log(p / (1 - p)) + 0.01 * gap_h
        r_idx, c_idx = linear_sum_assignment(W)
        P = {(d["txn_id"], c["txn_id"]): (p, f) for (d, c), p, f in zip(cand, probs, feats)}
        for a, b in zip(r_idx, c_idx):
            key = (D[a], C[b])
            if key not in P:
                continue
            p, f = P[key]
            d, c = by_id[key[0]], by_id[key[1]]
            if p >= tau:
                edges.append(_edge(d, c, "matched_amount_time", float(p), "candidate", f))
                used_d.add(d["txn_id"])
                used_c.add(c["txn_id"])
            elif p >= 0.5:
                edges.append(_edge(d, c, "suggested", float(p), "candidate", f))
    # officer decisions
    dec = {x["edge_id"]: x for x in overrides.get("link_decisions", []) or []}
    for e in edges:
        if e["edge_id"] in dec:
            e["officer_decision"] = "confirmed" if dec[e["edge_id"]]["decision"] == "confirm" else "rejected"
            if e["officer_decision"] == "confirmed":
                e["status"] = "fact"
    edges = [e for e in edges if e.get("officer_decision") != "rejected"]
    # counterparty resolution for unmatched debits (external vs internal-without-credit)
    resolution = {}
    for d in ([] if exact_only else debits + credits):
        aid, how, sc = accts.resolve(d)
        resolution[d["txn_id"]] = {"internal_account": aid, "how": how, "score": sc}
    return {"edges": edges, "resolution": resolution, "aliases": {"vpa": dict(accts.vpa)},
            "tau": tau, "block_window_hours": block_h}


def _edge(d: dict, c: dict, match_type: str, p: float, status: str, feats: list | None = None) -> dict:
    eid = f"e_{d['txn_id']}>{c['txn_id']}"
    return {"edge_id": eid, "from_account": d["account_id"], "to_account": c["account_id"],
            "debit_txn_id": d["txn_id"], "credit_txn_id": c["txn_id"], "utr": d.get("utr_canonical") or c.get("utr_canonical"),
            "amount": float(d["amount"]), "ts_utc": d["ts_utc"], "channel": d.get("channel"), "match_type": match_type,
            "p_link": round(p, 4), "status": status, "features": dict(zip(FEATS, feats)) if feats else None,
            "debit_provenance": _prov(d), "credit_provenance": _prov(c)}


def _prov(t: dict) -> dict:
    return {"file_sha256": t["sha256"], "file_name": t["source_file"], "page": t.get("page"), "line": t.get("line")}


def utr_blind_eval(txns: pd.DataFrame, accounts: pd.DataFrame) -> dict:
    """Stress test (blueprint §5 link P/R on UTR-confirmed pairs): hide every UTR and see whether the
    amount/time/name/VPA evidence alone recovers the UTR-confirmed pairs. 'strict' counts exact pairs;
    'equivalent' also accepts a pair that swaps two transfers indistinguishable without a UTR (same
    accounts, same amount, same day), because money flow is identical either way."""
    truth_edges = [e for e in link_case(txns, accounts)["edges"] if e["match_type"] == "utr_exact"]
    truth = {(e["debit_txn_id"], e["credit_txn_id"]) for e in truth_edges}
    blind = link_case(txns, accounts, hide_utr=True)["edges"]
    acc = {(e["debit_txn_id"], e["credit_txn_id"]) for e in blind if e["match_type"] == "matched_amount_time"}
    by = {r["txn_id"]: r for r in txns.to_dict("records")}
    key = lambda d, c: (by[d]["account_id"], by[c]["account_id"], round(float(by[d]["amount"]), 2),
                        str(by[d]["ts_utc"])[:10], str(by[c]["ts_utc"])[:10])  # noqa: E731
    truth_keys = defaultdict(int)
    for d, c in truth:
        truth_keys[key(d, c)] += 1
    tp_s = len(truth & acc)
    used = defaultdict(int)
    tp_e = 0
    for d, c in acc:
        k = key(d, c)
        if used[k] < truth_keys.get(k, 0):
            used[k] += 1
            tp_e += 1
    return {"utr_confirmed_pairs": len(truth), "accepted_without_utr": len(acc),
            "strict": {"precision": round(tp_s / max(1, len(acc)), 4), "recall": round(tp_s / max(1, len(truth)), 4)},
            "equivalent": {"precision": round(tp_e / max(1, len(acc)), 4), "recall": round(tp_e / max(1, len(truth)), 4)}}
