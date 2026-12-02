"""Synthetic statements for training M1 (column mapper) and M2 (narration tagger).

Blueprint §3: "M1, M2: synthetic statements and narrations rendered from 30+ layout templates (the 7 banks
here plus renamed headers, shuffled columns, merged Dr/Cr). Validate leave-one-bank-out."
Nothing here reads the 13 sample statements; names, amounts and UTRs are drawn at random.
"""
from __future__ import annotations

import random
from dataclasses import dataclass
from datetime import datetime, timedelta

FIRST = ["RAMESH", "SURESH", "MAHESH", "RAKESH", "SUNITA", "POOJA", "KAVITA", "ANITA", "VIJAY", "AMIT", "SANJAY",
         "DEEPAK", "NAVEEN", "PRIYA", "REKHA", "GEETA", "MOHD.", "IRFAN", "LALIT", "PANKAJ", "MEENA", "ASHOK",
         "YOGESH", "HEMANT", "NISHA", "RITU", "JYOTI", "KIRAN", "ARUN", "SUNIL", "MANOJ", "VIKRAM", "RAJESH", "SEEMA"]
LAST = ["SHARMA", "KUMAR", "SINGH", "YADAV", "GUPTA", "SAINI", "BANSAL", "AGARWAL", "JOSHI", "MATHUR", "MEENA",
        "KUMAWAT", "PRAJAPAT", "CHOUDHARY", "SONI", "JAIN", "KHAN", "VERMA", "RATHORE", "DEVI", "TIWARI"]
FIRMS = ["SHREE GANESH TRADERS", "SHIV SHAKTI TRADERS", "R K ENTERPRISES", "OM SAI MOBILE POINT", "JAI AMBE STORES",
         "BALAJI TELECOM", "KRISHNA AGENCIES", "MAA DURGA KIRANA", "NEW INDIA MOTORS", "GOYAL HARDWARE",
         "SAI KRUPA DIGITAL", "MARUTI SUPPLIERS", "SHREE BALAJI JEWELLERS", "ROYAL GOLD HOUSE", "AGARWAL WHOLESALE"]
MERCHANTS = ["SWIGGY", "ZOMATO", "IRCTC", "D MART", "RELIANCE SMART", "APOLLO PHARMACY", "AIRTEL", "JIO RECHARGE",
             "INDIAN OIL", "BIG BAZAAR", "AMAZON PAY", "FLIPKART", "BHARAT PETROLEUM"]
BANKS = [("SBIN", "State Bank of India", "SBI"), ("HDFC", "HDFC Bank", "HDFC"), ("ICIC", "ICICI Bank", "ICICI"),
         ("UTIB", "Axis Bank", "AXIS"), ("KKBK", "Kotak Mahindra Bank", "KOTAK"), ("PUNB", "Punjab National Bank", "PNB"),
         ("BARB", "Bank of Baroda", "BOB"), ("CNRB", "Canara Bank", "CANARA"), ("YESB", "Yes Bank", "YES"),
         ("IBKL", "IDBI Bank", "IDBI"), ("FDRL", "Federal Bank", "FEDERAL"), ("AUBL", "AU Small Finance Bank", "AU"),
         ("INDB", "IndusInd Bank", "INDUSIND"), ("UBIN", "Union Bank of India", "UNION")]
VPA_SUFFIX = ["@ybl", "@okaxis", "@oksbi", "@okicici", "@paytm", "@ibl", "@upi", "@axl", "@okhdfcbank"]
PURPOSES = ["PAY", "PAYMENT", "GOODS", "SUPPLY", "BILL", "ADVANCE", "TRANSFER", "SETTLEMENT", "DEPOSIT", "TASK",
            "INVEST", "RENT", "SALARY", "FEES", "ORDER", "P2P", "USDT", "COMMISSION", ""]
ATM_PLACES = ["MI ROAD JAIPUR", "VAISHALI NAGAR AJMER", "C SCHEME JAIPUR", "SARDARPURA JODHPUR", "TALWANDI KOTA"]


@dataclass
class Fields:
    channel: str
    direction: str          # DR / CR
    rrn: str
    neft: str
    rtgs: str
    name: str
    vpa: str
    ifsc: str
    bank_code: str
    bank_name: str
    bank_short: str
    acct: str
    purpose: str
    atm: str
    place: str
    chq: str


def rand_name(rng: random.Random) -> str:
    return rng.choice(FIRMS) if rng.random() < 0.3 else f"{rng.choice(FIRST)} {rng.choice(LAST)}"


def rand_fields(rng: random.Random, when: datetime, channel: str, direction: str) -> Fields:
    code, bname, bshort = rng.choice(BANKS)
    doy = when.timetuple().tm_yday
    rrn = f"{when.year % 10}{doy:03d}{when.hour:02d}{rng.randint(0, 999999):06d}"
    ifsc = f"{code}0{rng.randint(0, 999999):06d}"
    neft = f"{rng.choice(BANKS)[0]}N{when.year % 100:02d}{doy:03d}{rng.randint(0, 999999):06d}"
    rtgs = f"{rng.choice(BANKS)[0]}R{when:%Y%m%d}{rng.randint(0, 999999999):09d}"
    name = rng.choice(MERCHANTS) if (channel == "UPI" and direction == "DR" and rng.random() < 0.5) else rand_name(rng)
    handle = "".join(ch for ch in name.lower().split(" ")[0] if ch.isalnum())[:10] or "user"
    vpa = f"{handle}{rng.randint(1, 9999) if rng.random() < 0.6 else ''}{rng.choice(VPA_SUFFIX)}"
    acct = str(rng.randint(10 ** 9, 10 ** 15 - 1))
    return Fields(channel, direction, rrn, neft, rtgs, name, vpa, ifsc, code, bname, bshort, acct,
                  rng.choice(PURPOSES), f"{rng.choice(['JPR', 'AJM', 'JDH', 'KOT'])}{rng.randint(0, 9999):04d}",
                  rng.choice(ATM_PLACES), f"{rng.randint(1, 999999):06d}")


# ---------------------------------------------------------------- narration styles with entity spans
def _cat(parts: list[tuple[str, str | None]]) -> tuple[str, list[tuple[int, int, str]]]:
    text, spans = "", []
    for s, lab in parts:
        if lab and s:
            spans.append((len(text), len(text) + len(s), lab))
        text += s
    return text, spans


def render(style: str, f: Fields, rng: random.Random, trunc: int | None = None) -> tuple[str, list]:
    """Narration text + (start, end, label) spans. Labels: CHANNEL UTR NAME VPA IFSC ACCT_MASK BANK PURPOSE."""
    nm = f.name[:trunc] if trunc else f.name
    mask4 = f.acct[-4:]
    c, d = f.channel, f.direction
    P = lambda s, l=None: (s, l)  # noqa: E731
    if c == "ATM":
        opts = {
            "bob": [P("ATM/CASH WDL", "CHANNEL"), P("/"), P(f.atm, "PURPOSE"), P("/"), P(f.place)],
            "hdfc": [P("NWD", "CHANNEL"), P("-"), P(f"XXXXXX{rng.randint(1000, 9999)}"), P("-"), P(f.atm, "PURPOSE"), P("-"), P(f.place)],
            "sbi": [P("ATM WDL", "CHANNEL"), P(" "), P(f.atm, "PURPOSE"), P(" "), P(f.place)],
        }
        return _cat(opts.get(style, opts["bob"]))
    if c == "CHEQUE":
        opts = {
            "pnb": [P("CASH/SELF/CHQ", "CHANNEL"), P(" "), P(f.chq.lstrip("0"))],
            "sbi": [P("CASH WITHDRAWAL SELF-CHQ", "CHANNEL"), P(" NO "), P(f.chq)],
        }
        return _cat(opts.get(style, [P("CHQ PAID-SELF", "CHANNEL"), P("-"), P(f.chq)]))
    if style == "sbi":
        tf = "BY TRANSFER-" if d == "CR" else "TO TRANSFER-"
        if c in ("IMPS",):
            return _cat([P(tf), P("IMPS", "CHANNEL"), P("/"), P(f.rrn, "UTR"), P("/"), P(nm[:10], "NAME"), P("/"),
                         P(f"XX{mask4}", "ACCT_MASK"), P("-")])
        if c == "UPI":
            return _cat([P(tf), P("UPI", "CHANNEL"), P("/CR/" if d == "CR" else "/DR/"), P(f.rrn, "UTR"), P("/"),
                         P(nm[:8], "NAME"), P("/"), P(f.bank_code, "BANK"), P("/"), P(f.vpa, "VPA"), P("/"),
                         P(f.purpose[:6], "PURPOSE"), P("-")])
        if c in ("NEFT", "RTGS"):
            return _cat([P(tf), P(c, "CHANNEL"), P("*"), P(f.ifsc, "IFSC"), P("*"),
                         P(f.neft if c == "NEFT" else f.rtgs, "UTR"), P("*"), P(nm[:15], "NAME"), P("-")])
    if style == "hdfc":
        if c == "IMPS":
            return _cat([P("IMPS", "CHANNEL"), P("-"), P(f.rrn, "UTR"), P("-"), P(nm[:18], "NAME"), P("-"),
                         P(f.bank_code, "BANK"), P("-"), P(f"XXXXXXX{mask4}", "ACCT_MASK"), P("-"), P(f.purpose, "PURPOSE")])
        if c == "UPI":
            return _cat([P("UPI", "CHANNEL"), P("-"), P(nm, "NAME"), P("-"), P(f.vpa, "VPA"), P("-"), P(f.ifsc, "IFSC"),
                         P("-"), P(f.rrn, "UTR"), P("-"), P(f.purpose, "PURPOSE")])
        if c == "NEFT":
            return _cat([P("NEFT DR" if d == "DR" else "NEFT CR", "CHANNEL"), P("-"), P(f.ifsc, "IFSC"), P("-"),
                         P(nm, "NAME"), P("-NETBANK, MUM-"), P(f.neft, "UTR"), P("-"), P(f.purpose, "PURPOSE")])
        if c == "RTGS":
            return _cat([P("RTGS DR" if d == "DR" else "RTGS CR", "CHANNEL"), P("-"), P(f.ifsc, "IFSC"), P("-"),
                         P(nm[:18], "NAME"), P("-"), P(f.rtgs, "UTR")])
    if style == "icici":
        if c == "IMPS":
            return _cat([P("MMT/IMPS", "CHANNEL"), P("/"), P(f.rrn, "UTR"), P("/"), P(f.purpose, "PURPOSE"), P("/"),
                         P(nm, "NAME"), P("/"), P(f.bank_name, "BANK")])
        if c == "UPI":
            return _cat([P("UPI", "CHANNEL"), P("/"), P(f.rrn, "UTR"), P("/"), P(f.purpose, "PURPOSE"), P("/"),
                         P(f.vpa, "VPA"), P("/"), P(f.bank_name, "BANK")])
        if c in ("NEFT", "RTGS"):
            return _cat([P(c, "CHANNEL"), P("-"), P(f.neft if c == "NEFT" else f.rtgs, "UTR"), P("-"), P(nm, "NAME"),
                         P("-"), P(f.purpose, "PURPOSE")])
    if style == "axis":
        if c in ("UPI", "IMPS"):
            return _cat([P(c, "CHANNEL"), P("/P2A/"), P(f.rrn, "UTR"), P("/"), P(nm[:18], "NAME"), P("/"),
                         P(f.bank_name if rng.random() < 0.7 else f.bank_short, "BANK"), P("/"), P(f.purpose, "PURPOSE")])
        if c in ("NEFT", "RTGS"):
            return _cat([P(c, "CHANNEL"), P("/"), P(f.neft if c == "NEFT" else f.rtgs, "UTR"), P("/"), P(nm[:18], "NAME"),
                         P("/"), P(f.bank_name, "BANK")])
    if style == "kotak":
        if c == "UPI":
            return _cat([P("UPI", "CHANNEL"), P("/"), P(nm[:18], "NAME"), P("/"), P(f.rrn, "UTR"), P("/"), P(f.purpose, "PURPOSE")])
        if c == "IMPS":
            return _cat([P("IMPS", "CHANNEL"), P("-"), P(f.rrn, "UTR"), P("-"), P(nm[:18], "NAME"), P("-"), P(f.purpose, "PURPOSE")])
        if c in ("NEFT", "RTGS"):
            return _cat([P(c, "CHANNEL"), P(" "), P(f.neft if c == "NEFT" else f.rtgs, "UTR"), P(" "), P(nm[:18], "NAME")])
    if style == "pnb":
        if c == "UPI":
            return _cat([P("UPI", "CHANNEL"), P(":"), P(f.rrn, "UTR"), P(":"), P(f.vpa, "VPA"), P(":"), P(nm[:12], "NAME")])
        if c == "IMPS":
            return _cat([P("IMPS", "CHANNEL"), P(":"), P(f.rrn, "UTR"), P(":"), P(nm[:18], "NAME")])
        if c in ("NEFT", "RTGS"):
            return _cat([P(f"{c}_{'IN' if d == 'CR' else 'OUT'}", "CHANNEL"), P(":"),
                         P(f.neft if c == "NEFT" else f.rtgs, "UTR"), P("/"), P(nm[:18], "NAME")])
    if style == "bob":
        if c in ("UPI", "IMPS"):
            return _cat([P(c, "CHANNEL"), P("/"), P(f.rrn, "UTR"), P("/"), P(nm[:18], "NAME"), P("/"), P(f.purpose, "PURPOSE")])
        if c in ("NEFT", "RTGS"):
            return _cat([P(c, "CHANNEL"), P("-"), P(f.neft if c == "NEFT" else f.rtgs, "UTR"), P("-"), P(nm, "NAME")])
    # generic styles: different separators and field orders, so the CRF does not memorise one layout
    sep = rng.choice([" ", "/", "-", ":", " | "])
    utr = f.rrn if c in ("UPI", "IMPS") else (f.neft if c == "NEFT" else f.rtgs)
    order = rng.choice([["CHANNEL", "UTR", "NAME", "PURPOSE"], ["CHANNEL", "NAME", "UTR"], ["CHANNEL", "UTR", "VPA", "NAME"],
                        ["CHANNEL", "IFSC", "UTR", "NAME"], ["CHANNEL", "UTR", "NAME", "ACCT_MASK", "BANK"]])
    val = {"CHANNEL": f"{c} {'CR' if d == 'CR' else 'DR'}" if rng.random() < 0.3 else c, "UTR": utr, "NAME": nm,
           "PURPOSE": f.purpose, "VPA": f.vpa, "IFSC": f.ifsc, "ACCT_MASK": f"XX{mask4}", "BANK": f.bank_short}
    parts = []
    for i, lab in enumerate(order):
        if i:
            parts.append(P(sep))
        parts.append(P(val[lab], lab))
    return _cat(parts)


BANK_STYLES = ["sbi", "hdfc", "icici", "axis", "kotak", "pnb", "bob"]


def augment(text: str, spans: list, rng: random.Random) -> tuple[str, list]:
    """Case and separator changes (blueprint Phase 3) without moving span boundaries."""
    if rng.random() < 0.15:
        text = text.lower() if rng.random() < 0.5 else text.title()
    if rng.random() < 0.1:
        alt = rng.choice(["-", "/", ":"])
        text = "".join(alt if (ch in "/-:" and not any(a <= i < b for a, b, _ in spans)) else ch
                       for i, ch in enumerate(text))
    return text, spans


def random_narrations(n: int, seed: int, styles: list[str] | None = None) -> list[tuple[str, list, str]]:
    rng = random.Random(seed)
    styles = styles or BANK_STYLES + ["generic"] * 3
    out = []
    t0 = datetime(2026, 1, 1)
    for _ in range(n):
        st = rng.choice(styles)
        ch = rng.choices(["UPI", "IMPS", "NEFT", "RTGS", "ATM", "CHEQUE"], [45, 25, 15, 5, 7, 3])[0]
        when = t0 + timedelta(minutes=rng.randint(0, 365 * 24 * 60))
        f = rand_fields(rng, when, ch, rng.choice(["DR", "CR"]))
        trunc = rng.choice([None, None, 10, 8, 12, 15, 18])
        txt, sp = render(st, f, rng, trunc)
        txt, sp = augment(txt, sp, rng)
        out.append((txt, sp, st))
    return out


# ---------------------------------------------------------------- layout families (≥ 30)
ROLE_SYNONYMS = {
    "txn_date": ["Date", "Txn Date", "Tran Date", "Transaction Date", "Posting Date", "Trans Date", "Book Date", "TRAN DATE", "Dt"],
    "value_date": ["Value Date", "Value Dt", "VALUE DATE", "Val Date", "Effective Date"],
    "datetime": ["Transaction Date", "Txn Date & Time", "Date/Time", "Transaction Date Time", "Posted On"],
    "time": ["Time", "Txn Time", "Transaction Time"],
    "narration": ["Narration", "Description", "Particulars", "Transaction Remarks", "Remarks", "Details", "NARRATION", "Transaction Details"],
    "ref": ["Chq./Ref.No.", "Ref No./Cheque No.", "Chq / Ref No.", "Cheque Number", "Reference No", "UTR No", "CHQNO", "Instrument No", "Ref No"],
    "debit": ["Withdrawal Amt.", "Debit", "DR", "Dr Amount", "Withdrawal Amount (INR )", "WITHDRAWAL(DR)", "Withdrawals", "Debit Amount", "Paid Out"],
    "credit": ["Deposit Amt.", "Credit", "CR", "Cr Amount", "Deposit Amount (INR )", "DEPOSIT(CR)", "Deposits", "Credit Amount", "Paid In"],
    "amount": ["Amount", "Txn Amount", "Transaction Amount", "Amount (INR)", "Amt"],
    "drcr": ["Dr/Cr", "Type", "DR/CR", "Cr/Dr", "Txn Type", "D/C"],
    "balance": ["Closing Balance", "Balance", "BAL", "Balance (INR )", "BALANCE(INR)", "Running Balance", "Available Balance"],
    "serial": ["S No.", "Sl. No.", "Sr No", "Txn No.", "#", "Serial"],
    "branch": ["SOL", "Branch Name", "Branch", "Branch Code"],
    "unknown": ["Category", "Remarks 2", "Instrument ID", "Channel", "Tag", "Notes"],
}

# (family, bank group, column roles, amount_mode, date formats)
FAMILIES = [
    ("sbi", "SBI", ["txn_date", "value_date", "narration", "ref", "debit", "credit", "balance"], "debit_credit", ["%d %b %Y"]),
    ("hdfc", "HDFC", ["txn_date", "narration", "ref", "value_date", "debit", "credit", "balance"], "debit_credit", ["%d/%m/%y"]),
    ("icici", "ICICI", ["serial", "value_date", "datetime", "ref", "narration", "debit", "credit", "balance"], "debit_credit", ["%d/%m/%Y"]),
    ("axis", "AXIS", ["txn_date", "ref", "narration", "debit", "credit", "balance", "branch"], "debit_credit", ["%d-%m-%Y"]),
    ("kotak", "KOTAK", ["serial", "datetime", "value_date", "narration", "ref", "debit", "credit", "balance"], "debit_credit", ["%d-%m-%Y"]),
    ("pnb", "PNB", ["serial", "txn_date", "narration", "branch", "ref", "debit", "credit", "balance", "value_date"], "suffix", ["%d/%m/%Y"]),
    ("bob", "BOB", ["txn_date", "value_date", "narration", "ref", "debit", "credit", "balance"], "debit_credit", ["%d-%m-%Y"]),
]
GENERIC_ORDERS = [
    ["txn_date", "narration", "amount", "drcr", "balance"],
    ["serial", "txn_date", "time", "narration", "ref", "amount", "drcr", "balance"],
    ["txn_date", "value_date", "narration", "amount", "balance"],
    ["datetime", "narration", "ref", "debit", "credit", "balance"],
    ["txn_date", "narration", "ref", "credit", "debit", "balance"],
    ["serial", "datetime", "narration", "amount", "balance", "unknown"],
    ["txn_date", "time", "ref", "narration", "debit", "credit", "balance", "branch"],
    ["value_date", "txn_date", "narration", "debit", "credit", "balance"],
    ["txn_date", "narration", "unknown", "debit", "credit", "balance"],
    ["txn_date", "ref", "narration", "amount", "drcr", "balance", "unknown"],
    ["serial", "txn_date", "narration", "debit", "credit", "balance"],
    ["txn_date", "narration", "credit", "debit", "balance", "value_date"],
    ["datetime", "ref", "narration", "amount", "drcr", "balance"],
    ["txn_date", "narration", "amount", "balance", "ref"],
    ["serial", "value_date", "narration", "ref", "debit", "credit", "balance"],
    ["txn_date", "time", "narration", "amount", "drcr", "balance"],
    ["branch", "txn_date", "narration", "ref", "debit", "credit", "balance"],
    ["txn_date", "narration", "ref", "value_date", "credit", "debit", "balance"],
    ["datetime", "value_date", "narration", "debit", "credit", "balance", "unknown"],
    ["txn_date", "narration", "debit", "credit", "balance"],
    ["serial", "txn_date", "value_date", "narration", "amount", "drcr", "balance"],
    ["txn_date", "unknown", "narration", "ref", "amount", "balance"],
    ["txn_date", "narration", "ref", "debit", "credit", "balance", "unknown"],
    ["datetime", "narration", "credit", "debit", "balance"],
    ["txn_date", "value_date", "ref", "narration", "debit", "credit", "balance", "branch"],
]
DATE_FORMATS = ["%d/%m/%Y", "%d-%m-%Y", "%d %b %Y", "%d/%m/%y", "%d-%b-%Y", "%d.%m.%Y", "%Y-%m-%d"]


def families() -> list[tuple]:
    out = list(FAMILIES)
    rng = random.Random(7)
    for i, order in enumerate(GENERIC_ORDERS):
        mode = "amount_drcr" if "drcr" in order else ("signed" if "amount" in order and rng.random() < 0.5 else
                                                       ("suffix_amount" if "amount" in order else
                                                        ("suffix" if rng.random() < 0.2 else "debit_credit")))
        out.append((f"gen{i:02d}", f"GEN{i % 5}", order, mode, [rng.choice(DATE_FORMATS)]))
    return out


def _noisy_header(h: str, rng: random.Random) -> str:
    """Header noise: case flips, punctuation loss, a typo, or a blank header (seen in real exports)."""
    r = rng.random()
    if r < 0.03:
        return ""
    if r < 0.15:
        return h.upper()
    if r < 0.22:
        return h.lower()
    if r < 0.30:
        return "".join(ch for ch in h if ch.isalnum() or ch == " ")
    if r < 0.35 and len(h) > 4:
        k = rng.randint(1, len(h) - 2)
        return h[:k] + h[k + 1:]
    return h


def _fmt_amount(v: float, rng: random.Random, style: int) -> str | float:
    if style == 4:
        return int(v) if float(v).is_integer() else round(v, 2)
    if style == 0:
        return f"{v:,.2f}"
    if style == 1:
        return round(v, 2)
    if style == 2:
        return _indian(v)
    return f"{v:.1f}" if v == int(v) else f"{v:.2f}"


def _indian(v: float) -> str:
    neg = v < 0
    v = abs(v)
    s = f"{v:.2f}"
    whole, frac = s.split(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        groups = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        whole = ",".join(groups + [tail])
    return ("-" if neg else "") + whole + "." + frac


def make_statement(fam: tuple, seed: int, n_rows: int | None = None) -> dict:
    """One synthetic statement: header, rows (cell values as a bank would print them), column roles."""
    name, group, order, mode, dfmts = fam
    rng = random.Random(seed)
    n = n_rows or rng.randint(25, 120)
    style = name if name in BANK_STYLES else "generic"
    header = []
    used = set()
    for role in order:
        syn = [s for s in ROLE_SYNONYMS[role] if s not in used]
        h = rng.choice(syn)
        used.add(h)
        header.append(h)
    if name in BANK_STYLES and rng.random() < 0.6:   # bank families keep their canonical names most of the time
        canon = {"sbi": ["Txn Date", "Value Date", "Description", "Ref No./Cheque No.", "Debit", "Credit", "Balance"],
                 "hdfc": ["Date", "Narration", "Chq./Ref.No.", "Value Dt", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance"],
                 "icici": ["S No.", "Value Date", "Transaction Date", "Cheque Number", "Transaction Remarks",
                           "Withdrawal Amount (INR )", "Deposit Amount (INR )", "Balance (INR )"],
                 "axis": ["Tran Date", "CHQNO", "PARTICULARS", "DR", "CR", "BAL", "SOL"],
                 "kotak": ["Sl. No.", "Transaction Date", "Value Date", "Description", "Chq / Ref No.", "Debit", "Credit", "Balance"],
                 "pnb": ["Txn No.", "Txn Date", "Description", "Branch Name", "Cheque No.", "Dr Amount", "Cr Amount", "Balance", "Value Date"],
                 "bob": ["TRAN DATE", "VALUE DATE", "NARRATION", "CHQ.NO.", "WITHDRAWAL(DR)", "DEPOSIT(CR)", "BALANCE(INR)"]}
        header = canon[name]
    dfmt = dfmts[0]
    amt_style = rng.randint(0, 4)
    # per-statement behaviour so columns look like real accounts: a kirana is 98% credits, a salary
    # account mostly debits; zero fillers, empty reference columns and constant branch codes vary by bank
    p_cr = rng.choice([0.02, 0.1, 0.3, 0.5, 0.7, 0.9, 0.98])
    scale = rng.choice([(10, 2000), (100, 20000), (1000, 200000), (10000, 1500000)])
    zero_fill = rng.choice([None, None, "0", "0.00", "-", 0])
    ref_fill = rng.choice([0.0, 0.03, 0.6, 0.95, 1.0])
    branch_vals = [rng.choice(["1298", "2917", "0631", "AJMER", "JAIPUR MAIN", "BHILWARA", "SOL-77"])
                   for _ in range(1 if rng.random() < 0.7 else 3)]
    bal = round(rng.uniform(scale[0], scale[1] * 3), 2)
    t = datetime(2026, rng.randint(1, 9), rng.randint(1, 28), 8)
    rows = []
    serial0 = rng.randint(1, 4000000)
    for i in range(n):
        t += timedelta(minutes=rng.randint(5, 60 * 30))
        ch = rng.choices(["UPI", "IMPS", "NEFT", "RTGS", "ATM", "CHEQUE"], [50, 25, 12, 3, 7, 3])[0]
        d = "CR" if rng.random() < p_cr else "DR"
        if ch in ("ATM", "CHEQUE"):
            d = "DR"
        amt = round(rng.uniform(*scale), 2)
        if rng.random() < 0.5:
            amt = float(round(amt))
        if rng.random() < 0.1:
            amt = float(rng.choice([500, 1000, 5000, 10000, 49999, 50000]))
        if d == "DR" and amt > bal:
            d = "CR"
        bal = round(bal + (amt if d == "CR" else -amt), 2)
        f = rand_fields(rng, t, ch, d)
        narr, _ = render(style, f, rng, rng.choice([None, 10, 15, 18]))
        ref = {"UPI": f.rrn, "IMPS": f.rrn, "NEFT": f.neft, "RTGS": f.rtgs, "ATM": "", "CHEQUE": f.chq}[ch]
        if name == "hdfc" and ref.isdigit():
            ref = ref.zfill(16)
        if rng.random() > ref_fill:
            ref = ""
        row = []
        for role in order:
            if role == "txn_date":
                row.append(t.strftime(dfmt))
            elif role == "value_date":
                row.append((t + timedelta(days=rng.choice([0, 0, 0, 1]))).strftime(dfmt))
            elif role == "datetime":
                row.append(t.strftime(dfmt + rng.choice([" %H:%M:%S", " %H:%M"])))
            elif role == "time":
                row.append(t.strftime("%H:%M:%S"))
            elif role == "narration":
                row.append(narr)
            elif role == "ref":
                row.append(ref)
            elif role == "debit":
                row.append(_fmt_amount(amt, rng, amt_style) if d == "DR" else zero_fill)
            elif role == "credit":
                row.append(_fmt_amount(amt, rng, amt_style) if d == "CR" else zero_fill)
            elif role == "amount":
                if mode == "signed":
                    row.append(_fmt_amount(-amt if d == "DR" else amt, rng, amt_style))
                elif mode == "suffix_amount":
                    row.append(f"{_fmt_amount(amt, rng, 0)} {'Dr' if d == 'DR' else 'Cr'}")
                else:
                    row.append(_fmt_amount(amt, rng, amt_style))
            elif role == "drcr":
                row.append(rng.choice([("DR", "CR"), ("Dr", "Cr"), ("D", "C"), ("Debit", "Credit")])[0 if d == "DR" else 1])
            elif role == "balance":
                v = _fmt_amount(bal, rng, amt_style)
                row.append(f"{v} Cr." if mode == "suffix" else v)
            elif role == "serial":
                row.append(str(i + 1) if rng.random() < 0.7 else f"S{serial0 + i * rng.randint(1, 9)}")
            elif role == "branch":
                row.append(rng.choice(branch_vals))
            else:
                row.append(rng.choice(["", "", "TRF", "ONLINE", "BRANCH", "MOBILE"]))
        rows.append(row)
    header = [_noisy_header(h, rng) for h in header]
    if rng.random() < 0.15:  # noise rows (page subtotal / carried forward)
        k = rng.randint(1, len(rows) - 1)
        rows.insert(k, ["" for _ in order])
    return {"family": name, "group": group, "header": header, "roles": order, "rows": rows, "amount_mode": mode}
