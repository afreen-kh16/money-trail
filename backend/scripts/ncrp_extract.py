"""NCRP bulk extractor for the app's NCRP lookup (backend/src/services/ncrp.ts).

Reads NCRP money-trail workbooks (.xlsx, one sheet per bank action) and NCRP complaint-register exports (.csv)
and writes one JSON object per line to stdout. It does no interpretation: the app maps the columns.

stdin: a JSON list of file paths. Run with the engine's Python, isolated:  python -I ncrp_extract.py < files.json
Lines out:
  {"t": "file", "path": ...}                         start of a file
  {"t": "sheet", "name": ..., "header": [...]}       a sheet (CSV files give one sheet named "records")
  {"t": "row", "n": <row number in the sheet>, "v": [...]}  cell values as text (null for empty)
  {"t": "error", "path": ..., "error": ...}          the file could not be read (it is skipped)
  {"t": "done", "path": ..., "rows": n}
"""
import csv
import datetime as dt
import json
import sys


def text(v):
    if v is None:
        return None
    if isinstance(v, bool):
        return str(v)
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() and abs(v) < 1e15 else repr(v)
    if isinstance(v, (dt.datetime, dt.date)):
        return v.strftime("%d/%m/%Y %H:%M:%S") if isinstance(v, dt.datetime) else v.strftime("%d/%m/%Y")
    s = str(v).strip()
    return s or None


def out(o):
    sys.stdout.write(json.dumps(o, ensure_ascii=False) + "\n")


def xlsx(path):
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    n = 0
    try:
        for ws in wb.worksheets:
            it = ws.iter_rows(values_only=True)
            header = next(it, None)
            if not header:
                continue
            out({"t": "sheet", "name": ws.title, "header": [text(h) for h in header]})
            for i, r in enumerate(it, start=2):
                vals = [text(c) for c in r]
                if not any(vals):
                    continue
                out({"t": "row", "n": i, "v": vals})
                n += 1
    finally:
        wb.close()
    return n


def records_csv(path):
    n = 0
    with open(path, encoding="utf-8-sig", newline="") as f:
        rd = csv.reader(f)
        header = next(rd, None)
        if not header:
            return 0
        out({"t": "sheet", "name": "records", "header": [text(h) for h in header]})
        for i, r in enumerate(rd, start=2):
            vals = [text(c) for c in r]
            if not any(vals):
                continue
            out({"t": "row", "n": i, "v": vals})
            n += 1
    return n


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    for path in json.load(sys.stdin):
        out({"t": "file", "path": path})
        try:
            with open(path, "rb") as f:
                sig = f.read(512)
            if path.lower().endswith(".csv"):
                n = records_csv(path)
            elif sig[:2] == b"PK":
                n = xlsx(path)
            else:
                html = sig.decode("latin-1", "replace").lstrip().lower().startswith(("<!doctype html", "<html"))
                raise ValueError("not an Excel workbook: it is an HTML web page saved with an .xlsx name (a failed portal download)"
                                 if html else "not an Excel workbook")
            out({"t": "done", "path": path, "rows": n})
        except Exception as e:  # one bad file must not stop the rest
            out({"t": "error", "path": path, "error": f"{type(e).__name__}: {e}"[:300]})
    sys.stdout.flush()


if __name__ == "__main__":
    main()
