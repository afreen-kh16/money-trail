"""FastAPI engine API (WORK_SPLIT.md §7.1, base /v1). The blueprint's six Phase 12 endpoints keep their
names; /health and /case/{id}/analyze are added so the app can stream progress and re-run with overrides.
Slow calls stream NDJSON progress lines, then one final {"type": "result", ...envelope}.

Run: uvicorn src.server:app --port 8001   (working directory backend/engine)
"""
from __future__ import annotations

import json
import queue
import threading
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .config import CONTRACT_VERSION, ENGINE_VERSION, MODELS
from .evidence import latest_run, load_run
from .fusion import case_memory

app = FastAPI(title="DhanSutra engine", version=ENGINE_VERSION)


class Overrides(BaseModel):
    column_map: dict | None = None
    row_exclusions: list | None = None
    cell_corrections: list | None = None
    indicator_params: dict | None = None
    matching: dict | None = None
    entity_merges: list | None = None
    link_decisions: list | None = None


class IngestBody(BaseModel):
    case: str
    file_path: str
    file_sha256: str
    kind: str = Field(description="statement | complaint | ncrp_workbook | ncrp_records | bank_kyc | bank_login | isp_cgnat | hosting | registrar")
    run_id: str | None = None
    overrides: Overrides | None = None


class CaseFile(BaseModel):
    path: str
    sha256: str
    kind: str
    name: str | None = None


class AnalyzeBody(BaseModel):
    ingest_run_ids: list[str] | None = None
    stages: list[str] | None = None
    run_id: str | None = None
    overrides: Overrides | None = None
    files: list[CaseFile] | None = None      # app cases: the case's analysis-ready files (None = demo manifest)
    dry_run: bool = False                    # previews: no case-memory update, no alerts


class ReportBody(BaseModel):
    run_id: str | None = None
    masked: bool = True
    formats: list[str] = ["pdf", "xlsx"]
    out_dir: str | None = None


def _ov(o: Overrides | None) -> dict:
    return {k: v for k, v in (o.model_dump() if o else {}).items() if v}


def _stream(fn):
    """Run fn(progress) in a thread; yield NDJSON progress lines, then the result line."""
    q: queue.Queue = queue.Queue()

    def work():
        try:
            res = fn(lambda p: q.put({"type": "progress", **p}))
            q.put({"type": "result", **res})
        except Exception as e:  # surface, never swallow
            q.put({"type": "error", "error": repr(e)})
        q.put(None)

    threading.Thread(target=work, daemon=True).start()

    def gen():
        while True:
            item = q.get()
            if item is None:
                break
            yield json.dumps(item, default=str) + "\n"

    return StreamingResponse(gen(), media_type="application/x-ndjson")


@app.get("/v1/health")
def health():
    from .engine import model_versions

    import shutil

    ocr = {"paddleocr": False, "tesseract": bool(shutil.which("tesseract"))}
    try:
        import paddleocr  # noqa: F401

        ocr["paddleocr"] = True
    except Exception:
        pass
    return {"contract_version": CONTRACT_VERSION, "engine_version": ENGINE_VERSION, "model_versions": model_versions(),
            "models_loaded": sorted(p.name for p in MODELS.glob("*.joblib")), "ocr": ocr,
            "case_memory_version": case_memory.version(), "offline": True}


@app.post("/v1/ingest")
def ingest(body: IngestBody):
    p = Path(body.file_path)
    if not p.exists():
        raise HTTPException(404, f"file not found: {p}")
    if body.kind == "statement":
        from .case import ingest_statement_file
        from .engine import envelope

        return _stream(lambda prog: envelope(ingest_statement_file(p, body.case, _ov(body.overrides), prog, body.file_sha256),
                                             body.run_id, _ov(body.overrides)))
    from .evidence import register
    from .engine import envelope

    register(p, body.kind, body.case, expected_sha256=body.file_sha256)
    if body.kind == "complaint":
        from .ingest.complaints import parse_complaint_md

        return envelope(parse_complaint_md(p), body.run_id)
    if body.kind == "ncrp_workbook":
        from .ingest.complaints import read_ncrp_workbook

        return envelope(read_ncrp_workbook(p), body.run_id)
    if body.kind == "ncrp_records":
        from .ingest.complaints import explode_records

        rows, log = explode_records(p.read_text(encoding="utf-8-sig"), p.name)
        return envelope({"rows": rows, "count_mismatches": log}, body.run_id)
    if body.kind in ("bank_kyc", "bank_login", "isp_cgnat", "hosting", "registrar"):
        # the reply on its own: its events and the KYC rows it carries. Correlation across replies and the
        # case's statements happens in analyze, once the officer attaches the reply to the case.
        from . import runctx
        from .features.context import load_kyc
        from .infra.correlate import events

        with runctx.replies({body.kind: [p]}):
            ev = [{k: v for k, v in e.items() if k != "window"} for e in events()]
            kyc = load_kyc() if body.kind == "bank_kyc" else {}
        return envelope({"kind": body.kind, "label": "obtained via legal process (simulated)", "file": p.name,
                         "events": ev, "kyc": kyc,
                         "records": len(ev) + len(kyc)}, body.run_id)
    raise HTTPException(400, f"unknown kind {body.kind}")


@app.post("/v1/case/{case_id}/analyze")
def analyze(case_id: str, body: AnalyzeBody):
    from .engine import run_case

    files = [f.model_dump() for f in body.files] if body.files is not None else None
    if files is not None:
        for f in files:
            if not Path(f["path"]).exists():
                raise HTTPException(404, f"file not found: {f['path']}")
    return _stream(lambda prog: run_case(case_id, _ov(body.overrides), progress=prog, files=files,
                                         register_memory=not body.dry_run, run_id=body.run_id))


def _latest(case: str, run_id: str | None) -> dict:
    if run_id:
        r = load_run(run_id)
    else:
        lr = latest_run(case, "analyze")
        r = lr[1] if lr else None
    if not r:
        raise HTTPException(404, f"no analysis run for {case}; POST /v1/case/{case}/analyze first")
    return r


@app.get("/v1/trail/{utr}")
def trail(utr: str, case: str = Query(...), run_id: str | None = None):
    r = _latest(case, run_id)
    for t in r["trails"]:
        if utr in t["victim_utrs"] or any(c.get("ack_no") == utr for c in []) or t["victim_id"] == utr:
            return {"trail": t, "edges": t["edges"]}
    # acknowledgement number → its victim
    for t in r["trails"]:
        if any(e.get("utr") == utr for e in t["edges"]):
            return {"trail": t, "edges": [e for e in t["edges"]], "note": "UTR found inside this trail (not a root)"}
    raise HTTPException(404, f"{utr} is not a victim UTR or acknowledgement number in {case}")


@app.get("/v1/accounts/{account_id}/risk")
def account_risk(account_id: str, case: str = Query(...), run_id: str | None = None):
    r = _latest(case, run_id)
    for a in r["account_risks"]:
        if a["account_id"] == account_id or a["account_id"].split(":")[-1] == account_id.lstrip("0"):
            return a
    raise HTTPException(404, "account not in case")


@app.get("/v1/infra/{indicator}")
def infra(indicator: str, case: str = Query(...), run_id: str | None = None):
    r = _latest(case, run_id)
    v = indicator.lower()
    ents = [e for e in r["entities"] if v in e["value"].lower()]
    ids = {e["entity_id"] for e in ents}
    rels = [x for x in r["relations"] if x["from"] in ids or x["to"] in ids]
    near = ids | {x["from"] for x in rels} | {x["to"] for x in rels}
    finds = [f for f in r["infra_findings"] if set(f["entity_ids"]) & near]
    return {"entities": [e for e in r["entities"] if e["entity_id"] in near], "relations": rels, "infra_findings": finds}


@app.post("/v1/case/{case_id}/report")
def report(case_id: str, body: ReportBody):
    from .report.report import build

    r = _latest(case_id, body.run_id)
    return build(r, Path(body.out_dir) if body.out_dir else None, masked=body.masked, formats=tuple(body.formats))


@app.get("/v1/crosscase")
def crosscase(since: str | None = None):
    return {"alerts": case_memory.list_alerts(since), "case_memory_version": case_memory.version()}
