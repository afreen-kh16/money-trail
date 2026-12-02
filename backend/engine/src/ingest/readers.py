"""M1 front half: read any statement file into a raw table (header + rows) with provenance.

No bank-specific code. The header row is found by token scoring (trap 1); the metadata block above it
(holder, account, IFSC, period, opening/closing balance) is parsed by key-value patterns. Text PDFs use
pdfplumber word boxes with column x-ranges taken from the header row. Scans go through OCR (ocr.py)
and come back as the same word boxes, so they share this code path.
"""
from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass, field
from pathlib import Path

import openpyxl

from ..config import CFG
from ..normalize.values import is_amount, looks_like_date, parse_amount

HEADER_TOKENS = {
    "date", "txn", "tran", "transaction", "value", "narration", "description", "particulars", "remarks",
    "details", "debit", "credit", "withdrawal", "deposit", "dr", "cr", "balance", "bal", "amount", "amt",
    "cheque", "chq", "chqno", "ref", "no", "no.", "sl", "s", "serial", "branch", "sol", "type", "mode", "utr",
    "inr", "closing", "particular", "paid", "in", "out", "running", "withdrawals", "deposits", "time",
}

META_PATTERNS = {
    "holder": re.compile(r"(?:account\s*name|a/c\s*name|name)\s*:\s*(.+)", re.I),
    "account_no": re.compile(r"(?:account\s*(?:number|no\.?)|a/c\s*no\.?)\s*:\s*([0-9X*]+)", re.I),
    "account_type": re.compile(r"account\s*type\s*:\s*(\w+)", re.I),
    "ifsc": re.compile(r"ifsc\s*(?:code)?\s*:\s*([A-Z]{4}[0-9A-Z]{7})", re.I),
    "branch": re.compile(r"branch\s*:\s*(.+)", re.I),
    "period": re.compile(r"period\s*:\s*(\S+)\s*to\s*(\S+)", re.I),
    "opening_balance": re.compile(r"opening\s*balance\s*:\s*([-\d,\.]+)", re.I),
    "closing_balance": re.compile(r"closing\s*balance\s*:\s*([-\d,\.]+)", re.I),
    "bank_line": re.compile(r"^(.+?)\s*(?:\(DEMO\))?\s*-\s*statement of account", re.I),
}

BANK_NAMES = {
    "STATE BANK OF INDIA": "SBI", "SBI": "SBI", "HDFC": "HDFC", "ICICI": "ICICI", "AXIS": "AXIS",
    "KOTAK": "KOTAK", "PUNJAB NATIONAL": "PNB", "PNB": "PNB", "BANK OF BARODA": "BOB", "BARODA": "BOB",
}
IFSC_BANK = {"SBIN": "SBI", "HDFC": "HDFC", "ICIC": "ICICI", "UTIB": "AXIS", "KKBK": "KOTAK", "PUNB": "PNB",
             "BARB": "BOB"}


@dataclass
class RawRow:
    cells: list                     # one value per header column
    page: int | None                # 1-based page (PDF) or None
    line: int                       # 1-based line / Excel row / CSV line
    cell_refs: list | None = None   # Excel cell addresses


@dataclass
class RawTable:
    file: Path
    method: str                     # xlsx | csv | pdf_text | pdf_ocr
    header: list[str]
    rows: list[RawRow]
    meta: dict = field(default_factory=dict)
    header_line: int = 0
    warnings: list[str] = field(default_factory=list)
    ocr_engine: str | None = None


# ------------------------------------------------------------------ helpers
def _norm_tok(s: str) -> list[str]:
    return [t for t in re.split(r"[^a-z0-9\.]+", str(s).lower()) if t]


def header_score(cells: list) -> float:
    """Share of non-empty cells that look like header words, penalised when cells look like data."""
    vals = [c for c in cells if c not in (None, "")]
    if len(vals) < 3:
        return 0.0
    hits = 0
    data_like = 0
    for v in vals:
        toks = _norm_tok(v)
        if toks and any(t in HEADER_TOKENS for t in toks):
            hits += 1
        if looks_like_date(v) or (is_amount(v) and not re.search(r"[a-z]", str(v), re.I)):
            data_like += 1
    return hits / len(vals) - data_like / len(vals)


def parse_meta(lines: list[str]) -> dict:
    meta: dict = {}
    for ln in lines:
        s = re.sub(r"\s+", " ", str(ln)).strip()
        if not s:
            continue
        for key, rx in META_PATTERNS.items():
            if key in meta:
                continue
            m = rx.search(s)
            if not m:
                continue
            if key == "period":
                meta["period_from"], meta["period_to"] = m.group(1), m.group(2)
            elif key in ("opening_balance", "closing_balance"):
                meta[key] = parse_amount(m.group(1))[0]
            elif key == "ifsc":
                s5 = m.group(1).upper()
                meta[key] = s5[:4] + s5[4].replace("O", "0") + s5[5:]  # IFSC 5th char is always 0; OCR reads O
            elif key == "holder":
                # "IFSC : X Branch : Y" also matches 'name' patterns on some banks; keep the account-name line only
                if re.search(r"account\s*name|a/c\s*name", s, re.I):
                    meta[key] = m.group(1).strip()
            elif key == "branch":
                meta[key] = m.group(1).strip()
            elif key == "bank_line":
                meta["bank_name"] = m.group(1).strip()
            else:
                meta[key] = m.group(1).strip()
    bank = None
    for k, v in BANK_NAMES.items():
        if meta.get("bank_name") and k in meta["bank_name"].upper():
            bank = v
            break
    if not bank and meta.get("ifsc"):
        bank = IFSC_BANK.get(meta["ifsc"][:4])
    meta["bank"] = bank
    return meta


def _find_header(rows: list[list]) -> int:
    limit = min(len(rows), int(CFG["ingest"]["header_scan_rows"]))
    best, best_i = 0.0, -1
    for i in range(limit):
        s = header_score(rows[i])
        if s > best:
            best, best_i = s, i
    if best_i < 0 or best < 0.5:
        raise ValueError("no header row found in the first rows")
    return best_i


def _is_footer(cells: list) -> bool:
    text = " ".join(str(c) for c in cells if c not in (None, ""))
    return bool(re.search(r"closing balance|computer generated|end of statement|page \d+ of", text, re.I))


# ------------------------------------------------------------------ Excel / CSV
def read_xlsx(p: Path) -> RawTable:
    wb = openpyxl.load_workbook(p, read_only=True, data_only=True)
    ws = wb.worksheets[0]
    grid = [list(r) for r in ws.iter_rows(values_only=True)]
    return _from_grid(p, "xlsx", grid, excel=True)


def read_csv(p: Path) -> RawTable:
    text = p.read_text(encoding="utf-8-sig", errors="replace")
    grid = [r for r in csv.reader(io.StringIO(text))]
    return _from_grid(p, "csv", grid, excel=False)


def _from_grid(p: Path, method: str, grid: list[list], excel: bool) -> RawTable:
    hi = _find_header(grid)
    header = [str(c).strip() if c is not None else "" for c in grid[hi]]
    # drop trailing empty header columns
    while header and header[-1] == "":
        header.pop()
    # CSV metadata cells are re-joined with the delimiter: an unquoted "Opening Balance : 1,000.00" was split
    sep = " " if excel else ","
    meta_lines = [sep.join(str(c) for c in r if c not in (None, "")) for r in grid[:hi]]
    tail_lines = []
    rows: list[RawRow] = []
    for i in range(hi + 1, len(grid)):
        cells = list(grid[i][: len(header)]) + [None] * max(0, len(header) - len(grid[i]))
        cells = [None if (c is None or (isinstance(c, str) and not c.strip())) else c for c in cells]
        if all(c is None for c in cells):
            continue
        if _is_footer(cells):
            tail_lines.append(" ".join(str(c) for c in cells if c is not None))
            continue
        refs = [f"{openpyxl.utils.get_column_letter(j + 1)}{i + 1}" for j in range(len(header))] if excel else None
        rows.append(RawRow(cells=cells, page=None, line=i + 1, cell_refs=refs))
    meta = parse_meta(meta_lines + tail_lines)
    return RawTable(file=p, method=method, header=header, rows=rows, meta=meta, header_line=hi + 1)


# ------------------------------------------------------------------ PDF (text and OCR share this)
@dataclass
class Word:
    text: str
    x0: float
    x1: float
    top: float
    page: int
    conf: float = 1.0


def _lines(words: list[Word], tol: float = 3.0) -> list[list[Word]]:
    out: list[list[Word]] = []
    for w in sorted(words, key=lambda w: (w.page, w.top, w.x0)):
        if out and out[-1][0].page == w.page and abs(out[-1][0].top - w.top) <= tol:
            out[-1].append(w)
        else:
            out.append([w])
    return [sorted(l, key=lambda w: w.x0) for l in out]


def _line_text(l: list[Word]) -> str:
    return " ".join(w.text for w in l)


def _group_header_columns(hdr_words: list[Word], gap: float) -> list[tuple[str, float, float]]:
    """Cluster header words (possibly on 2–3 stacked lines) into columns by horizontal overlap/gaps."""
    ws = sorted(hdr_words, key=lambda w: w.x0)
    cols: list[list[Word]] = []
    for w in ws:
        if cols:
            c = cols[-1]
            right = max(x.x1 for x in c)
            same_line_neighbour = any(abs(x.top - w.top) < 3 for x in c)
            if w.x0 <= right + (gap if same_line_neighbour else 2.0):
                c.append(w)
                continue
        cols.append([w])
    out = []
    for c in cols:
        lines = _lines(c, tol=3.0)
        name = " ".join(_line_text(l) for l in lines)
        out.append((name, min(x.x0 for x in c), max(x.x1 for x in c)))
    return out


def _gutter_segments(words: list[Word], n_lines: int, noisy: bool = False) -> list[tuple[float, float]]:
    """Contiguous x-ranges covered by data words; a gap of ≥ 4 pt separates columns. Text PDFs count every
    word (a debit column can hold 11 values in 2,000 rows); OCR tolerates one stray box per 500 lines."""
    if not words:
        return []
    lo, hi = int(min(w.x0 for w in words)) - 1, int(max(w.x1 for w in words)) + 2
    cov = [0] * (hi - lo + 1)
    for w in words:
        for x in range(int(w.x0) - lo, int(w.x1) - lo + 1):
            cov[x] += 1
    noise = int(0.002 * n_lines) if noisy else 0
    segs, start, gap = [], None, 0
    for x, c in enumerate(cov):
        if c > noise:
            if start is None:
                start = x
            gap = 0
            end = x
        elif start is not None:
            gap += 1
            if gap >= 4:
                segs.append((start + lo, end + lo))
                start, gap = None, 0
    if start is not None:
        segs.append((start + lo, end + lo))
    return segs


def _map_segments(segs: list[tuple[float, float]], cols: list[tuple[str, float, float]]) -> list[int]:
    """For each data segment, the header column it overlaps most (nearest header if none overlaps)."""
    out = []
    for a, b in segs:
        best, best_ov = None, 0.0
        for k, (_, x0, x1) in enumerate(cols):
            ov = min(b, x1) - max(a, x0)
            if ov > best_ov:
                best, best_ov = k, ov
        if best is None:
            mid = (a + b) / 2
            best = min(range(len(cols)), key=lambda k: abs(mid - (cols[k][1] + cols[k][2]) / 2))
        out.append(best)
    return out


def table_from_words(p: Path, method: str, words: list[Word], meta_text_lines: list[str] | None = None,
                     ocr_engine: str | None = None) -> RawTable:
    lines = _lines(words)
    # header: best-scoring line in the first page; stacked continuation lines just below it join it
    first_page = [l for l in lines if l[0].page == lines[0][0].page]
    scores = [header_score([w.text for w in l]) for l in first_page[: int(CFG["ingest"]["header_scan_rows"])]]
    if not scores or max(scores) < 0.5:
        raise ValueError("no header line found")
    hi = scores.index(max(scores))
    hdr_words = list(first_page[hi])
    j = hi + 1
    while j < len(first_page):
        cand = first_page[j]
        toks = [t for w in cand for t in _norm_tok(w.text)]
        hdr_share = sum(t in HEADER_TOKENS or t in ("(inr", "inr)", ")", "(") for t in toks) / max(1, len(toks))
        if (cand[0].top - first_page[j - 1][0].top) < 12 and hdr_share >= 0.6 \
                and not any(looks_like_date(w.text) or is_amount(w.text) for w in cand):
            hdr_words += cand
            j += 1
        else:
            break
    hdr_tops = {round(w.top) for w in hdr_words}
    cols = _group_header_columns(hdr_words, gap=6.0)
    header = [c[0] for c in cols]
    meta_lines = [_line_text(l) for l in first_page[:hi]] + (meta_text_lines or [])

    # data lines: everything after the header block that is not a footer or a repeated page header
    data_lines: list[tuple[int, list[Word]]] = []
    tail: list[str] = []
    for idx, l in enumerate(lines):
        if l[0].page == first_page[0][0].page and l[0].top <= first_page[j - 1][0].top + 1:
            continue
        txt = _line_text(l)
        if _is_footer([txt]):
            tail.append(txt)
            continue
        if header_score([w.text for w in l]) >= 0.6 and not any(looks_like_date(w.text) for w in l):
            continue  # repeated header on later pages
        toks = [t for w in l for t in _norm_tok(w.text)]
        if toks and not any(looks_like_date(w.text) or is_amount(w.text) for w in l) and                 sum(t in HEADER_TOKENS or t in ("(inr", "inr)", ")", "(") for t in toks) / len(toks) >= 0.6:
            continue  # second line of a repeated (stacked) header
        data_lines.append((idx, l))

    # column segments from vertical whitespace "gutters" across all data lines (robust to long
    # left-aligned narrations and right-aligned amounts), then each header is mapped to the segment it
    # overlaps most. Midpoint boundaries between header words put long narrations into the next column.
    segs = _gutter_segments([w for _, l in data_lines for w in l], len(data_lines), noisy=(method == "pdf_ocr"))
    col_of_seg = _map_segments(segs, cols)

    rows: list[RawRow] = []
    for idx, l in data_lines:
        cells: list[list[str]] = [[] for _ in cols]
        for w in l:
            cx = (w.x0 + w.x1) / 2
            si = next((i for i, (a, b) in enumerate(segs) if a - 1 <= cx <= b + 1), None)
            if si is None:
                si = min(range(len(segs)), key=lambda i: min(abs(cx - segs[i][0]), abs(cx - segs[i][1])))
            cells[col_of_seg[si]].append(w.text)
        joined = [" ".join(c) if c else None for c in cells]
        starts_row = any(looks_like_date(c) for c in joined[:4] if c) or (joined[0] and re.fullmatch(r"[A-Z]?\d+", joined[0] or ""))
        if not starts_row and rows:
            # wrapped narration continuation: append text cells to the previous row
            prev = rows[-1]
            for k, c in enumerate(joined):
                if c and not is_amount(c):
                    prev.cells[k] = f"{prev.cells[k]} {c}" if prev.cells[k] else c
            continue
        if not any(joined):
            continue
        rows.append(RawRow(cells=joined, page=l[0].page, line=idx + 1))
    meta = parse_meta(meta_lines + tail)
    return RawTable(file=p, method=method, header=header, rows=rows, meta=meta, header_line=hi + 1,
                    ocr_engine=ocr_engine)


def read_pdf_text(p: Path) -> RawTable:
    import pdfplumber

    words: list[Word] = []
    with pdfplumber.open(p) as pdf:
        for pi, page in enumerate(pdf.pages, 1):
            for w in page.extract_words(keep_blank_chars=False, use_text_flow=False):
                words.append(Word(w["text"], w["x0"], w["x1"], w["top"], pi))
    if not words:
        raise ValueError("no text layer")
    return table_from_words(p, "pdf_text", words)


def pdf_has_text(p: Path) -> bool:
    import pymupdf

    with pymupdf.open(p) as d:
        return any(pg.get_text().strip() for pg in d)


def read_statement(p: Path, ocr_engine: str | None = None, progress=None) -> RawTable:
    suf = p.suffix.lower()
    if suf in (".xlsx", ".xlsm"):
        return read_xlsx(p)
    if suf == ".csv":
        return read_csv(p)
    if suf == ".pdf":
        if pdf_has_text(p):
            return read_pdf_text(p)
        from .ocr import read_pdf_ocr

        return read_pdf_ocr(p, engine=ocr_engine, progress=progress)
    raise ValueError(f"unsupported statement format: {p.suffix}")
