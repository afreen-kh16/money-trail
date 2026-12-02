# DhanSutra analysis engine — integration guide

This folder (`backend/engine/`) is the analysis engine: it turns bank statements, complaints, NCRP exports,
infrastructure snapshots and lawful replies into money trails, account risk bands, infrastructure links,
timestamp correlations, draft information requests and cross-case alerts. Every number it returns points back to a
source file, page and row.

The backend talks to it over a local HTTP API (FastAPI, base `http://127.0.0.1:8001/v1`). The response shapes follow
`WORK_SPLIT.md` §6 (contract version **1.1**); this README documents what the engine actually returns today,
including the few places where it differs from that document.

---

## 1. Quick start

**Requirements:** Windows or Linux, Python 3.11, [uv](https://docs.astral.sh/uv/). Tesseract 5 is optional (OCR
fallback); PaddleOCR is installed by `requirements.txt` and downloads its PP-OCRv5 weights once, on first OCR.

```powershell
cd backend/engine
uv venv --python 3.11 .venv
uv pip install --python .venv/Scripts/python.exe -r requirements.txt     # Linux: .venv/bin/python
$env:PYTHONIOENCODING = "utf-8"                                            # Windows consoles need this
.venv/Scripts/python.exe -m src.cli setup                                  # creates your own .secrets/env (HMAC key)

# one-time warm-up, ~15 min on CPU: OCRs the scanned statement and caches all 13 parsed statements
.venv/Scripts/python.exe -c "from src.case import load_statements; load_statements()"

.venv/Scripts/python.exe -m uvicorn src.server:app --port 8001            # or: make serve
curl.exe http://127.0.0.1:8001/v1/health
```

`/v1/health` should list all model files under `models_loaded` and every `model_versions` entry should be a hash,
not `"missing"`. If models are missing, see §2.

**Smoke test (analyse the demo case and fetch a result):**

```powershell
curl.exe -N -X POST http://127.0.0.1:8001/v1/case/CASE-A/analyze -H "Content-Type: application/json" -d "{}"
curl.exe "http://127.0.0.1:8001/v1/accounts/50200087431926/risk?case=CASE-A"
```

---

## 2. What is in this folder

The folder holds only what integration needs (≈20 MB without `.venv`). Several of these paths are git-ignored, so
copy the folder as a whole rather than cloning it.

| Path | Notes |
|---|---|
| `src/`, `tests/`, `config.yaml`, `requirements.txt`, `Makefile` | the code |
| `models/` | trained M1–M10 (`*.joblib`), their reports and `cards/`. **Required:** without them the engine still runs but bands fall back to rules only (`band_source: "rules_only"`). |
| `work/ncrp_hub_threshold.json` | measured hub threshold for the graph scores (numbers only). **Required:** without it the engine silently uses a default of 50 and PPR scores change. |
| `data/ps05_sample/` | the demo case files (statements, complaints, NCRP exports, snapshots, simulated replies, request templates) |
| `outputs/CASE-A_analyze.json`, `outputs/CASE-B_analyze.json` | full example responses of `POST /case/{id}/analyze`: useful as fixtures while building screens |
| `outputs/FINAL.md`, `eval_report.*`, `features.md`, `eda.*`, `phase_reports.md`; `notebooks/` | evaluation, feature documentation and the build reports |
| `.secrets/env` | the HMAC key (`DHANSUTRA_HMAC_KEY=<64 hex chars>`). **Do not share it:** your teammate runs `python -m src.cli setup` to create their own. Changing it resets case-memory keys. |

Created automatically on first use, so they are not included: `.venv/` (see §1), `store/engine.sqlite` (evidence
table, case memory, saved runs), `work/ocr_cache/` and `work/sample_statements.pkl`. Without the last two, the
**first** analysis OCRs the scanned statement and parses all 13 statements: about 15 minutes on CPU, with no progress
lines in between. Run the warm-up in §1 once before starting the server; afterwards an analysis takes 15–30 s.

Not included on purpose: the real NCRP archive (`data/ncrp_real/`) and the simulator data. They are personal data or
large intermediates and are only needed to retrain (§10).

---

## 3. How the backend reaches the engine

`WORK_SPLIT.md` §2 defines `ENGINE_MODE` in `backend/.env`:

- **`spawn` (default):** the backend starts `python -m uvicorn src.server:app --port 8001` with working directory
  `backend/engine/` and calls it over HTTP. Models load once and stay warm. Poll `/v1/health` until it answers (startup takes ~20–30 s).
- **`external`:** the engine is already running at `ENGINE_URL`.
- **`cli`:** per call, `python -m src.cli analyze --case CASE-A --in req.json --out res.json` (`req.json` is
  `{"overrides": {...}}`). Progress lines go to stderr, the envelope to the `--out` file. Slower: models reload each call.

Files are passed **by absolute path** on the same machine (read-only). The engine writes only to its own `store/`,
`work/`, `outputs/` and to the `out_dir` you give for reports.

---

## 4. API reference (base `/v1`)

### Streaming (NDJSON)

`POST /ingest` (statements) and `POST /case/{id}/analyze` return `application/x-ndjson`: one JSON object per line.

```
{"type": "progress", "stage": "link"}
{"type": "progress", "stage": "trail"}
{"type": "progress", "stage": "ocr", "done": 1, "total": 2}     # ingest of scanned PDFs
...
{"type": "result", "contract_version": "1.1", ..., "result": {...}}   # the envelope, see §5
{"type": "error", "error": "KeyError('CASE-X')"}                      # instead of result, on failure
```

Analyze stages, in order: `link`, `trail`, `infra`, `risk`, `sleepers`. Read lines until you get `result` or `error`;
always handle `error` (the HTTP status is 200 once streaming has started).

### Endpoints

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/health` | — | `contract_version`, `engine_version`, `model_versions`, `models_loaded`, `ocr` (`paddleocr`, `tesseract`), `case_memory_version`, `offline: true` |
| POST | `/ingest` | `{case, file_path, file_sha256, kind, run_id?, overrides?}` | see below |
| POST | `/case/{case_id}/analyze` | `{run_id?, overrides?}` | streamed envelope with the full case result (§5) |
| GET | `/trail/{utr}?case=&run_id=` | a victim UTR, a victim id (`V1`) or any UTR inside a trail | `{trail, edges}` (+ `note` when the UTR is not a root) |
| GET | `/accounts/{account_id}/risk?case=&run_id=` | full id (`HDFC:50200087431926`) or the digits | one AccountRisk |
| GET | `/infra/{indicator}?case=&run_id=` | a domain, IP, phone, email or VPA (substring match) | `{entities, relations, infra_findings}` around it |
| POST | `/case/{case_id}/report` | `{run_id?, masked: true, formats: ["pdf","xlsx"], out_dir?}` | `{case, masked, files: [{format, path, sha256}]}`; default `out_dir` is `outputs/reports/` |
| GET | `/crosscase?since=` | optional ISO time | `{alerts: CrossCaseAlert[], case_memory_version}` |

The GET endpoints and `/report` read the **latest saved analyze run** of that case (or `run_id`); call `analyze`
first, otherwise they return 404.

**`/ingest` kinds:** `statement` (streams; returns Statement, ColumnMapping, Transaction[], BalanceCheck),
`complaint`, `ncrp_workbook`, `ncrp_records`, and the lawful-reply kinds `bank_kyc`, `bank_login`, `isp_cgnat`,
`hosting`, `registrar`. `file_sha256` must match the file (it is verified and recorded in the evidence table).

```json
POST /v1/ingest
{"case": "CASE-A", "file_path": "C:/.../backend/storage/HDFC_50200087431926_Ms.xlsx",
 "file_sha256": "<sha256 of the file>", "kind": "statement"}
```

---

## 5. The case result

Every response is wrapped in an **envelope**:

```json
{"contract_version": "1.1", "engine_version": "0.1.0",
 "model_versions": {"M1": "m1-8758d41f57", "...": "...", "M4": "fifo-libr-1", "M5": "rules-blueprint-11"},
 "case_memory_version": "...", "run_id": "uuid", "overrides_applied": {}, "warnings": [], "result": {...}}
```

Store `run_id` and `model_versions` with whatever you show, so a screen can always say which run produced it.
`result` (from `analyze`) holds:

| Key | What it is | Show it as |
|---|---|---|
| `statements`, `column_mappings`, `balance_checks`, `mapping_reviews` | ingestion: bank, account, period, opening/closing balance; the role chosen for each column with confidence; balance-chain pass rate and failures; statements that need an officer to confirm the mapping | statement list, mapping review screen (block analysis while `needs_review` is true) |
| `complaints` | parsed complaints: victim, acknowledgement number, victim UTRs, indicators | case header |
| `trail_edges` | every linked transfer between two case accounts: `from_account`, `to_account`, `utr`, `amount`, `ts_utc`, `match_type` (`utr_exact` \| `matched_amount_time` \| `suggested`), `p_link`, `status` (`fact` \| `candidate`), debit/credit provenance | graph edges |
| `trails` | one per victim: `victim_utrs`, `amount`, `traced_pct`, `conservation_error_pct`, `exits` (type, amount, pro-rata amount), `still_in_accounts` (hold/freeze candidates), `accounts_reached`, `edges` (hop-by-hop, with `victim_amount`, `origin_breakdown`, `provenance`) | money-trail view |
| `ncrp_reconciliation` | per victim: our hop amounts vs the NCRP "disputed amount" rows | reconciliation panel |
| `account_risks` | one per account (below) | risk table, account page |
| `sleeper_clusters` | accounts that woke up together: `account_ids`, `wake_windows`, `shared_counterparties`, `confidence`, `flagged_for_review` | clusters view |
| `entities`, `relations`, `infra_findings`, `infra_links` | infrastructure graph (domains, IPs, hosting customers, registrar accounts, phones); findings such as `origin_leak`, `pivot_domain`, `cross_case_infra`, `registrant_matches_complaint` | infra graph + findings list |
| `correlations` | IP + port + time matches across bank logins, ISP CGNAT records and hosting logs (below) | timeline |
| `operator_subscribers` | subscribers the ISP named for strong correlations | timeline header |
| `request_suggestions` | draft requests to banks, registrars, hosting providers, ISPs and telecoms (below) | request queue |
| `crosscase_alerts` | alerts raised when this case was registered (below) | alert banner |
| `linking` | `tau`, `block_window_hours`, learned VPA aliases | diagnostics |
| `generated_utc` | run time | footer |

**Transaction ids** look like `st_<sha12>:<row>`; account ids look like `BANK:accountnumber` (`HDFC:50200087431926`).

### AccountRisk

```json
{"account_id": "HDFC:50200087431926", "holder": "M/s Shree Ganesh Traders", "is_victim": false,
 "final_band": "high", "band_source": "fusion", "band_reason": "fusion: P = 1.0; strongest indicators: ...",
 "fused": {"p": 1.0, "terms": {"logit_R": 0.4, "logit_p_gbm": 11.9, "...": 0}},
 "rule_score": 0.9975, "rule_band": "high",
 "indicators": [{"id": "rapid_in_out", "label": "Rapid in-out", "group": "behavioural", "raw": 0.91,
                 "lo": 0.3, "hi": 0.8, "weight": 0.7, "score": 1.0, "explanation": "...", "evidence_txn_ids": ["st_...:12"]}],
 "ml": {"p_mule": 0.9999, "model": "lightgbm", "reasons": [{"feature": "rio", "text": "...", "shap": 2.1, "value": 0.91, "evidence_txn_ids": []}]},
 "anomaly": {"score": 0.6, "z": 3.1}, "graph": {"ppr": 0.42, "roles": null},
 "legitimacy": {"L": 0.1, "components": {}}, "taint_share": 0.86, "recurrence": 0.0,
 "victim_hop": 1, "lawful_fact": true, "kyc": {}}
```

- `final_band`: `high` (P ≥ 0.80), `medium` (≥ 0.50), `watch` (≥ 0.25), `low`, or `null` for complainant
  accounts (`band_source: "victim"`). `band_source` is `fusion`, `rules_only` (a model was unavailable) or `victim`.
- `indicators` always has the 11 rule indicators, each with the transactions behind it (link these to the statement rows).
- `ml.reasons` are the top-3 SHAP reasons, each with its transactions.

### Correlation

`strength` is `strong`, `supporting`, `not_attributable` or `rejected`; `reason` explains why in plain words;
`events` carry `source` (`bank_login`, `isp_cgnat`, `hosting_panel`, `registrar`), `ts_utc` **and** `ts_original` + `tz`
(always show both — bank logs are IST, ISP/hosting logs are UTC), `ip`, `port`, `actor`, `what`, `provenance`; `label`
carries the lawful-process label.

### RequestSuggestion

`target_type` (`bank`, `registrar`, `hosting`, `isp`, `telecom`), `org`, `identifiers` (account/IFSC, domains, IP/ASN,
IP + port + UTC time, phone), `period`, `utr_table`, `reason`, `draft` (`template`, `text`), `status` = `"draft — never sent"`.
The engine never sends anything; sending is an officer action in the app.

### CrossCaseAlert

`alert_id`, `entity_id`, `entity_type` (`account`, `phone`, `upi`, `domain`, `ip`, `hosting_customer`, ...),
`cases: [{case, role, role_weight}]`, `recurrence` (alert when ≥ 1.0 in two or more cases), and `trigger_case` in the
analyze result or `created_utc` from `/crosscase`. **`entity_id` is an HMAC pseudonym** (`account:h_5c3c...`), never
the raw value: to show the account, match it against the accounts of the cases listed.

---

## 6. Overrides (re-running with officer decisions)

Send the full current set on every call (`overrides` in the body); the engine re-runs only what they touch and
echoes them in `overrides_applied`.

```ts
{
  column_map?:       { [statement_id]: { [column_index]: role } },
  row_exclusions?:   [{ txn_id, reason, source: "officer" | "ai_action", action_id? }],
  cell_corrections?: [{ txn_id, field, value, reason, source, action_id? }],
  indicator_params?: { [indicator_id]: { lo?, hi?, weight? } },          // M5 rules
  matching?:         { block_window_hours?: 72, link_threshold?: number },  // M3 linking
  entity_merges?:    [{ entity_ids: string[], reason, source, action_id? }],
  link_decisions?:   [{ edge_id, decision: "confirm" | "reject", officer_id }]
}
```

Column maps, exclusions and corrections re-ingest the affected statements; the case is then re-analysed with all overrides applied.
A confirmed candidate edge becomes a fact (taint flows along it); a rejected one is dropped.

---

## 7. Rules the UI must keep

These are part of the contract, not styling:

1. **Facts vs inferences.** Only `status: "fact"` edges (UTR-confirmed or officer-confirmed) are evidence. Draw
   `candidate` edges dashed and keep them out of reports until an officer confirms them. Risk bands are inferences:
   always show `band_reason` and the indicator transactions next to a band; never present High as proof.
2. **Lawful-process label.** Subscriber, KYC and login data come only from the lawful replies: show
   *"obtained via legal process (simulated)"* wherever they appear.
3. **Indicative only.** Geolocation, VPN, Tor and hosting attribution (`indicative: true` on entities/findings) must
   be labelled indicative, never proof of identity or location.
4. **Victims.** Accounts with `is_victim: true` are complainants: label them Victim, never as a risk band.
5. **Masking.** Reports are masked by default (`masked: true`); request unmasked copies only for authorised users.
6. **Drafts are never sent** by the engine; status changes happen in the app.

---

## 8. Cases, and what is not wired yet

- **Case definitions live in `src/case.py` (`CASES`).** The demo has `CASE-A` (complaints V1, V2) and `CASE-B`
  (complaint V3), each listing its complaint and statement files from `data/ps05_sample/`. `analyze` reads the case
  from this manifest; an unknown case id streams an `error` line. **To analyse a new case, add an entry** (complaint
  files under `02_complaints/`, statement files under `01_bank_statements/`). NCRP exports are unit-wide: every case
  reads all of them.
- `/ingest` parses, validates and hash-records an uploaded file and returns its normalised content, but `analyze`
  does not yet pick up uploaded files by `ingest_run_ids`; making cases dynamic (manifest built from uploads) is the
  main integration task left. `ingest_run_ids` and `stages` in the analyze body are accepted and ignored.
- The lawful-reply `/ingest` kinds return correlations computed from the replies in `data/ps05_sample/06_lawful_responses_SIMULATED/`.
- `/trail/{utr}` does not resolve acknowledgement numbers yet (use the victim UTR or victim id).
- Case memory is order-dependent: alerts fire for the **second** case that shares an entity. Re-running the demo
  from scratch (`python -m src.cli cases`) clears case memory and registers CASE-A, then CASE-B.

---

## 9. Timing and failures

- **Startup:** ~20–30 s (model load). **Analyze:** 15–30 s per demo case once statements are cached; the very first
  analysis on a fresh machine takes ~15 min (OCR + parsing, no progress lines meanwhile) unless the §1 warm-up ran.
  Give the backend's HTTP client a long read timeout for `analyze` and `ingest`, or warm up first.
- **OCR:** CPU only, roughly a minute per scanned page on first sight; results are cached in `work/ocr_cache/` by file hash.
- **Errors:** streaming endpoints emit `{"type":"error"}`; GET endpoints return 404 with a message when there is no
  run, account or UTR. Every result is schema-validated (pydantic) before it leaves the engine.
- The engine is **fully offline**: it never looks up, scans or probes any domain or IP; infrastructure work uses the snapshot files only.

---

## 10. Rebuilding and retraining

```powershell
.venv/Scripts/python.exe -m src.cli all          # every phase end to end, ~1.5–2 h on a laptop CPU (or: make all)
.venv/Scripts/python.exe -m src.cli <phase>      # setup ncrp m1 m2 eda m3 sim m6 m7 m8 m9 m10 cases eval outputs notebooks
.venv/Scripts/python.exe -m pytest -q            # 37 tests: one per data trap + acceptance checks; the NCRP-data privacy test skips when data/ncrp_real is absent
```

Integration does not need this. A full rebuild needs `data/ncrp_real/` restored first (the real NCRP exports, kept
outside this folder; privacy step `ncrp` pseudonymises them before any analysis) and the HMAC key; it regenerates
the simulator data, models and reports.
Each phase appends a five-line report to `outputs/phase_reports.md`; `outputs/FINAL.md` has the evaluation table,
assumptions and risks; `models/cards/` has one model card per component.

All thresholds live in `config.yaml`, each with a comment (bands, linking window, trail cut-offs, rule ramps, fusion weights).

---

## 11. Code map

| Path | What |
|---|---|
| `src/server.py` | the HTTP API above |
| `src/engine.py` | `run_case`: the single path used by the API, CLI, reports and evaluation |
| `src/case.py` | case manifests, statement cache, case bundle |
| `src/ingest/` | readers (Excel/CSV/text PDF), OCR, column mapper (M1), complaints and NCRP parsing, privacy step |
| `src/normalize/` | dates, amounts, UTRs, balance chain, narration parser (M2), counterparty exit typing |
| `src/link/` | transaction linking (M3) |
| `src/trail/` | money-trail attribution (M4): FIFO fraud-funds-first, pro-rata band |
| `src/features/`, `src/models/` | account features, rules (M5), simulator, mule classifier (M6), anomaly + sleepers (M7) |
| `src/graph/` | PPR and role models (M8) |
| `src/infra/` | infrastructure graph, link scorer, origin leak, pivot, IP-time correlation (M9) |
| `src/fusion/` | fusion (M10) and case memory |
| `src/report/` | PDF/Excel reports, request drafts, model cards |
| `src/schema.py` | pydantic contract models |
| `src/eval/` | evaluation harness |

## 12. Troubleshooting

- `UnicodeEncodeError` on Windows: set `PYTHONIOENCODING=utf-8`.
- No `make` on Windows: use `python -m src.cli <phase>`.
- PaddleOCR `ConvertPirAttribute2RuntimeAttribute` error: already handled (`enable_mkldnn=False`); if PaddleOCR is
  unavailable the engine falls back to Tesseract (`/health` shows which OCR engines exist).
- Port 8001 busy: start uvicorn with another `--port` and point `ENGINE_URL` at it.
