"""One unit test per data trap (build prompt, traps 1–12)."""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
ST = ROOT / "data/ps05_sample/01_bank_statements"
OUT = ROOT / "outputs"


def _case(cid):
    p = OUT / f"{cid}_analyze.json"
    if not p.exists():
        pytest.skip("run `make cases` first")
    return json.loads(p.read_text(encoding="utf-8"))["result"]


# 1 ---------------------------------------------------------------------------------------------------------------
def test_trap1_header_position_and_metadata_block(tmp_path):
    from src.ingest.readers import read_statement

    for p in sorted(ST.glob("*")):
        if "scanned" in p.name:
            continue
        t = read_statement(p)
        assert t.header_line > 5, p.name                      # a metadata block sits above the header
        assert t.meta.get("account_no") and t.meta.get("opening_balance") is not None, p.name
    # a layout the code has never seen: header on line 4, junk above
    f = tmp_path / "x.csv"
    f.write_text("My Bank Ltd\nAccount Number : 1234567890\nOpening Balance : 1,000.00\nDate,Details,Paid Out,Paid In,Running Balance\n"
                 "01/09/2026,UPI/624411100352/ABC,100.00,,900.00\n", encoding="utf-8")
    t = read_statement(f)
    assert t.header == ["Date", "Details", "Paid Out", "Paid In", "Running Balance"] and t.meta["opening_balance"] == 1000.0


# 2 ---------------------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("s,expect,prec", [
    ("01 Sep 2026", datetime(2026, 9, 1), "date"), ("15/09/26", datetime(2026, 9, 15), "date"),
    ("01-09-2026", datetime(2026, 9, 1), "date"), ("01/09/2026 13:28:07", datetime(2026, 9, 1, 13, 28, 7), "second"),
    ("03-10-2026 22:25", datetime(2026, 10, 3, 22, 25), "minute")])
def test_trap2_dates(s, expect, prec):
    from src.normalize.values import parse_datetime

    assert parse_datetime(s) == (expect, prec)


def test_trap2_date_only_banks_get_decoded_hour():
    from src.case import load_statements

    st = load_statements()
    hdfc = st["HDFC_50200087431926_Ms.xlsx"]["transactions"]
    assert any(t["ts_precision"] == "decoded_hour" for t in hdfc)


# 3 ---------------------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("s,v,suf", [("1,23,456.00", 123456.0, None), (" 49,020.00", 49020.0, None),
                                     ("167,760.00 Cr.", 167760.0, "CR"), ("9210.0", 9210.0, None), (49999, 49999.0, None)])
def test_trap3_amounts(s, v, suf):
    from src.normalize.values import parse_amount

    assert parse_amount(s) == (v, suf)


# 4 ---------------------------------------------------------------------------------------------------------------
def test_trap4_utr_forms_and_decode():
    from src.normalize.values import canon_utr, decode_utr, utr_form

    assert canon_utr("0000626114130614") == "626114130614"          # HDFC zero-pads RRNs
    d, h = decode_utr("626114130614")
    assert (d.date().isoformat(), h) == ("2026-09-18", 14)
    assert decode_utr("SBINN26266141568")[0].date().isoformat() == "2026-09-23"
    assert decode_utr("SBINR20260929000157320")[0].date().isoformat() == "2026-09-29"
    assert [utr_form(x) for x in ("626114130614", "SBINN26266141568", "SBINR20260929000157320")] == ["rrn", "neft", "rtgs"]


def test_trap4_flags_rows_whose_decoded_date_is_far(tmp_path):
    from src.evidence import sha256_file
    from src.ingest.readers import read_statement
    from src.normalize.statement import ingest_table

    f = tmp_path / "s.csv"
    f.write_text("Bank X - Statement of Account\nAccount Number : 1111222233\nOpening Balance : 1,000.00\n\n"
                 "Txn Date,Description,Dr Amount,Cr Amount,Balance\n"
                 "20/10/2026,IMPS:626114130614:SOMEONE,,500.00,1500.00\n"          # RRN says 18 Sep → > 1 day away
                 "20/10/2026,IMPS:629314130615:OTHER,200.00,,1300.00\n", encoding="utf-8")
    r = ingest_table(read_statement(f), sha256_file(f))
    flags = {t["utr_canonical"]: t["flags"] for t in r["transactions"]}
    assert "utr_date_mismatch" in flags["626114130614"] and not flags["629314130615"]


# 5 ---------------------------------------------------------------------------------------------------------------
def test_trap5_truncated_names_and_masked_accounts():
    import pandas as pd

    from src.link.linker import Accounts, name_sim

    assert name_sim("SHREE GANE", "M/s Shree Ganesh Traders") >= 0.9
    assert name_sim("SHIV SHAKT", "Shiv Shakti Traders") >= 0.9
    acc = Accounts(pd.DataFrame([{"account_id": "HDFC:50200087431926", "number": "50200087431926", "holder": "M/s Shree Ganesh Traders",
                                  "ifsc": "HDFC0004821"},
                                 {"account_id": "AXIS:922020061187415", "number": "922020061187415", "holder": "Om Sai Mobile Point",
                                  "ifsc": "UTIB0002917"}]))
    aid, how, _ = acc.resolve({"account_id": "SBI:1", "cp_account_masked": "XX1926", "cp_name": "SHREE GANE", "cp_bank": None})
    assert aid == "HDFC:50200087431926"
    aid, _, _ = acc.resolve({"account_id": "SBI:1", "cp_account_masked": "XXXXXXX7415", "cp_name": "OM SAI MOBILE POIN", "cp_bank": "UTIB"})
    assert aid == "AXIS:922020061187415"


# 6 ---------------------------------------------------------------------------------------------------------------
def test_trap6_reorder_within_day_to_close_chain():
    from src.normalize.balance import ChainRow, recover_order

    d = datetime(2026, 9, 17)
    # true order: +49,999 → 60,839 ; −10,000 → 50,839  but printed the other way round
    rows = [ChainRow(0, d, -10000.0, 50839.0), ChainRow(1, d, 49999.0, 60839.0)]
    res = recover_order(rows, 10840.0)
    assert res.order == [1, 0] and res.pass_rate == 1.0


def test_trap6_scanned_bob_passes_chain():
    from src.case import load_statements

    bob = load_statements()["BOB_29840100017733_Manoj_scanned.pdf"]
    assert bob["statement"]["method"] == "pdf_ocr"
    assert bob["balance_check"]["pass_rate"] >= 0.95


# 7 ---------------------------------------------------------------------------------------------------------------
def test_trap7_ncrp_formats(tmp_path):
    from src.ingest.complaints import _ncrp_dt, _strip_prefix, is_html_masquerade, read_ncrp_workbook
    from src.normalize.values import parse_amount

    assert _ncrp_dt("18/09/2026 02:44:11 PM") == datetime(2026, 9, 18, 14, 44, 11)
    assert _ncrp_dt("26/10/2026 05:45:AM") == datetime(2026, 10, 26, 5, 45)
    assert parse_amount(" 49,020.00") == (49020.0, None)
    assert _strip_prefix(" ATM ID :-AJM0055", r"^\s*ATM ID\s*:-\s*") == "AJM0055"
    h = tmp_path / "fake.xlsx"
    h.write_text("\r\n\r\n<html><body>Cyber portal</body></html>", encoding="utf-8")
    assert is_html_masquerade(h) and read_ncrp_workbook(h)["skipped"] == "html_masquerade"
    wb = read_ncrp_workbook(ROOT / "data/ps05_sample/02_complaints/ncrp_money_trail_exports/32710267642011_28-10-2026.xlsx")
    assert wb["sheets"]["AEPS"] == 0                       # header-only sheet kept, no rows
    atm = [r for r in wb["rows"] if r["sheet_type"] == "atm"]
    assert atm and all(not str(r["atm_id"]).startswith("ATM") for r in atm)


# 8 ---------------------------------------------------------------------------------------------------------------
def test_trap8_records_explode_aligned_pairs():
    from src.ingest.complaints import explode_records

    csv_text = ("S No.,Acknowledgement No.,Transaction ID / UTR Number,Amount,Account ID\n"
                "1,111,626114130614 626114130615,1000 2000,A1\n"
                "2,112,626114130616 626114130617 626114130618,500 600,A2\n")
    rows, log = explode_records(csv_text, "records_x.csv")
    assert [(r["utr"], r["amount"]) for r in rows[:2]] == [("626114130614", 1000.0), ("626114130615", 2000.0)]
    assert log == [{"file": "records_x.csv", "line": 3, "utr_count": 3, "amount_count": 2}]
    assert all(r["amount"] is None for r in rows[2:])


# 9 ---------------------------------------------------------------------------------------------------------------
def test_trap9_hard_negatives_and_real_shop():
    from src.eval.key import role_of

    res = _case("CASE-A")
    band = {role_of(a["account_id"])[0]: a["final_band"] for a in res["account_risks"] if role_of(a["account_id"])}
    assert band["K1"] in ("watch", "low") and band["K2"] in ("watch", "low")
    assert band["L2b"] == "high"                                 # real shop that carries mule money


# 10 --------------------------------------------------------------------------------------------------------------
def test_trap10_cgnat_needs_port_and_om_sai_not_linked():
    from src.features.context import load_kyc
    from src.infra.correlate import correlate

    r = correlate(load_kyc())
    strong = [c for c in r["correlations"] if c["strength"] == "strong"]
    assert all(e.get("port") for c in strong for e in c["events"] if e["ip"] == "198.51.100.150")
    om_strong = [c for c in strong if "922020061187415" in (c.get("accounts") or []) and "+919672300418" in json.dumps(c)]
    assert not om_strong
    assert any(c["strength"] == "rejected" and "922020061187415" in c["reason"] for c in r["correlations"])
    assert "50200087431926" in r["lawful_fact_accounts"]


# 11 --------------------------------------------------------------------------------------------------------------
def test_trap11_origin_leak_and_pivot():
    from src.infra.infra import analyze

    r = analyze()
    kinds = {f["kind"]: f for f in r["findings"]}
    assert "198.51.100.23" in kinds["origin_leak"]["summary"]
    assert any(f["kind"] == "pivot_domain" and "fintrade-max.com" in f["summary"] for f in r["findings"])
    g = r["graph"]
    assert not g.entities["domain:fintrade-max.com"]["attributes"].get("in_complaint")


# 12 --------------------------------------------------------------------------------------------------------------
def test_trap12_tor_and_vpn_never_link_alone():
    from src.features.context import load_kyc
    from src.infra.correlate import correlate, ip_types

    t = ip_types()
    r = correlate(load_kyc())
    for c in r["correlations"]:
        ips = {e["ip"] for e in c["events"]}
        if ips and all(t.get(i) in ("Tor exit", "Commercial VPN exit") for i in ips):
            assert c["strength"] in ("supporting", "not_attributable")


def test_privacy_identifier_in_amount_cell_is_dropped():
    from src.ingest.complaints import _amt

    assert _amt("12,500.00") == 12500.0
    assert _amt("917023998812") is None          # a UTR typed into the amount cell is never kept raw
    assert _amt("9876543210") is None            # nor a mobile number


def test_ledger_fifo_fraud_first():
    from src.trail.attribution import Ledger

    L = Ledger(1000, fraud_first=True)       # clean opening balance
    L.credit(500, {"v": 1.0})
    L.credit(400, {"w": 0.5})                # half-tainted credit splits into 200 tainted + 200 clean
    f, _ = L.debit(600)
    assert f == {"v": 500.0, "w": 100.0}     # all victim money leaves before any clean money
    f, _ = L.debit(500)
    assert f == {"w": 100.0} and L.balance == 800.0
    P = Ledger(1000, fraud_first=False)
    P.credit(500, {"v": 1.0})
    assert P.debit(1200)[0] == {"v": 200.0}  # plain FIFO spends the clean opening balance first


def test_exit_type_follows_the_counterparty():
    import pandas as pd

    from src.normalize.narration import propagate_exit_types

    t = pd.DataFrame([
        {"direction": "DR", "cp_name": "SHREE BALAJI JEWEL", "cp_vpa": None, "exit_type": "gold_jeweller"},
        {"direction": "DR", "cp_name": "SHREE BALAJI JE", "cp_vpa": None, "exit_type": None},    # truncated name
        {"direction": "DR", "cp_name": None, "cp_vpa": "nisha336@okaxis", "exit_type": "crypto_p2p"},
        {"direction": "DR", "cp_name": None, "cp_vpa": "nisha336@okaxis", "exit_type": None},     # "/TRADE/" remark
        {"direction": "DR", "cp_name": "VIKRAM S", "cp_vpa": "vikram.p2p@ibl", "exit_type": "crypto_p2p"},
        {"direction": "DR", "cp_name": "VIKRAM SINGH RATHORE", "cp_vpa": None, "exit_type": None},  # a case account
        {"direction": "DR", "cp_name": "SHREE GANESH", "cp_vpa": None, "exit_type": None},       # different payee
    ])
    assert propagate_exit_types(t, ["Vikram Singh Rathore (demo)"], 8) == 2
    assert list(t["exit_type"].fillna("-")) == ["gold_jeweller", "gold_jeweller", "crypto_p2p", "crypto_p2p",
                                                "crypto_p2p", "-", "-"]


def test_ncrp_layer1_roots_include_hold_and_small_sheets():
    import pandas as pd

    from src.trail.attribution import roots_from_case

    rows = [{"layer": 1, "sheet_type": s, "in_utr": u, "ack_no": "A"} for s, u in
            [("transfer", "1"), ("hold", "2"), ("small", "3"), ("atm", "4")]] + \
           [{"layer": 2, "sheet_type": "transfer", "in_utr": "5", "ack_no": "A"}]
    txns = pd.DataFrame({"direction": ["CR"] * 5, "utr_canonical": list("12345")})
    r = roots_from_case([], [{"rows": rows}], txns)
    assert {u for u, v in r.items() if v["source"] == "ncrp_layer1"} == {"1", "2", "3"}   # victims' own payments
    assert {u for u, v in r.items() if v["source"] == "ncrp_onward"} == {"5"}             # deeper NCRP layer


def test_own_business_payee_is_paid_from_own_money():
    import pandas as pd

    from src.trail.attribution import attribute

    acct = pd.DataFrame({"account_id": ["X:1"], "opening_balance": [0.0]})
    rows = [("DR", 0, "SUPPLIER", None, None), ("CR", 1, None, "V1", None), ("CR", 2, "CUSTOMER", None, None),
            ("DR", 3, "SUPPLIER", None, None), ("DR", 4, "P2P SELLER", None, "crypto_p2p")]
    amt = [0.0, 1000.0, 1000.0, 600.0, 1000.0]
    t = pd.DataFrame([{"txn_id": f"X:1:{i}", "account_id": "X:1", "posting_order": i, "direction": d, "cp_name": cp,
                       "cp_vpa": None, "utr_canonical": u, "exit_type": x, "amount": amt[i], "excluded": False}
                      for d, i, cp, u, x in rows])
    att = attribute(t, acct, [], {"V1": {"source": "complaint"}})
    assert att["debit_taint_fifo"]["X:1:3"] == {}               # the shop's existing supplier: own money first
    assert att["debit_taint_fifo"]["X:1:4"] == {"V1": 1000.0}   # the exit still carries all the victim money
