"""Raw table + column mapping → common-schema transactions (blueprint Phase 2), with posting order,
balance chain, UTR decode (trap 4), M2 narration entities and full provenance."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import timedelta

import numpy as np

from ..config import CFG
from ..ingest.mapper import (LAMBDA, ROLES, candidate_mappings, load_mapper, mapping_logp, table_feature_rows,
                             NUM_FEATS)
from ..ingest.readers import RawTable
from .balance import ChainRow, recover_order, repair_ocr_chain
from .narration import canon_name, exit_type, parse_narration
from .values import (canon_utr, decode_utr, find_utrs, ist_to_utc, iso_z, parse_amount, parse_datetime, utr_form)

FLAG_DAYS = int(CFG["ingest"]["utr_date_flag_days"])
GATE = float(CFG["ingest"]["balance_pass_gate"])


@dataclass
class Built:
    txns: list[dict]
    chain_rows: list[ChainRow]
    amount_mode: str
    date_format: str
    warnings: list[str] = field(default_factory=list)


def _cell(row, roles, role):
    for j, r in enumerate(roles):
        if r == role and j < len(row.cells):
            return row.cells[j], j
    return None, None


def detect_amount_mode(table: RawTable, roles: list[str]) -> str:
    if "debit" in roles and "credit" in roles:
        mode = "debit_credit"
    elif "amount" in roles and "drcr" in roles:
        mode = "amount_drcr"
    elif "amount" in roles:
        vals = [r.cells[roles.index("amount")] for r in table.rows[:200]]
        if any(parse_amount(v)[1] for v in vals):
            mode = "suffix"
        else:
            mode = "signed"
    else:
        mode = "unknown"
    if mode == "debit_credit" and "balance" in roles:
        bal = [r.cells[roles.index("balance")] for r in table.rows[:50]]
        if sum(1 for v in bal if parse_amount(v)[1]) > len(bal) / 2:
            mode = "suffix"   # PNB-style "24,822.40 Cr." balances
    return mode


def build(table: RawTable, roles: list[str], statement_id: str, sha: str, overrides: dict | None = None,
          parse_text: bool = True) -> Built:
    overrides = overrides or {}
    meta = table.meta
    mode = detect_amount_mode(table, roles)
    txns, chain = [], []
    date_fmt = None
    for i, row in enumerate(table.rows):
        dt_v, _ = _cell(row, roles, "datetime")
        d_v, _ = _cell(row, roles, "txn_date")
        t_v, _ = _cell(row, roles, "time")
        vd_v, _ = _cell(row, roles, "value_date")
        ts, prec = parse_datetime(dt_v) if dt_v not in (None, "") else parse_datetime(d_v)
        if ts is None and vd_v:
            ts, prec = parse_datetime(vd_v)
        if ts is not None and t_v and prec == "date":
            tt = re.match(r"(\d{1,2}):(\d{2})(?::(\d{2}))?", str(t_v))
            if tt:
                ts = ts.replace(hour=int(tt.group(1)), minute=int(tt.group(2)), second=int(tt.group(3) or 0))
                prec = "second" if tt.group(3) else "minute"
        if date_fmt is None and (dt_v or d_v):
            date_fmt = _fmt_of(str(dt_v or d_v))
        vdate, _ = parse_datetime(vd_v) if vd_v else (None, None)
        # amount + direction
        amount, direction = None, None
        if mode in ("debit_credit", "suffix") and "debit" in roles:
            dv = parse_amount(_cell(row, roles, "debit")[0])[0]
            cv = parse_amount(_cell(row, roles, "credit")[0])[0]
            if dv and abs(dv) > 0:
                amount, direction = abs(dv), "DR"
            elif cv and abs(cv) > 0:
                amount, direction = abs(cv), "CR"
        elif mode == "amount_drcr":
            av = parse_amount(_cell(row, roles, "amount")[0])[0]
            flag = str(_cell(row, roles, "drcr")[0] or "").strip().upper()
            if av is not None:
                amount = abs(av)
                direction = "DR" if flag.startswith("D") else ("CR" if flag.startswith("C") else None)
        elif mode in ("signed", "suffix"):
            av, suf = parse_amount(_cell(row, roles, "amount")[0])
            if av is not None:
                amount = abs(av)
                direction = ("DR" if suf == "DR" else "CR") if suf else ("DR" if av < 0 else "CR")
        bv, bsuf = parse_amount(_cell(row, roles, "balance")[0])
        balance = (-bv if bsuf == "DR" else bv) if bv is not None else None
        narr, _ = _cell(row, roles, "narration")
        narr = re.sub(r"\s+", " ", str(narr or "")).strip()
        ref, _ = _cell(row, roles, "ref")
        ent = parse_narration(narr, meta.get("bank")) if parse_text else {}
        utr = canon_utr(ref) if ref and utr_form(canon_utr(ref)) else None
        if not utr:
            utr = ent.get("utr") if utr_form(ent.get("utr")) else None
        if not utr:
            cands = [u for u in find_utrs(narr) if utr_form(u)]
            acct = re.sub(r"\D", "", str(meta.get("account_no") or ""))
            cands = [u for u in cands if u != acct.lstrip("0")]
            utr = cands[0] if cands else None
        dec, dec_hour = decode_utr(utr, ts.year if ts else 2026)
        flags = []
        if ts is not None and dec is not None:
            if abs((dec.date() - ts.date()).days) > FLAG_DAYS:
                flags.append("utr_date_mismatch")
            elif prec == "date" and dec_hour is not None:
                ts = ts.replace(hour=dec_hour)
                prec = "decoded_hour"
        chan = ent.get("channel_norm", "OTHER")
        if chan == "OTHER" and utr:
            chan = {"rrn": "IMPS", "neft": "NEFT", "rtgs": "RTGS"}[utr_form(utr)]
        cell_ref = None
        if row.cell_refs:
            cell_ref = row.cell_refs[0].rstrip("0123456789") + "…" + row.cell_refs[-1]
        t = {
            "display_row": i + 1, "source_file": table.file.name, "sha256": sha, "page": row.page, "line": row.line,
            "cell": cell_ref, "account_no": str(meta.get("account_no") or ""), "bank": meta.get("bank"),
            "ifsc": meta.get("ifsc"), "holder": meta.get("holder"), "statement_id": statement_id,
            "ts_local": ts.strftime("%Y-%m-%dT%H:%M:%S") if ts else None, "ts_utc": iso_z(ist_to_utc(ts)),
            "ts_precision": prec, "value_date": vdate.strftime("%Y-%m-%d") if vdate else None,
            "direction": direction, "amount": amount, "balance": balance, "channel": chan,
            "utr_raw": str(ref).strip() if ref else (ent.get("utr") or None), "utr_canonical": utr,
            "utr_decoded_date": dec.strftime("%Y-%m-%d") if dec else None,
            "cp_name": canon_name(ent.get("name")), "cp_account_masked": ent.get("acct_mask"),
            "cp_ifsc": ent.get("ifsc"), "cp_vpa": (ent.get("vpa") or "").lower() or None, "cp_bank": ent.get("bank"),
            "atm_id": ent.get("atm"), "purpose": ent.get("purpose"), "narration_raw": narr,
            "narration_source": ent.get("_source"),
            "exit_type": exit_type(narr, chan, direction or ""), "flags": flags,
            "excluded": False, "corrections": [],
        }
        txns.append(t)
        delta = None if amount is None or direction is None else (amount if direction == "CR" else -amount)
        chain.append(ChainRow(idx=i, date=ts, delta=delta, balance=balance, excluded=t["excluded"]))
    return Built(txns, chain, mode, date_fmt or "unknown")


def _fmt_of(s: str) -> str:
    s = s.strip()
    pats = [(r"^\d{2}/\d{2}/\d{4} \d{2}:\d{2}:\d{2}", "dd/mm/yyyy HH:MM:SS"), (r"^\d{2}-\d{2}-\d{4} \d{2}:\d{2}", "dd-mm-yyyy HH:MM"),
            (r"^\d{2}/\d{2}/\d{4}$", "dd/mm/yyyy"), (r"^\d{2}/\d{2}/\d{2}$", "dd/mm/yy"), (r"^\d{2}-\d{2}-\d{4}$", "dd-mm-yyyy"),
            (r"^\d{1,2} [A-Za-z]{3} \d{4}$", "dd Mon yyyy")]
    for rx, f in pats:
        if re.match(rx, s):
            return f
    return "other"


def _apply_cell_corrections(built: Built, statement_id: str, overrides: dict, post_to_disp: dict) -> None:
    for c in overrides.get("cell_corrections", []):
        tid = c.get("txn_id", "")
        if not tid.startswith(statement_id + ":"):
            continue
        disp = post_to_disp.get(tid)
        for t, ch in zip(built.txns, built.chain_rows):
            if t["display_row"] == disp:
                old = t.get(c["field"])
                t[c["field"]] = c["value"]
                t["corrections"].append({"field": c["field"], "from": old, "to": c["value"],
                                         "source": c.get("source", "officer"), "action_id": c.get("action_id")})
                if c["field"] in ("amount", "balance", "direction"):
                    amt, d = t["amount"], t["direction"]
                    ch.delta = None if amt is None or d is None else (float(amt) if d == "CR" else -float(amt))
                    ch.balance = t["balance"] if t["balance"] is None else float(t["balance"])


def choose_mapping(table: RawTable, statement_id: str, sha: str, overrides: dict | None = None) -> tuple:
    """π* = argmax Σ log p(π(j)|col_j) + λ·Q(π). Returns (roles, P, Q, logp, built, chain_result, candidates)."""
    overrides = overrides or {}
    mapper = load_mapper()
    rows = [r.cells for r in table.rows]
    ht, fs = table_feature_rows(table.header, rows)
    P = mapper.proba(ht, np.array([[f[k] for k in NUM_FEATS] for f in fs]))
    fixed = {int(k): v for k, v in (overrides.get("column_map", {}).get(statement_id, {}) or {}).items()}
    amount_like = [j for j, f in enumerate(fs) if f["num_share"] >= 0.8 and f["date_share"] < 0.2
                   and f["utr_share"] < 0.2 and f["fill"] > 0]
    cands = candidate_mappings(P, fixed, amount_like=amount_like)
    best = None
    scored = []
    for m in cands:
        b = build(table, m, statement_id, sha, overrides, parse_text=False)
        if b.amount_mode == "unknown" or "balance" not in m:
            q = 0.0
        else:
            q = recover_order(b.chain_rows, table.meta.get("opening_balance")).pass_rate
        lp = mapping_logp(P, m)
        score = lp + LAMBDA * q
        scored.append((score, q, lp, m))
        if best is None or score > best[0]:
            best = (score, q, lp, m)
    scored.sort(key=lambda x: -x[0])
    return best[3], P, best[1], best[2], scored[:5], fixed


def ingest_table(table: RawTable, sha: str, overrides: dict | None = None) -> dict:
    overrides = overrides or {}
    statement_id = f"st_{sha[:12]}"
    roles, P, q_sel, lp, top, fixed = choose_mapping(table, statement_id, sha, overrides)
    built = build(table, roles, statement_id, sha, overrides, parse_text=True)
    opening = table.meta.get("opening_balance")
    # txn_ids are fixed by the base posting order (no overrides), so overrides can reference them stably
    base = recover_order(built.chain_rows, opening)
    base_pos = {idx: k + 1 for k, idx in enumerate(base.order)}
    post_to_disp = {f"{statement_id}:{base_pos[i]}": i + 1 for i in base_pos}
    excl = {post_to_disp.get(e.get("txn_id")) for e in overrides.get("row_exclusions", [])}
    for t, ch in zip(built.txns, built.chain_rows):
        if t["display_row"] in excl:
            t["excluded"] = ch.excluded = True
    _apply_cell_corrections(built, statement_id, overrides, post_to_disp)
    raw_res = recover_order(built.chain_rows, opening)
    repairs = []
    res = raw_res
    if table.method == "pdf_ocr" and raw_res.failures:
        _, repairs = repair_ocr_chain(built.chain_rows, opening)
        res = recover_order(built.chain_rows, opening)
        for rp in repairs:
            t = built.txns[rp["idx"]]
            fld = "balance" if rp["field"] == "balance" else "amount"
            t["corrections"].append({"field": fld, "from": rp["from"], "to": rp["to"], "source": "ocr_repair"})
            t[fld] = rp["to"]
    pos = {idx: k for k, idx in enumerate(res.order)}
    for t, ch in zip(built.txns, built.chain_rows):
        t["posting_order"] = pos.get(ch.idx, len(pos)) + 1
        t["txn_id"] = f"{statement_id}:{base_pos.get(ch.idx, t['posting_order'])}"
        t["balance_ok"] = None if t["excluded"] else bool(res.ok.get(ch.idx))
        conf = float(np.mean([P[j, ROLES.index(r)] for j, r in enumerate(roles)]))
        t["parse_confidence"] = round(conf * (1.0 if t["balance_ok"] else 0.7), 4)
    built.txns.sort(key=lambda t: t["posting_order"])
    # account identity
    acct = re.sub(r"\D", "", table.meta.get("account_no") or "") or statement_id
    account_id = f"{(table.meta.get('bank') or 'UNK')}:{acct.lstrip('0')}"
    from ..schema import Transaction

    for t in built.txns:
        t["account_id"] = account_id
        Transaction.model_validate(t)          # blueprint Phase 2 common schema
    failures = []
    for f in res.failures:
        t = built.txns[[k for k, x in enumerate(built.txns) if x["display_row"] == f["idx"] + 1][0]]
        failures.append({"txn_id": t["txn_id"], "expected_balance": f["expected_balance"], "read_balance": f["read_balance"],
                         "delta": f["delta"], "likely_cause": f["likely_cause"], "suggested_fix": f["suggested_fix"]})
    n_rows = len([t for t in built.txns if not t["excluded"]])
    columns = []
    for j, h in enumerate(table.header):
        order = np.argsort(-P[j])
        columns.append({"index": j, "header": h,
                        "sample_values": [str(r.cells[j]) for r in table.rows[:3] if j < len(r.cells) and r.cells[j] is not None],
                        "role": roles[j], "confidence": round(float(P[j, ROLES.index(roles[j])]), 4),
                        "alternatives": [{"role": ROLES[k], "confidence": round(float(P[j, k]), 4)} for k in order[:3]
                                         if ROLES[k] != roles[j]][:2],
                        "overridden": j in fixed})
    required_ok = all(c["confidence"] >= 0.5 for c in columns if c["role"] in ("balance", "debit", "credit", "amount", "narration"))
    statement = {
        "statement_id": statement_id, "file_sha256": sha, "bank": table.meta.get("bank"), "layout_family": table.method,
        "account": {"account_id": account_id, "number": table.meta.get("account_no"), "holder": table.meta.get("holder"),
                    "ifsc": table.meta.get("ifsc")},
        "period": {"from": table.meta.get("period_from"), "to": table.meta.get("period_to")},
        "opening_balance": opening, "closing_balance": table.meta.get("closing_balance"),
        "method": table.method, "rows": n_rows, "ocr_engine": table.ocr_engine,
    }
    closing_ok = None
    if table.meta.get("closing_balance") is not None and built.txns:
        last = [t for t in built.txns if t["balance"] is not None]
        closing_ok = bool(last and abs(last[-1]["balance"] - table.meta["closing_balance"]) <= 0.01)
    raw_pass = raw_res.pass_rate
    return {
        "statement": statement,
        "column_mapping": {"statement_id": statement_id, "amount_mode": built.amount_mode, "date_format": built.date_format,
                           "needs_review": (res.pass_rate < GATE) or not required_ok, "columns": columns,
                           "selection": {"Q": round(q_sel, 4), "log_p": round(lp, 3), "lambda": LAMBDA}},
        "transactions": built.txns,
        "balance_check": {"statement_id": statement_id, "rows_total": n_rows,
                          "rows_pass": sum(1 for t in built.txns if t["balance_ok"]), "pass_rate": round(res.pass_rate, 4),
                          "pass_rate_before_ocr_repair": round(raw_pass, 4), "ocr_repairs": len(repairs),
                          "closing_balance_matches": closing_ok, "failures": failures},
        "mapping_review": None if res.pass_rate >= GATE else {
            "statement_id": statement_id, "reason": f"balance-pass share {res.pass_rate:.3f} < {GATE}",
            "failures": failures[:50]},
        "warnings": table.warnings,
    }
