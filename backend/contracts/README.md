# DhanSutra contract 1.1 (A ↔ B boundary)

JSON Schema (draft 2020-12) for everything the analysis engine (`backend/engine`, FastAPI, base `/v1`) returns to
the app. The schemas describe the engine's **actual wire format** (its pydantic models in `engine/src/schema.py` and
the responses in `engine/src/server.py`), as delivered on 2026-11-29. The app validates every response against them
before storing anything (`src/engine-client/v11.ts`), then maps it to its internal types (`src/engine-client/types.ts`).
A response that fails is rejected with the exact schema errors.

| File | Types |
|---|---|
| `common.schema.json` | `Sha256`, `Provenance`, `IndicatorId`, `Overrides`, `Envelope`, `Health`, `StreamLine` |
| `ingest.schema.json` | `Statement`, `ColumnMapping`, `Transaction`, `BalanceCheck`, `StatementIngestResult`, `Complaint`, `NcrpWorkbook`, `NcrpRecords`, `ReplyIngestResult` |
| `risk.schema.json` | `Band`, `Indicator`, `AccountRisk`, `SleeperCluster` |
| `trail.schema.json` | `LinkEdge` (`result.trail_edges`), `Endpoint`, `HopEdge` (`trails[].edges`), `Trail`, `TrailResult` |
| `infra.schema.json` | `Entity`, `Relation`, `InfraFinding`, `Correlation`, `RequestSuggestion`, `InfraResult` |
| `case.schema.json` | `AnalyzeResult`, `CrossCaseAlert`, `CrossCaseList`, `CaseReport` |

`samples/` holds one trimmed response per endpoint, written by `npm run contracts:check` from a live engine run on the
engine's sample case (dry run, so case memory is untouched):

```
cd backend
npm run contracts:check                                          # starts the engine itself (spawn)
ENGINE_MODE=external ENGINE_URL=http://127.0.0.1:8001/v1 npm run contracts:check
```

`npm test` also validates the engine's own example responses (`engine/outputs/CASE-*_analyze.json`).

## Endpoints

| Endpoint | Response | Envelope? |
|---|---|---|
| `GET /v1/health` | `common#/Health` | no |
| `POST /v1/ingest` | `Envelope`, `result` = `StatementIngestResult` (NDJSON stream) · `Complaint` · `NcrpWorkbook` · `NcrpRecords` · `ReplyIngestResult` | yes |
| `POST /v1/case/{id}/analyze` | `Envelope`, `result` = `AnalyzeResult` (NDJSON stream) | yes |
| `GET /v1/trail/{utr}?case=&run_id=` | `TrailResult` | no |
| `GET /v1/accounts/{id}/risk?case=&run_id=` | `AccountRisk` | no |
| `GET /v1/infra/{indicator}?case=&run_id=` | `InfraResult` | no |
| `POST /v1/case/{id}/report` | `CaseReport` | no |
| `GET /v1/crosscase?since=` | `CrossCaseList` | no |

The adapter wraps the unwrapped responses in an envelope carrying the last known versions, so the app stores every
result with its `run_id` and `model_versions`.

## Request bodies

```jsonc
// POST /v1/ingest
{ "run_id": "ing_…", "overrides": {…}, "case": "case_…", "kind": "statement|complaint|ncrp_workbook|ncrp_records|bank_kyc|bank_login|isp_cgnat|hosting|registrar",
  "file_path": "C:/…/storage/evidence/ab/<sha256>/<original name>", "file_sha256": "<64 hex>" }

// POST /v1/case/{id}/analyze   (app cases: always send `files`)
{ "run_id": "run_…", "overrides": {…}, "ingest_run_ids": ["ing_…"],
  "files": [{ "path": "C:/…/<original name>", "sha256": "<64 hex>", "kind": "statement", "name": "HDFC_50200087431926_Ms.xlsx" }, …],
  "dry_run": false }

// POST /v1/case/{id}/report
{ "run_id": "run_…", "masked": true, "formats": ["pdf", "xlsx"], "out_dir": "C:/…/storage/exports/<case>/<pack>/engine" }
```

The app keeps evidence at `<vault>/<sha[0:2]>/<sha>/<original name>`. The folder is named by the hash and the file
keeps its name, because the engine reads the victim id from the complaint's name (`complaint_<ack>_V1.md`) and puts
file names in every provenance record.

`overrides` is always the full current set (`common#/Overrides`). The engine echoes it in `overrides_applied`.
Column maps, exclusions and corrections make the engine re-ingest the affected statements inside `analyze`. A
confirmed candidate edge becomes a fact and a rejected one is dropped.

## Streaming

`application/x-ndjson`: `{"type":"progress","stage":"link"}` … then exactly one `{"type":"result", …envelope}` or
`{"type":"error","error":"…"}`. Analyze stages: `link`, `trail`, `infra`, `risk`, `sleepers` (statement ingest adds
`ocr` lines with `done`/`total`).

## Engine changes made during app integration (2026-11-29, Teammate A, please review)

All of them are small and keep the demo manifest (`CASE-A`, `CASE-B`), the CLI and the evaluation working as before.

1. **Cases built from uploads** (`engine/README.md` §8 called this "the main integration task left"):
   `AnalyzeBody.files` and `run_case(files=…)`. When `files` is given, the case is built from those files
   (`case.files_statements`, `case.files_bundle`) instead of `CASES`. Statements are cached per file hash in
   `work/stmt_cache/` unless an override touches them.
2. **Lawful replies per run** (`src/runctx.py`): `context.load_kyc`, `correlate.events` and `infra.lawful_replies`
   read the replies of the current run (`runctx.lawful(kind)`, several files per kind allowed). Outside a run they
   read the sample replies as before. Runs that use a context are serialised by a lock.
3. **`dry_run`** on analyze: `register_memory=False` (no case-memory update, no alerts). The run is saved as op
   `analyze_dry`, so the GET endpoints keep reading the last real run.
4. **`run_id`** from the request is used as the engine's run id, so the app's run and the engine's run share one id.
5. **Reply ingest** returns the reply on its own (`events`, `kyc`, `records` count). Before, it returned correlations
   computed from the sample replies regardless of the file sent.
6. **Victim id fallback** (`trail.attribution.victim_id`): a complaint not named `…_V<n>.md` gets `V-<ack no>`
   instead of the raw file stem.
7. **`CrossCaseAlert.entity_display`** is set for alerts raised by `register_case` (the entity's display value), so the
   app never has to un-hash an alert.
8. **`DHANSUTRA_<PATH>` environment overrides** for `config.yaml` paths (e.g. `DHANSUTRA_STORE`), so the app's tests
   run the engine on a throwaway store.
9. `analyze` with no statement in the case raises a clear error instead of failing inside pandas.
10. **Case memory for uploaded cases** (`fusion/case_memory.case_entities`): a case owns the domains its complaints
    name, as well as `case_indicators.csv` rows labelled with its id. Before, only `CASE-A`/`CASE-B` could own a domain,
    so app cases never registered domains or IPs and shared infrastructure raised no alert.

## Still open

- **Account ids embed the raw account number** (`HDFC:50200087431926`). The app now replaces them with keyed aliases
  in grant views (`routes/helpers.ts`, `aliasOf` / `resolveAlias`), so nothing leaks, but an opaque, HMAC-based
  `account_id` from the engine would still be cleaner.
- Infrastructure snapshots (`data/ps05_sample/05_infrastructure`) and request templates (`07_request_templates`) are
  read from the sample folder for every case. Uploaded snapshots are not supported yet. `case_indicators.csv` tags
  domains with the demo case ids (`CASE-A`/`CASE-B`), so the `cross_case_infra` finding only fires for those ids.
- `/trail/{utr}` does not resolve acknowledgement numbers (engine README §8).
