"""Complaints and NCRP exports (work split B5; traps 7 and 8).

- complaint_*.md: complainant, victim account, category, victim transactions (UTRs = trail roots), indicators.
- NCRP money-trail workbooks (12–13 sheets): every sheet normalised with its sheet type; header-only sheets
  kept as empty; '.xlsx' files that are really HTML portal pages are detected by magic bytes, logged, skipped.
- records_*.csv complaint registers: cells holding several UTRs and amounts are exploded as aligned pairs.
"""
from __future__ import annotations

import csv
import io
import re
from pathlib import Path

import openpyxl

from ..config import CFG
from ..normalize.values import canon_utr, decode_utr, parse_amount, parse_datetime, utr_form

SHEET_TYPES = {
    "money transfer to": "transfer", "transaction put on hold": "hold", "others less then 500": "small",
    "withdrawal through atm": "atm", "cash withdrawal through cheque": "cheque", "other": "other", "aeps": "aeps",
    "withdrawal through pos": "pos", "refund completed": "refund", "old transaction": "old",
    "waiting merchant response": "merchant_wait", "vasp withdrawal": "vasp", "withdrawal through csps": "csp",
    "security put on hold": "security_hold", "security sold (put on hold)": "security_sold",
}


def is_html_masquerade(p: Path) -> bool:
    """A real .xlsx is a ZIP (PK\\x03\\x04). Portal error pages saved as .xlsx are HTML text."""
    with open(p, "rb") as f:
        head = f.read(8)
    return not head.startswith(b"PK\x03\x04")


# ------------------------------------------------------------------ complaint markdown
def parse_complaint_md(p: Path) -> dict:
    text = p.read_text(encoding="utf-8")
    ack = re.search(r"Complaint\s+(\d{14})", text)
    out = {"file": p.name, "ack_no": ack.group(1) if ack else None, "victim_txns": [], "indicators": []}
    m = re.search(r"\*\*Complainant:\*\*\s*(.+?)\s*·\s*\*\*Category:\*\*\s*(.+)", text)
    if m:
        out["complainant"], out["category"] = m.group(1).strip(), m.group(2).strip()
    m = re.search(r"\*\*Victim account:\*\*\s*(.+?)\s+(\d{6,20})\s*\(IFSC\s*([A-Z0-9]{11})\)", text)
    if m:
        out["victim_bank"], out["victim_account"], out["victim_ifsc"] = m.group(1).strip(), m.group(2), m.group(3)
    m = re.search(r"\*\*Total reported loss:\*\*\s*₹?([\d,]+)", text)
    if m:
        out["total_loss"] = parse_amount(m.group(1))[0]
    for row in re.finditer(r"^\|\s*(\d+)\s*\|(.+)\|\s*$", text, re.M):
        cells = [c.strip() for c in row.group(2).split("|")]
        if len(cells) < 5:
            continue
        when, mode, utr, amt, ben = cells[:5]
        ts, prec = parse_datetime(when)
        u = canon_utr(utr)
        out["victim_txns"].append({
            "seq": int(row.group(1)), "ts_local": ts.strftime("%Y-%m-%dT%H:%M:%S") if ts else None, "precision": prec,
            "mode": mode.upper(), "utr": u, "utr_form": utr_form(u), "amount": parse_amount(amt)[0],
            "beneficiary": ben, "provenance": {"file_name": p.name, "line": text[: row.start()].count("\n") + 1},
        })
    ind = re.search(r"\*\*Suspect indicators given by complainant:\*\*\s*(.+)", text)
    if ind:
        for tok in [t.strip() for t in ind.group(1).split(";")]:
            out["indicators"] += classify_indicator(tok)
    return out


def classify_indicator(tok: str) -> list[dict]:
    res = []
    for m in re.finditer(r"[A-Za-z0-9._-]+@[A-Za-z]+(?![.\w])", tok):
        res.append({"type": "vpa", "value": m.group(0).lower(), "raw": tok})
    for m in re.finditer(r"(?<![\w.@])((?:[a-z0-9-]+\.)+(?:com|app|net|in|org|club|xyz|me|io))(?![\w])", tok, re.I):
        if "t.me" in m.group(1).lower():
            continue
        res.append({"type": "domain", "value": m.group(1).lower(), "raw": tok})
    digits = re.sub(r"\D", "", tok)
    if re.search(r"whatsapp|phone|mobile|\+91|^\s*\d", tok, re.I) and len(digits) >= 10 and "@" not in tok:
        res.append({"type": "phone", "value": "+91" + digits[-10:], "raw": tok})
    for m in re.finditer(r"t\.me/([A-Za-z0-9_]+)|(?:^|\s)@([A-Za-z0-9_]{4,})(?![.\w@])", tok):
        h = m.group(1) or m.group(2)
        res.append({"type": "telegram", "value": h.lower(), "raw": tok})
    if not res:
        res.append({"type": "other", "value": tok, "raw": tok})
    return res


# ------------------------------------------------------------------ NCRP workbooks
def _ncrp_dt(v):
    """'18/09/2026 02:44:11 PM' and the portal's broken '26/10/2026 05:45:AM'."""
    if v is None:
        return None
    s = str(v).strip().replace(":AM", " AM").replace(":PM", " PM")
    dt, _ = parse_datetime(s)
    return dt


def _strip_prefix(v, prefix_rx: str):
    if v is None:
        return None
    return re.sub(prefix_rx, "", str(v)).strip() or None


def read_ncrp_workbook(p: Path, pseudo=None) -> dict:
    """Normalise every sheet. pseudo: optional function(value, kind) applied to personal fields (step 0)."""
    if is_html_masquerade(p):
        return {"file": p.name, "skipped": "html_masquerade", "rows": []}
    P = pseudo or (lambda v, k: v)
    wb = openpyxl.load_workbook(p, read_only=True, data_only=True)
    rows = []
    sheets = {}
    for ws in wb.worksheets:
        stype = SHEET_TYPES.get(ws.title.strip().lower(), "unknown")
        it = ws.iter_rows(values_only=True)
        hdr = next(it, None)
        if not hdr:
            continue
        hdr = [str(h).strip() if h is not None else "" for h in hdr]
        n = 0
        for li, r in enumerate(it, start=2):
            d = dict(zip(hdr, r))
            if all(v in (None, "") for v in r):
                continue
            n += 1
            rows.append(_ncrp_row(d, stype, ws.title, li, p.name, P))
        sheets[ws.title] = n
    return {"file": p.name, "sheets": sheets, "rows": rows}


def _amt(v) -> float | None:
    """NCRP amount cell → Rs, or None when the cell actually holds an identifier (privacy: never kept raw)."""
    a = parse_amount(v)[0]
    return None if a is not None and abs(a) >= float(CFG["privacy"]["max_amount"]) else a


def _ncrp_row(d: dict, stype: str, sheet: str, line: int, fname: str, P) -> dict:
    g = lambda *ks: next((d[k] for k in ks if k in d and d[k] not in (None, "")), None)  # noqa: E731
    from_acct = g("Account No./ (Wallet /PG/PA) Id", "Account No.")
    in_utr = canon_utr(g("Transaction Id / UTR Number"))
    out_utr = canon_utr(g("Transaction ID / UTR Number")) if "Transaction ID / UTR Number" in d else None
    to_acct = g("Account No") if stype in ("transfer", "cheque", "csp") else None
    amount = _amt(g("Transaction Amount", "Withdrawal Amount", "Put on hold Amount"))
    disputed = _amt(g("Disputed Amount"))
    when = _ncrp_dt(g("Transaction Date", "Withdrawal Date & Time", "Withdrawal Date", "Put on hold Date", "Date"))
    action = _ncrp_dt(g("Date of Action"))
    layer = g("Layer")
    try:
        layer = int(layer) if layer is not None else None
    except (TypeError, ValueError):
        layer = None
    return {
        "ack_no": P(g("Acknowledgement No."), "ack"), "sheet": sheet, "sheet_type": stype, "layer": layer,
        "from_account": P(from_acct, "acct"), "in_utr": P(in_utr, "utr"), "out_utr": P(out_utr, "utr"),
        "to_account": P(to_acct, "acct"), "to_ifsc": g("Ifsc Code", "IFSC Code"), "to_bank": g("Bank/FIs", "Beneficiary Bank"),
        "ts_local": when.strftime("%Y-%m-%dT%H:%M:%S") if when else None,
        "action_local": action.strftime("%Y-%m-%dT%H:%M:%S") if action else None,
        "amount": amount, "disputed_amount": disputed,
        "atm_id": _strip_prefix(g("ATM ID"), r"^\s*ATM ID\s*:-\s*"),
        "atm_place": _strip_prefix(g("Place/Location of ATM"), r"^\s*Place of ATM\s*:-\s*"),
        "remarks": P(g("Remarks"), "text"), "action_by": g("Action Taken By bank", "Action Taken By VASP"),
        "in_utr_form": utr_form(in_utr),
        "out_utr_form": utr_form(out_utr),
        "provenance": {"file_name": fname, "sheet": sheet, "line": line},
    }


def _form_only(v):
    return utr_form(canon_utr(v)) if v else None


# ------------------------------------------------------------------ records_*.csv (trap 8)
def explode_records(text: str, fname: str, pseudo=None) -> tuple[list[dict], list[dict]]:
    """One cell can hold several UTRs and several amounts separated by spaces: explode as aligned pairs.
    Rows whose UTR and amount counts differ are logged (and their UTRs kept without amounts)."""
    P = pseudo or (lambda v, k: v)
    out, log = [], []
    rd = csv.DictReader(io.StringIO(text))
    for li, r in enumerate(rd, start=2):
        utrs = [u for u in re.split(r"[\s,;]+", str(r.get("Transaction ID / UTR Number") or "").strip()) if u]
        amts = [a for a in re.split(r"\s+", str(r.get("Amount") or "").strip()) if a]
        vals = [_amt(a) for a in amts]
        if len(utrs) != len(vals):
            log.append({"file": fname, "line": li, "utr_count": len(utrs), "amount_count": len(vals)})
        for k, u in enumerate(utrs):
            cu = canon_utr(u)
            out.append({
                "ack_no": P(r.get("Acknowledgement No."), "ack"), "utr": P(cu, "utr"), "utr_form": utr_form(cu),
                "amount": vals[k] if len(utrs) == len(vals) else None, "bank": r.get("Bank / Wallet / Merchant"),
                "account": P(r.get("Account ID"), "acct"), "complainant": P(r.get("Name & Mobile No. of Complainant"), "text"),
                "district": r.get("District / Police Station"), "entry_date": r.get("Entry Date"),
                "status": r.get("Current Status"), "entry_by": P(r.get("Entry By"), "text"),
                "action_by": P(r.get("Action Taken By"), "text"),
                "provenance": {"file_name": fname, "line": li, "pair": k},
            })
    return out, log
