"""Agent-based simulator of mule typologies and look-alikes (blueprint §3, Phase 7).

75 days, ≥ 20,000 accounts in 40 worlds of 500 (≈ 8% mules). Mule typologies: rapid pass-through,
fan-in collector, round layering, dormant sleeper, ATM cash-out, crypto P2P exit, task-scam collector that
first pays small commissions back, plus a real shop that carries mule money. Look-alikes: salaried, kirana,
exporter, student, gig worker, landlord, small trader, shop. Victims file complaints (their payment UTRs
become trail roots); some rings span two cases (cross-case recurrence). Output rows use the common schema,
so M3/M4/features run unchanged. Bank layout does not exist at this level, so nothing can key on format.
Never reads the 13 sample statements.
"""
from __future__ import annotations

import random
from collections import defaultdict
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from ..config import CFG, SEED

S = CFG["simulator"]
DAYS = int(S["days"])
T0 = datetime(2026, 9, 1, 0, 0)            # IST
IST = timedelta(minutes=330)
MULE_TYPES = ["pass_through", "fan_in", "task_collector", "round_layering", "dormant_sleeper", "complicit_shop",
              "atm_cashout", "crypto_p2p"]
LEGIT_TYPES = ["salaried", "kirana", "exporter", "student", "gig_worker", "landlord", "small_trader", "shop"]


class World:
    def __init__(self, wid: int, n_accounts: int, rng: random.Random):
        self.wid, self.rng = wid, rng
        self.ev: dict[str, list] = defaultdict(list)      # account → events
        self.meta: dict[str, dict] = {}
        self.utr_seq = 0
        self.complaints: list[dict] = []
        self.n = n_accounts

    # ---------------------------------------------------------------- helpers
    def new_account(self, kind: str, role: str, label: int) -> str:
        aid = f"W{self.wid:02d}:{len(self.meta):04d}"
        r = self.rng
        precision = r.choices(["second", "decoded_hour", "date"], [0.45, 0.45, 0.10])[0]
        opened = T0 - timedelta(days=r.randint(400, 4000))
        self.meta[aid] = {"account_id": aid, "kind": kind, "role": role, "label": label, "precision": precision,
                          "kyc_open": opened.date(), "kyc_known": r.random() < 0.3, "dormant_since": None,
                          "holder": f"HOLDER {aid}", "vpa": f"u{self.wid}x{len(self.meta)}@ybl"}
        return aid

    def utr(self, t: datetime) -> str:
        self.utr_seq += 1
        return f"{t.year % 10}{t.timetuple().tm_yday:03d}{t.hour:02d}{(self.wid * 9973 + self.utr_seq) % 1000000:06d}"

    def tx(self, aid: str, t: datetime, direction: str, amount: float, channel: str = "UPI", cp: str | None = None,
           utr: str | None = None, exit_type: str | None = None, atm: str | None = None, narr: str = "") -> None:
        if t < T0 or t >= T0 + timedelta(days=DAYS) or amount <= 0:
            return
        self.ev[aid].append({"t": t, "direction": direction, "amount": round(float(amount), 2), "channel": channel,
                             "cp": cp, "utr": utr, "exit_type": exit_type, "atm_id": atm, "narration_raw": narr})

    def transfer(self, a: str, b: str, t: datetime, amount: float, channel: str = "IMPS", lag_min: float | None = None) -> str:
        u = self.utr(t)
        lag = lag_min if lag_min is not None else (self.rng.uniform(0, 3) if channel in ("IMPS", "UPI") else self.rng.uniform(5, 180))
        self.tx(a, t, "DR", amount, channel, cp=b, utr=u)
        self.tx(b, t + timedelta(minutes=lag), "CR", amount, channel, cp=a, utr=u)
        return u

    def ext(self, aid: str, t: datetime, direction: str, amount: float, channel: str = "UPI", who: str | None = None, **kw):
        self.tx(aid, t, direction, amount, channel, cp=who or f"EXT{self.rng.randint(0, 10 ** 7)}", **kw)

    def rt(self, day0: int = 0, day1: int = DAYS, night: float = 0.1) -> datetime:
        r = self.rng
        d = r.randint(day0, max(day0, day1 - 1))
        h = r.choice([22, 23, 0, 1, 2, 3, 4, 5]) if r.random() < night else r.randint(8, 21)
        return T0 + timedelta(days=d, hours=h, minutes=r.randint(0, 59), seconds=r.randint(0, 59))


# ---------------------------------------------------------------- legit personas
def legit(w: World, kind: str, a: str) -> None:
    r = w.rng
    if kind == "salaried":
        sal = r.choice([25000, 35000, 52000, 80000, 120000])
        for m in range(3):
            w.ext(a, T0 + timedelta(days=30 * m + 1, hours=10), "CR", sal, "NEFT", who="EMPLOYER")
            w.ext(a, T0 + timedelta(days=30 * m + 3, hours=11), "DR", r.choice([8000, 12000, 15000, 20000]), "IMPS", who="LANDLORD")
            for _ in range(r.randint(1, 3)):
                w.ext(a, w.rt(30 * m, 30 * m + 29), "DR", r.choice([2000, 3000, 5000, 10000]), "ATM", exit_type="cash_atm",
                      atm=f"ATM{r.randint(1, 40):04d}")
        for _ in range(r.randint(20, 90)):
            w.ext(a, w.rt(night=0.08), "DR", round(r.uniform(50, 4000), 2), "UPI", who=f"MERCHANT{r.randint(1, 30)}")
    elif kind in ("kirana", "shop"):
        regulars = [f"CUST{w.wid}_{a}_{i}" for i in range(r.randint(40, 200))]
        per_day = r.randint(5, 30) if kind == "kirana" else r.randint(2, 8)
        for d in range(DAYS):
            for _ in range(max(0, int(r.gauss(per_day, per_day / 3)))):
                who = r.choice(regulars) if r.random() < 0.4 else None
                lo, hi = (10, 1500) if kind == "kirana" else (99, 2500)
                w.ext(a, T0 + timedelta(days=d, hours=r.randint(8, 21), minutes=r.randint(0, 59)), "CR",
                      round(r.uniform(lo, hi)), "UPI", who=who)
        sup = [f"SUPPLIER{w.wid}_{i}" for i in range(r.randint(2, 4))]
        for wk in range(DAYS // 7):
            w.ext(a, T0 + timedelta(days=7 * wk + 2, hours=12), "DR", round(r.uniform(0.3, 0.7) * per_day * 7 * (700 if kind == "kirana" else 900), -1),
                  "NEFT", who=r.choice(sup))
    elif kind == "exporter":
        buyer = "FOREIGN BUYER"
        vendors = [f"VENDOR{w.wid}_{i}" for i in range(r.randint(2, 4))]
        for _ in range(r.randint(2, 5)):
            t = w.rt()
            amt = r.choice([500000, 1000000, 1500000, 2000000])
            w.ext(a, t, "CR", amt, "RTGS", who=buyer)
            for _ in range(r.randint(2, 4)):
                w.ext(a, t + timedelta(days=r.randint(1, 5)), "DR", r.choice([100000, 200000, 250000, 300000]), "RTGS",
                      who=r.choice(vendors))
    elif kind == "student":
        for m in range(3):
            w.ext(a, T0 + timedelta(days=30 * m + r.randint(0, 5), hours=r.randint(9, 20)), "CR", r.choice([2000, 3000, 5000, 10000]),
                  "UPI", who="PARENT")
        for _ in range(r.randint(10, 60)):
            w.ext(a, w.rt(night=0.35), "DR", round(r.uniform(20, 900)), "UPI", who=f"MERCHANT{r.randint(1, 30)}")
    elif kind == "gig_worker":
        plats = [f"PLATFORM{i}" for i in range(r.randint(2, 4))]
        for d in range(DAYS):
            if r.random() < 0.8:
                w.ext(a, T0 + timedelta(days=d, hours=r.randint(18, 23)), "CR", round(r.uniform(300, 2000)), "IMPS", who=r.choice(plats))
        for _ in range(r.randint(30, 90)):
            w.ext(a, w.rt(night=0.3), "DR", round(r.uniform(50, 3000)), "UPI", who=f"MERCHANT{r.randint(1, 30)}")
        for _ in range(r.randint(2, 6)):
            w.ext(a, w.rt(), "DR", r.choice([2000, 5000, 10000]), "ATM", exit_type="cash_atm", atm=f"ATM{r.randint(1, 40):04d}")
    elif kind == "landlord":
        tenants = [f"TENANT{w.wid}_{a}_{i}" for i in range(r.randint(2, 6))]
        own = f"OWN-OTHER-{a}"
        for m in range(3):
            tot = 0
            for tnt in tenants:
                rent = r.choice([8000, 10000, 12000, 15000, 20000, 25000])
                tot += rent
                w.ext(a, T0 + timedelta(days=30 * m + r.randint(1, 6), hours=r.randint(9, 20)), "CR", rent, "UPI", who=tnt)
            w.ext(a, T0 + timedelta(days=30 * m + 8, hours=11), "DR", round(tot * r.uniform(0.6, 0.95), -3), "NEFT", who=own)
    elif kind == "small_trader":
        custs = [f"BUYER{w.wid}_{a}_{i}" for i in range(r.randint(10, 60))]
        sups = [f"SUPP{w.wid}_{a}_{i}" for i in range(r.randint(2, 6))]
        for _ in range(r.randint(30, 120)):
            w.ext(a, w.rt(), "CR", round(r.uniform(500, 50000)), r.choice(["UPI", "IMPS", "NEFT"]), who=r.choice(custs))
        for _ in range(r.randint(10, 40)):
            w.ext(a, w.rt(), "DR", round(r.uniform(2000, 80000)), r.choice(["NEFT", "IMPS"]), who=r.choice(sups))


def background_noise(w: World, a: str, n: tuple = (3, 15)) -> None:
    r = w.rng
    for _ in range(r.randint(*n)):
        w.ext(a, w.rt(night=0.2), "DR", round(r.uniform(50, 2500)), "UPI", who=f"MERCHANT{r.randint(1, 30)}")


# ---------------------------------------------------------------- fraud rings
def ring(w: World, ring_id: int, victims: list[str], legit_pool: list[str], case_ids: list[str]) -> list[str]:
    r = w.rng
    mules = []
    start = r.randint(5, 35)
    # layer 1
    l1_kind = r.choice(["pass_through", "fan_in", "task_collector"])
    L1 = [w.new_account(l1_kind if i == 0 else r.choice(["pass_through", "fan_in", "task_collector"]), "L1", 1)
          for i in range(r.randint(1, 3))]
    L2 = [w.new_account(r.choice(["round_layering", "round_layering", "dormant_sleeper", "complicit_shop"]), "L2", 1)
          for _ in range(r.randint(2, 3))]
    L3 = [w.new_account(r.choice(["atm_cashout", "crypto_p2p"]), "L3", 1) for _ in range(r.randint(1, 2))]
    mules = L1 + L2 + L3
    for m in L1:
        w.meta[m]["kyc_open"] = (T0 + timedelta(days=start - r.randint(7, 40))).date()
    for m in L2:
        if w.meta[m]["kind"] == "dormant_sleeper":
            w.meta[m]["dormant_since"] = (T0 - timedelta(days=r.randint(400, 1200))).date()
            w.meta[m]["kyc_open"] = (T0 - timedelta(days=r.randint(1500, 3000))).date()
        if w.meta[m]["kind"] == "complicit_shop":
            legit(w, "shop", m)
    for m in mules:
        if w.meta[m]["kind"] not in ("complicit_shop", "dormant_sleeper"):
            background_noise(w, m)
    night = r.uniform(0.1, 0.6)
    split_case = len(case_ids) > 1
    # victims pay L1
    for vi, v in enumerate(victims):
        case = case_ids[vi % len(case_ids)] if split_case else case_ids[0]
        tgt = r.choice(L1)
        if w.meta[tgt]["kind"] == "task_collector":
            for _ in range(r.randint(1, 3)):     # small commissions paid back first
                w.transfer(tgt, v, w.rt(start, start + 5, night), r.choice([500, 800, 1000, 1300, 1500]), "UPI")
        pays = []
        for _ in range(r.randint(1, 6)):
            t = w.rt(start, min(DAYS - 10, start + 30), night)
            amt = r.choice([r.randint(1, 40) * 2500, r.randint(5, 200) * 1000, round(r.uniform(5000, 150000), -2)])
            u = w.transfer(v, tgt, t, amt, r.choice(["IMPS", "UPI", "NEFT", "RTGS"] if amt > 200000 else ["IMPS", "UPI", "NEFT"]))
            pays.append({"utr": u, "amount": amt, "ts_local": t.strftime("%Y-%m-%dT%H:%M:%S")})
        w.complaints.append({"case": case, "victim_account": v, "victim_txns": pays,
                             "total_loss": sum(p["amount"] for p in pays), "ring": ring_id})
    w.forward_plan = getattr(w, "forward_plan", [])
    w.forward_plan.append((L1, L2, L3, night))
    return mules


def forward(w: World, L1: list, L2: list, L3: list, night: float) -> None:
    """Replay mule accounts' inflows in time order and forward money on, layer by layer."""
    r = w.rng
    for layer, nxt in ((L1, L2), (L2, L3)):
        for m in layer:
            kind = w.meta[m]["kind"]
            cr = sorted([e for e in w.ev[m] if e["direction"] == "CR" and e["cp"] and not str(e["cp"]).startswith(("EXT", "CUST"))],
                        key=lambda e: e["t"])
            for e in cr:
                if kind in ("pass_through", "task_collector", "fan_in"):
                    keep = r.uniform(0.01, 0.04)
                    total = e["amount"] * (1 - keep)
                    parts = r.randint(1, 3)
                    delay0 = r.uniform(5, 120) if kind != "fan_in" else r.uniform(60, 60 * 30)
                    for k in range(parts):
                        amt = round(total / parts + r.uniform(-500, 500), -1) if parts > 1 else round(total, -1)
                        w.transfer(m, r.choice(nxt), e["t"] + timedelta(minutes=delay0 + k * r.uniform(2, 30)), max(100, amt),
                                   r.choice(["IMPS", "UPI", "NEFT"]))
                else:   # L2: round / near-threshold chunks after hours or days
                    total = e["amount"] * r.uniform(0.9, 0.99)
                    t = e["t"] + timedelta(hours=r.uniform(1, 40))
                    while total > 1000:
                        chunk = min(total, r.choice([49999, 49000, 99000, 49999, 25000, 199999, 50000]))
                        chunk = r.choice([chunk, 49999]) if total > 49999 else round(total, -3) or total
                        w.transfer(m, r.choice(nxt), t, chunk, r.choice(["IMPS", "NEFT", "UPI"]))
                        total -= chunk
                        t += timedelta(minutes=r.uniform(3, 90))
                if kind == "dormant_sleeper" and not any("REACTIVAT" in x["narration_raw"] for x in w.ev[m]):
                    first = min((x["t"] for x in w.ev[m]), default=None)
                    if first:
                        w.tx(m, first - timedelta(hours=2), "CR", 0.01, "KYC", cp="BRANCH",
                             narr="KYC UPDATE - ACCOUNT REACTIVATED")
    # layer 3 exits
    for m in L3:
        kind = w.meta[m]["kind"]
        cr = sorted([e for e in w.ev[m] if e["direction"] == "CR" and e["cp"] in w.meta], key=lambda e: e["t"])
        atms = [f"ATM{r.randint(1, 60):04d}" for _ in range(r.randint(2, 4))]
        for e in cr:
            total = e["amount"] * r.uniform(0.95, 0.995)
            t = e["t"] + timedelta(hours=r.uniform(0.5, 20))
            while total > 500:
                if kind == "atm_cashout":
                    amt = min(total, r.choice([10000, 20000, 10000]))
                    if r.random() < 0.08:
                        w.ext(m, t, "DR", round(total, -3) or total, "CHEQUE", who="SELF", exit_type="self_cheque")
                        break
                    w.ext(m, t, "DR", amt, "ATM", who="ATM", exit_type="cash_atm", atm=r.choice(atms))
                else:
                    amt = min(total, r.choice([49999, 35000, 15000, 50000, 4925, 7880, 14999]))
                    w.ext(m, t, "DR", amt, "IMPS", exit_type="crypto_p2p")
                total -= amt
                t += timedelta(minutes=r.uniform(5, 60 if kind == "atm_cashout" else 30))
        if kind == "crypto_p2p":                    # P2P buyers also pay in
            for _ in range(r.randint(10, 60)):
                w.ext(m, w.rt(night=night), "CR", r.choice([5000, 8000, 20000]), "UPI")


def simulate(n_worlds: int | None = None, n_accounts: int | None = None, seed: int = SEED) -> dict:
    n_worlds = n_worlds or int(S["worlds"])
    per = (n_accounts or int(S["accounts"])) // n_worlds
    rows, metas, complaints = [], [], []
    for wid in range(n_worlds):
        rng = random.Random(seed * 1000 + wid)
        w = World(wid, per, rng)
        n_mules_target = int(round(per * float(S["mule_share"])))
        legit_kinds = rng.choices(LEGIT_TYPES, [30, 8, 3, 10, 10, 5, 15, 5], k=per)
        # victims + rings
        mules = []
        rid = 0
        victims_all = []
        while len(mules) < n_mules_target - 3:
            nv = rng.randint(4, 14)
            vs = [w.new_account("victim", "victim", 0) for _ in range(nv)]
            for v in vs:
                legit(w, "salaried", v)
            victims_all += vs
            cases = [f"W{wid:02d}-C{rid}"] if rng.random() > 0.3 else [f"W{wid:02d}-C{rid}a", f"W{wid:02d}-C{rid}b"]
            mules += ring(w, rid, vs, [], cases)
            rid += 1
        for L1, L2, L3, night in w.forward_plan:
            forward(w, L1, L2, L3, night)
        # look-alikes fill the world
        while len(w.meta) < per:
            k = legit_kinds[len(w.meta) % len(legit_kinds)]
            a = w.new_account(k, "legit", 0)
            legit(w, k, a)
        # innocent counterparties of mules: mules sometimes buy from shops / pay rent (taint reaches them)
        shops = [a for a, m in w.meta.items() if m["kind"] in ("shop", "kirana", "small_trader", "landlord")]
        for m in mules:
            if shops and rng.random() < 0.5:
                for _ in range(rng.randint(1, 3)):
                    w.transfer(m, rng.choice(shops), w.rt(20, DAYS), rng.choice([499, 999, 1500, 5000, 12000]), "UPI")
        rows += finalize(w)
        metas += list(w.meta.values())
        for i, c in enumerate(w.complaints):
            c["file"] = f"complaint_{wid:02d}{i:04d}_V{i}.md"
            c["ack_no"] = f"SIM{wid:02d}{i:06d}"
            complaints.append(c)
    df = pd.DataFrame(rows)
    meta = pd.DataFrame(metas)
    return {"txns": df, "accounts": meta, "complaints": complaints}


def finalize(w: World) -> list[dict]:
    """Order, apply the account's timestamp precision (as a parser would), compute balances, add IDs."""
    out = []
    for aid, evs in w.ev.items():
        m = w.meta[aid]
        evs.sort(key=lambda e: e["t"])
        bal, low = 0.0, 0.0
        for e in evs:
            bal += e["amount"] if e["direction"] == "CR" else -e["amount"]
            low = min(low, bal)
        opening = round(-low + w.rng.uniform(200, 20000), 2)
        m["opening_balance"] = opening
        bal = opening
        for k, e in enumerate(evs, 1):
            bal = round(bal + (e["amount"] if e["direction"] == "CR" else -e["amount"]), 2)
            t_ist = e["t"]
            prec = m["precision"]
            if prec == "decoded_hour":
                t_ist = t_ist.replace(minute=0, second=0) if e["channel"] in ("UPI", "IMPS") else t_ist.replace(hour=0, minute=0, second=0)
                p = "decoded_hour" if e["channel"] in ("UPI", "IMPS") else "date"
            elif prec == "date":
                t_ist = t_ist.replace(hour=0, minute=0, second=0)
                p = "date"
            else:
                p = "second"
            cp = e["cp"]
            internal = cp in w.meta
            out.append({
                "txn_id": f"{aid}:{k}", "account_id": aid, "statement_id": aid, "posting_order": k, "display_row": k,
                "ts_utc": (t_ist - IST).strftime("%Y-%m-%dT%H:%M:%SZ"), "ts_precision": p, "direction": e["direction"],
                "amount": e["amount"], "balance": bal, "channel": e["channel"], "utr_canonical": e["utr"],
                "cp_name": (w.meta[cp]["holder"] if internal else (cp if cp and not cp.startswith("EXT") else None)),
                # real UPI narrations carry the payer's VPA, so external UPI counterparties get one too; without it every
                # customer of a shop collapsed into one or two keys and many distinct senders looked like a mule signal
                "cp_vpa": (w.meta[cp]["vpa"] if internal else (cp.lower() + "@oksim" if cp else None)) if e["channel"] == "UPI" else None,
                "cp_account_masked": None, "atm_id": e["atm_id"], "exit_type": e["exit_type"],
                "narration_raw": e["narration_raw"], "excluded": False, "sha256": f"sim-{w.wid}",
                "source_file": f"sim-world-{w.wid}", "page": None, "line": k, "ts_local": t_ist.strftime("%Y-%m-%dT%H:%M:%S"),
            })
    return out
