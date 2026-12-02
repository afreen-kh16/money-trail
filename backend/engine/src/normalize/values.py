"""Value parsers: dates (trap 2), amounts (trap 3), UTRs (trap 4). Pure functions, unit-tested per trap."""
from __future__ import annotations

import math
import re
from datetime import date, datetime, timedelta, timezone

from ..config import CFG

IST = timezone(timedelta(minutes=int(CFG["time"]["ist_offset_minutes"])))
MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}

# ---------------------------------------------------------------- dates
_DT_PATTERNS = [
    # (regex, precision, builder)
    (re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?$", re.I), "second"),
    (re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{4})\s+(\d{1,2}):(\d{2}):?\s*([AP]M)?$", re.I), "minute"),
    (re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$"), "date"),
    (re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{2})$"), "date2"),
    (re.compile(r"^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s-](\d{2,4})$"), "dmon"),
    (re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?Z?$"), "iso"),
]


def parse_datetime(value) -> tuple[datetime | None, str | None]:
    """Parse a bank or NCRP timestamp. Returns (naive local datetime, precision) with precision in
    {second, minute, date}. Day-first everywhere (Indian banks); 2-digit years are 20YY."""
    if value is None:
        return None, None
    if isinstance(value, datetime):
        prec = "date" if (value.hour, value.minute, value.second) == (0, 0, 0) else "second"
        return value.replace(tzinfo=None), prec
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day), "date"
    s = re.sub(r"\s+", " ", str(value)).strip()
    if not s:
        return None, None
    for rx, kind in _DT_PATTERNS:
        m = rx.match(s)
        if not m:
            continue
        g = m.groups()
        try:
            if kind == "second":
                d, mo, y, hh, mi, ss, ap = g
                hh = _ampm(int(hh), ap)
                return datetime(int(y), int(mo), int(d), hh, int(mi), int(ss)), "second"
            if kind == "minute":
                d, mo, y, hh, mi, ap = g
                hh = _ampm(int(hh), ap)
                return datetime(int(y), int(mo), int(d), hh, int(mi)), "minute"
            if kind == "date":
                d, mo, y = g
                return datetime(int(y), int(mo), int(d)), "date"
            if kind == "date2":
                d, mo, y = g
                return datetime(2000 + int(y), int(mo), int(d)), "date"
            if kind == "dmon":
                d, mon, y = g
                y = int(y) + (2000 if len(y) == 2 else 0)
                return datetime(y, MONTHS[mon.lower()[:3]], int(d)), "date"
            if kind == "iso":
                y, mo, d, hh, mi, ss = g
                if hh is None:
                    return datetime(int(y), int(mo), int(d)), "date"
                return datetime(int(y), int(mo), int(d), int(hh), int(mi), int(ss or 0)), "second" if ss else "minute"
        except (ValueError, KeyError):
            return None, None
    return None, None


def _ampm(h: int, ap: str | None) -> int:
    if not ap:
        return h
    ap = ap.upper()
    if ap == "PM" and h < 12:
        return h + 12
    if ap == "AM" and h == 12:
        return 0
    return h


def ist_to_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return (dt.replace(tzinfo=IST)).astimezone(timezone.utc).replace(tzinfo=None)


def iso_z(dt: datetime | None) -> str | None:
    return None if dt is None else dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def looks_like_date(value) -> bool:
    return parse_datetime(value)[0] is not None


# ---------------------------------------------------------------- amounts
_AMT_RE = re.compile(r"^\(?-?[\d,]*\.?\d+\)?$")


def parse_amount(value) -> tuple[float | None, str | None]:
    """Parse an amount. Returns (value, suffix) where suffix is 'CR'/'DR' when the cell carried one
    (PNB 'Cr.' balances) and the value is signed only if the cell itself had a sign or brackets.
    Handles Indian grouping '1,23,456.00', leading spaces, text storage and '9210.0'."""
    if value is None:
        return None, None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return (None, None) if (isinstance(value, float) and math.isnan(value)) else (float(value), None)
    s = str(value).strip().replace("₹", "").replace("INR", "").replace("Rs.", "").replace("Rs", "")
    s = s.replace(" ", "")
    if not s or s in ("-", "--", "NIL", "nil"):
        return None, None
    suffix = None
    m = re.search(r"(CR|DR)\.?$", s, re.I)
    if m:
        suffix = m.group(1).upper()
        s = s[: m.start()]
    if not _AMT_RE.match(s):
        return None, None
    neg = s.startswith("-") or (s.startswith("(") and s.endswith(")"))
    s = s.strip("()").lstrip("-").replace(",", "")
    try:
        v = float(s)
    except ValueError:
        return None, None
    return (-v if neg else v), suffix


def is_amount(value) -> bool:
    return parse_amount(value)[0] is not None


# ---------------------------------------------------------------- UTRs
RRN_RE = re.compile(r"(?<![0-9A-Z])0{0,4}(\d{12})(?![0-9A-Z])")
NEFT_RE = re.compile(r"(?<![0-9A-Z])([A-Z]{4}N\d{11})(?![0-9A-Z])")
RTGS_RE = re.compile(r"(?<![0-9A-Z])([A-Z]{4}R\d{8}\d{9})(?![0-9A-Z])")


def canon_utr(value) -> str | None:
    """Uppercase, strip non-alphanumerics, drop leading zeros on all-digit references (HDFC pads RRNs)."""
    if value is None:
        return None
    s = re.sub(r"[^0-9A-Za-z]", "", str(value)).upper()
    if not s:
        return None
    if s.isdigit():
        s = s.lstrip("0")
    return s or None


def utr_form(u: str | None) -> str | None:
    if not u:
        return None
    if re.fullmatch(r"\d{12}", u):
        return "rrn"
    if re.fullmatch(r"[A-Z]{4}N\d{11}", u):
        return "neft"
    if re.fullmatch(r"[A-Z]{4}R\d{17}", u):
        return "rtgs"
    return None


def decode_utr(u: str | None, ref_year: int = 2026) -> tuple[datetime | None, int | None]:
    """Decode the date (and hour for RRNs) carried in a canonical UTR.
    RRN: Y DDD HH + 6-digit sequence. NEFT: IFSC4 N YY DDD + seq. RTGS: IFSC4 R YYYYMMDD + 9 digits.
    Returns (date or datetime at the hour, hour or None)."""
    f = utr_form(u)
    try:
        if f == "rrn":
            y = _year_from_digit(int(u[0]), ref_year)
            doy, hh = int(u[1:4]), int(u[4:6])
            if not (1 <= doy <= 366 and 0 <= hh <= 23):
                return None, None
            return datetime(y, 1, 1) + timedelta(days=doy - 1, hours=hh), hh
        if f == "neft":
            y, doy = 2000 + int(u[5:7]), int(u[7:10])
            if not 1 <= doy <= 366:
                return None, None
            return datetime(y, 1, 1) + timedelta(days=doy - 1), None
        if f == "rtgs":
            return datetime.strptime(u[5:13], "%Y%m%d"), None
    except ValueError:
        return None, None
    return None, None


def _year_from_digit(d: int, ref_year: int) -> int:
    base = ref_year - ref_year % 10 + d
    return base - 10 if base > ref_year + 1 else base


def find_utrs(text: str) -> list[str]:
    """All UTR-shaped references in a narration, canonical, in order of appearance."""
    if not text:
        return []
    t = str(text).upper()
    out = []
    for rx in (RTGS_RE, NEFT_RE, RRN_RE):
        for m in rx.finditer(t):
            c = canon_utr(m.group(1))
            if c and c not in out:
                out.append(c)
    return out
