"""Running-balance chain (blueprint §4): |B_{i-1} + c_i − d_i − B_i| ≤ 0.01.

Posting-order recovery: date-only banks print rows within a day (and up to a day off, trap 4) out of
posting order, and the scanned BoB rows are shuffled within a date (trap 6). The true order is the one
that closes the chain, so we follow it: from the current balance, take the unused row whose
(printed balance − signed amount) equals it, preferring the earliest date/display row inside the window.
A failing row is diagnosed (likely cause + suggested fix) instead of silently skipped.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from ..config import CFG

TOL = float(CFG["ingest"]["balance_tolerance"])
WINDOW = timedelta(days=int(CFG["ingest"]["reorder_window_days"]))
CONFUSABLE = {"0": "869", "8": "036", "6": "058", "9": "0", "1": "7", "7": "1", "3": "8", "5": "63"}


@dataclass
class ChainRow:
    idx: int                 # display index (0-based)
    date: datetime | None
    delta: float | None      # signed: + credit, − debit
    balance: float | None
    excluded: bool = False


@dataclass
class ChainResult:
    order: list[int]                          # display indices in posting order
    ok: dict[int, bool]                       # display idx → passes the chain
    failures: list[dict] = field(default_factory=list)
    pass_rate: float = 0.0
    repairs: list[dict] = field(default_factory=list)


def _key(x: float) -> int:
    return int(round(x * 100))


def recover_order(rows: list[ChainRow], opening: float | None) -> ChainResult:
    usable = [r for r in rows if not r.excluded and r.delta is not None and r.balance is not None]
    by_prev: dict[int, list[ChainRow]] = defaultdict(list)
    for r in usable:
        by_prev[_key(r.balance - r.delta)].append(r)
    remaining = sorted(usable, key=lambda r: (r.date or datetime.min, r.idx))
    used: set[int] = set()
    order: list[int] = []
    ok: dict[int, bool] = {}
    failures: list[dict] = []
    cur = opening
    ptr = 0

    def first_unused() -> ChainRow | None:
        nonlocal ptr
        while ptr < len(remaining) and remaining[ptr].idx in used:
            ptr += 1
        return remaining[ptr] if ptr < len(remaining) else None

    while True:
        head = first_unused()
        if head is None:
            break
        pick = None
        if cur is not None:
            cands = _cands(by_prev, cur, used, head)
            if len(cands) == 1:
                pick = cands[0]
            elif cands:
                # tie: two rows both close the chain here. Look ahead and keep the one whose chain runs
                # longest; a wrong greedy pick strands a row later (seen on ICICI NEFT batch credits).
                pick = max(cands, key=lambda r: (_lookahead(r, by_prev, used, remaining), -(r.date or datetime.min).timestamp(), -r.idx))
        if pick is not None:
            ok[pick.idx] = True
        else:
            pick = head
            ok[pick.idx] = cur is not None and abs(cur + pick.delta - pick.balance) <= TOL
            if not ok[pick.idx]:
                failures.append(diagnose(pick, cur))
        used.add(pick.idx)
        order.append(pick.idx)
        cur = pick.balance
    for r in rows:
        if r.idx not in used:
            order.append(r.idx)
            ok.setdefault(r.idx, False)
    n = len([r for r in rows if not r.excluded])
    passed = sum(1 for r in rows if not r.excluded and ok.get(r.idx))
    return ChainResult(order=order, ok=ok, failures=failures, pass_rate=passed / n if n else 1.0)


LOOKAHEAD = 40


def _cands(by_prev, cur, used, head):
    limit = (head.date + WINDOW) if (head is not None and head.date) else None
    c = [r for r in by_prev.get(_key(cur), []) if r.idx not in used and (limit is None or r.date is None or r.date <= limit)]
    return sorted(c, key=lambda r: (r.date or datetime.min, r.idx))


def _lookahead(first: ChainRow, by_prev, used: set, remaining: list) -> int:
    """Number of consecutive chain passes after taking `first`, following greedy picks, until the chain
    breaks or the earliest pending row can no longer be reached."""
    u = set(used)
    u.add(first.idx)
    cur = first.balance
    n = 0
    for _ in range(LOOKAHEAD):
        head = next((r for r in remaining if r.idx not in u), None)
        if head is None:
            return n + 1000          # consumed everything: best possible
        c = _cands(by_prev, cur, u, head)
        if not c:
            return n
        r = c[0]
        u.add(r.idx)
        cur = r.balance
        n += 1
    return n


def diagnose(r: ChainRow, prev_balance: float | None) -> dict:
    """Likely cause and a suggested fix for one failing row (B4 of the work split)."""
    out = {"idx": r.idx, "expected_balance": None, "read_balance": r.balance, "delta": None,
           "likely_cause": "unknown", "suggested_fix": None}
    if prev_balance is None or r.delta is None or r.balance is None:
        out["likely_cause"] = "column_shift" if r.delta is None or r.balance is None else "unknown"
        return out
    exp = prev_balance + r.delta
    out["expected_balance"] = round(exp, 2)
    out["delta"] = round(r.balance - exp, 2)
    # one OCR digit wrong in the balance?
    fix = _digit_fix(r.balance, exp)
    if fix:
        out["likely_cause"] = "ocr_digit"
        out["suggested_fix"] = {"field": "balance", "from": r.balance, "to": exp,
                                "explanation": f"OCR read {fix[0]} as {fix[1]}: {r.balance:,.2f} → {exp:,.2f}"}
        return out
    # one OCR digit wrong in the amount?
    amt = abs(r.delta)
    need = abs(r.balance - prev_balance)
    fix = _digit_fix(amt, need)
    if fix:
        out["likely_cause"] = "ocr_digit"
        out["suggested_fix"] = {"field": "amount", "from": amt, "to": need,
                                "explanation": f"OCR read {fix[0]} as {fix[1]}: {amt:,.2f} → {need:,.2f}"}
        return out
    if abs(abs(r.balance - prev_balance) - amt) <= TOL:
        out["likely_cause"] = "column_shift"   # debit/credit swapped
        out["suggested_fix"] = {"field": "direction", "from": "DR" if r.delta < 0 else "CR",
                                "to": "CR" if r.delta < 0 else "DR", "explanation": "amount sits in the wrong column"}
        return out
    out["likely_cause"] = "missing_row"
    out["suggested_fix"] = {"field": "row", "from": None, "to": round(r.balance - r.delta - prev_balance, 2),
                            "explanation": "a row of this signed amount is missing before this one"}
    return out


def _digit_fix(read: float, want: float) -> tuple[str, str] | None:
    a, b = f"{read:.2f}", f"{want:.2f}"
    if len(a) != len(b):
        return None
    diff = [(x, y) for x, y in zip(a, b) if x != y]
    if len(diff) == 1 and diff[0][1] in CONFUSABLE.get(diff[0][0], "") + CONFUSABLE.get(diff[0][1], ""):
        return diff[0][1], diff[0][0]  # (true digit, digit OCR read)
    return None


def ocr_variants(value: float, max_changes: int = 1) -> list[float]:
    """Single-digit OCR-confusable variants of a number (used only for OCR'd statements)."""
    s = f"{value:.2f}"
    out = []
    for i, ch in enumerate(s):
        for alt in CONFUSABLE.get(ch, ""):
            t = s[:i] + alt + s[i + 1:]
            try:
                out.append(float(t))
            except ValueError:
                pass
    return out


def repair_ocr_chain(rows: list[ChainRow], opening: float | None) -> tuple[list[ChainRow], list[dict]]:
    """Automatic OCR repair: for a row that breaks the chain, accept one confusable-digit change in its
    amount or balance only if it closes BOTH the link from the previous row and the link to some next row.
    Every change is returned as a logged correction (source = 'ocr_repair'), never applied silently."""
    res = recover_order(rows, opening)
    if not res.failures:
        return rows, []
    by_idx = {r.idx: r for r in rows}
    repairs = []
    prev_of = {}
    for k, i in enumerate(res.order):
        prev_of[i] = res.order[k - 1] if k else None
    nxt_prev = defaultdict(list)
    for r in rows:
        if r.delta is not None and r.balance is not None:
            nxt_prev[_key(r.balance - r.delta)].append(r.idx)
    for f in res.failures:
        r = by_idx[f["idx"]]
        p = prev_of.get(r.idx)
        prev_bal = opening if p is None else by_idx[p].balance
        if prev_bal is None or r.delta is None or r.balance is None:
            continue
        sign = 1 if r.delta >= 0 else -1
        options = [("balance", abs(r.delta), b) for b in ocr_variants(r.balance)] + \
                  [("amount", a, r.balance) for a in ocr_variants(abs(r.delta))]
        good = [(fld, a, b) for fld, a, b in options
                if abs(prev_bal + sign * a - b) <= TOL and (nxt_prev.get(_key(b)) or fld == "amount")]
        if len(good) == 1:
            fld, a, b = good[0]
            repairs.append({"idx": r.idx, "field": fld, "from": r.balance if fld == "balance" else abs(r.delta),
                            "to": b if fld == "balance" else a, "source": "ocr_repair"})
            r.delta, r.balance = sign * a, b
    return rows, repairs
