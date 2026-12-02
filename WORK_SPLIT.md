# DhanSutra (PS05): Work split between the two teammates

This doc says who builds what, where the boundary between the two halves sits, and the exact data
contract that crosses it. Both halves can be built in parallel once Phase 0 (the contract freeze) is done.

| | Teammate A: **App and AI Council** | Teammate B: **Analysis Engine and ML** |
|---|---|---|
| Owns | `frontend/` (React + Vite), `backend/` (Fastify, Node), the Ollama multi-agent "AI Council", the request workflow, the evidence pack, access control | `backend/engine/` (Python): the ten blueprint components M1–M10 (ingestion and OCR, narration parsing, linking, trail attribution, rules, mule classifier, anomaly and sleepers, graph, infrastructure, fusion and case memory), plus the case report and request drafts |
| State | Stateful: app database, evidence originals, cases, users, workflows, audit log | Engine store only (`backend/engine/store/`): evidence table, case memory, run results. Same inputs + overrides + model versions + case-memory version → same outputs |
| Never does | Re-implement any analysis, scoring, banding, cross-case matching or report content | Write to the app database, call Ollama, serve the UI, run the request workflow, decide who may see what |

Source documents this plan is based on: `DhanSutra Money-Trail and Fraud Infrastructure Intelligence (PS05).pdf`
(proposal), `DhanSutra_PS05_Wireframes.pdf/.jpg` (screens S01–S12), `DhanSutra prototype.html` (visual
style), `README.md` (synthetic data), `PS05_synthetic_*` (data and answer keys), and
`DhanSutra PS05 — Multi-Model ML Blueprint & Build Prompt.pdf` (the "blueprint": Teammate B's spec).

**Revision 2026-11-28: what changed so the blueprint fits without collisions** (Teammate A, please review):
- **Cross-case memory** (entity index, recurrence, alerts) moved to the engine (M10). The app keeps the
  alert inbox, need-to-know access and S11.
- **Case report** (PDF and Excel) and **request drafts** from `07_request_templates/` moved to the engine.
  The app keeps the hash report, the inferences annex, masking by role, bundling, the request workflow and
  export audit.
- **Banding:** M10 fusion sets the final band (High / Medium / Watch / Low; complainants tagged Victim) and
  falls back to the rule score R′ when a model is missing. This replaces "rules set the band; ML raises it
  by one step".
- **Indicators:** M5 scores 11 ramp indicators (0 to 1) instead of 5 yes/no ones. The `thresholds`
  override is now `indicator_params`.
- **Contract:** `Transaction` uses the blueprint's common schema; trail `match_type` is
  `utr_exact | matched_amount_time | suggested`; new `CrossCaseAlert` and `CaseReport`; new
  `entity_merges` override.
- **Engine API:** the blueprint's six endpoints plus `/health` and `/case/{id}/analyze` (§7.1).
- **Engine store:** the engine keeps its own SQLite store and never writes the app database.

---

## 1. Ground rules both teammates follow

1. **Facts and inferences never mix.** A fact has an evidence reference (file SHA-256 + page + line). A
   model or AI output is an *inference*: it is drawn dashed, it is labelled, and it never enters the
   money trail or the court report unless an officer confirms it against source rows.
2. **Rules sit under every model.** The M5 rule score R′ is always computed, and the rule engine (M5)
   and trail engine (M4) never depend on a learned model. M10 fusion sets the final band (High ≥ 0.80,
   Medium 0.50–0.80, Watch 0.25–0.50, Low below). If a learned model fails, M10 drops its term and the band
   falls back to R′, so the map still colours. Complainant accounts are tagged Victim and kept out of mule
   banding. The AI Council cannot change a band at all.
3. **The officer approves every change.** The AI Council only *proposes* actions. Nothing is applied
   until an officer clicks Approve. Every proposal, approval, rejection and re-run is in the audit log.
4. **Every number opens its source row.** Every transaction, edge, indicator and finding carries
   provenance back to the original file, page and line.
5. **Offline first.** No statement leaves the machine. The engine uses only the offline snapshots in
   `05_infrastructure/` and never makes a live lookup. The app's one logged gateway (A1.10) can be switched
   off; anything it fetches stays app-side and never feeds the engine.
6. **One contract, versioned.** All data crossing the A↔B boundary follows `backend/contracts/*.schema.json`.
   Every engine response carries `contract_version`, `engine_version`, `model_versions` (one per M1–M10)
   and `case_memory_version`.
7. **Reproducible runs.** Each analysis run is stored with its inputs, overrides, versions and case-memory
   version, so any result shown in court can be regenerated exactly.

---

## 2. Repository layout

```
D:\ds\
├── frontend/                     ← Teammate A (React + Vite + TypeScript)
│   ├── src/
│   │   ├── api/                  typed client, SSE subscription
│   │   ├── screens/              S01–S12 + AI Council
│   │   ├── components/           graph, tables, entity drawer, action cards
│   │   └── theme/                tokens ported from "DhanSutra prototype.html"
│   └── vite.config.ts
├── backend/                      ← Teammate A (Fastify + TypeScript)
│   ├── src/
│   │   ├── routes/               REST API for the frontend
│   │   ├── services/             cases, evidence, pipeline, crosscase, requests, reports, audit
│   │   ├── council/              Ollama agents, debate orchestrator, action catalogue, probe runner
│   │   ├── engine-client/        HTTP / CLI / mock adapters to the Python engine
│   │   └── db/                   schema, migrations
│   ├── contracts/                ← SHARED: JSON Schemas + sample payloads (both teammates edit, by PR)
│   ├── storage/                  evidence originals (read-only after upload), exports
│   └── engine/                   ← Teammate B (Python; = the blueprint's dhansutra-ml/ root)
│       ├── src/                  ingest/, normalize/, link/, trail/, features/, models/, graph/, infra/,
│       │                         fusion/, report/, server.py (FastAPI /v1/*), cli.py (same operations)
│       ├── notebooks/            01_eda … 08_eval
│       ├── tests/                one unit test per data trap; fixtures (300 labelled narration rows)
│       ├── models/               trained artifacts + cards/ (one model card per M1–M10)
│       ├── store/                engine.sqlite: evidence table, case memory (M10), run results
│       ├── data/                 ps05_sample/, ncrp_real/ (training and test data; never committed)
│       ├── config.yaml           every threshold, with a comment saying why
│       ├── Makefile              `make all` runs end to end
│       └── requirements.txt
└── (existing docs and PS05_synthetic_* data stay where they are)
```

### How the backend reaches the engine

Teammate B's code and model files live **inside `backend/engine/`**, so the backend directory is
self-contained. The engine is reached in one of four modes, set by `ENGINE_MODE` in `backend/.env`:

| Mode | What happens | When to use |
|---|---|---|
| `spawn` (**default**) | Fastify starts `uvicorn src.server:app --port 8001` (working directory `backend/engine/`) as a child process on boot and calls it over `http://127.0.0.1:8001/v1`. Models load once and stay in memory. | Normal dev and demo |
| `external` | Fastify calls an engine already running at `ENGINE_URL`. | Teammate B running the engine in their own terminal or debugger |
| `cli` | Fastify runs `python -m src.cli <op> --in req.json --out res.json` (in `backend/engine/`) per call. | Fallback if HTTP is a problem; slower because models reload per call |
| `mock` | Fastify answers from a synthetic world's `99_answer_key/` and `98_ml_labels/`. Clearly labelled MOCK in the UI. | Teammate A building screens before the engine is ready |

The HTTP service is recommended over the CLI because OCR and ML models are slow to load. Loading them once
and keeping them warm makes uploads feel live.

---

## 3. End-to-end flow

```mermaid
sequenceDiagram
    participant IO as Officer (frontend)
    participant BE as Fastify backend (A)
    participant EN as Python engine (B)
    participant AI as AI Council / Ollama (A)

    IO->>BE: create case, upload complaint + statements
    BE->>BE: SHA-256 each file, store original read-only, audit
    BE->>EN: /ingest (per file: complaint, NCRP, statement; streamed progress)
    EN-->>BE: column mapping, normalised rows, balance check
    BE-->>IO: live progress (SSE), files needing mapping
    BE->>EN: /case/{id}/analyze (link, trail, risk, infra, correlate, fusion)
    EN-->>BE: indicators, model scores, fused bands, sleeper clusters, trail edges, infra findings, cross-case alerts
    BE->>BE: store run and cross-case alerts (need-to-know)
    BE->>AI: case brief (engine findings + rule results + data-quality issues)
    AI->>BE: probe queries (read-only, constrained)
    BE-->>AI: probe results
    AI-->>BE: debate transcript, verdicts, suggestions, proposed actions
    BE-->>IO: AI Council panel with action cards
    IO->>BE: approve action(s)
    BE->>EN: re-run affected stage with overrides
    EN-->>BE: new results
    BE-->>IO: diff (before / after), audit entry
```

---

## 4. Teammate B: Analysis Engine and ML (in depth)

**Spec:** `DhanSutra PS05 — Multi-Model ML Blueprint & Build Prompt.pdf` (the "blueprint"). Its ten
components (M1–M10), formulas, defaults, exact-algorithm table (libraries and challengers), data traps,
phases, validation targets and acceptance list are Teammate B's spec, exactly as written. They are not
repeated here. This section maps the blueprint onto `backend/engine/` and lists only what crosses to
Teammate A.

### B0. Blueprint rules the engine keeps
- `backend/engine/` is the blueprint's `dhansutra-ml/` root (layout in §2). Python 3.11 and the
  blueprint's stack. All random seeds fixed. Every threshold lives in `config.yaml` with a comment saying why.
- **Fully offline:** infrastructure work uses the snapshot files only. No live lookups, scanning or probing.
- **Never train on the 13 sample statements;** they are the final test set. Split by acknowledgement or
  case and by time; no case sits in both train and test.
- **Privacy, step 0:** `data/ncrp_real` is HMAC-SHA256 pseudonymised (key from env var `DHANSUTRA_HMAC_KEY`)
  before any analysis, and no raw value from it ever appears in logs, notebooks, reports or responses.
  Identifiers in model features and in the engine store are HMAC-hashed. Case evidence uploaded by the
  app comes back to the app with its raw values (officers and request drafts need them); the app masks
  on display.
- **Evidence:** the engine re-hashes every file it reads and rejects it if the SHA-256 differs from the
  `file_sha256` the app sent. It keeps the blueprint's evidence table for provenance; the app stays the
  custodian of the originals (A1.3).
- Lawful-response data is labelled "obtained via legal process (simulated)". Geolocation, VPN, Tor and
  hosting attribution are labelled indicative.
- No stage is stubbed, mocked or skipped. (The app's mock engine, A1.11, is Teammate A's tool and separate.)

### B1. Engine store (the only state B keeps)
- `backend/engine/store/engine.sqlite` holds: the evidence table, **M10 case memory** (exact-match entity
  index on HMAC values, role-weighted recurrence, exclusion list, alerts) and each run's results keyed by
  `run_id` (served by the GET endpoints in §7.1).
- The engine never writes the app database; the app never writes the engine store.
- Reproducible: same inputs + same overrides + same model versions + same `case_memory_version` → same outputs.

### B2. The ten components

| # | Component (blueprint §3–§4) | Blueprint phase | Module in `src/` | Contract output (§6) |
|---|---|---|---|---|
| M1 | Layout and column mapper: PaddleOCR PP-Structure / pdfplumber; LightGBM column classifier + Hungarian assignment checked by the balance chain (λ = 5). Also reads complaints and NCRP workbooks / `records_*.csv` (traps 7–8) | 2 | `ingest/`, `normalize/` | Statement, ColumnMapping, Transaction, BalanceCheck, complaint result |
| M2 | Narration extractor: bank-specific regex grammar + CRF tagger | 3 | `normalize/` | Transaction `utr_*` and `cp_*` fields |
| M3 | Transaction and entity linker: blocking, calibrated LightGBM pair scorer (τ for precision 0.99), max-weight matching; account entity resolution | 4 | `link/` | TrailEdge `match_type`, `p_link`; merged account entities |
| M4 | Trail attribution: FIFO taint lots, lowest-intermediate-balance cap, pro-rata sensitivity band | 5 | `trail/` | Trail, TrailEdge |
| — | Feature engineering (`features.md`) | 6 | `features/` | internal |
| M5 | Rule engine: 11 ramp indicators, weighted noisy-OR, legitimacy dampener (γ = 0.5) | 7 | `models/` | AccountRisk `indicators`, `legitimacy`, `rule_score` |
| M6 | Mule classifier: LightGBM (focal loss, monotone constraints, Optuna), SHAP top three reasons; XGBoost challenger (CatBoost dropped 2026-11-28, config `mule.learners`) | 7 | `models/` | AccountRisk `ml` |
| M7 | Anomaly and sleepers: Isolation Forest; HDBSCAN on Jaccard distance of post-wake 6-hour bins | 7 | `models/` | AccountRisk `anomaly`, SleeperCluster |
| M8 | Graph: amount-weighted Personalized PageRank (α = 0.15, hubs absorbing); GraphSAGE roles; GAT and node2vec + LightGBM challengers | 8 | `graph/` | AccountRisk `graph` |
| M9 | Infrastructure: domain-risk logistic model, specificity-weighted link scorer, origin-leak detector, IST/UTC normaliser, CGNAT-aware IP-time matcher. Also reads the lawful replies | 9 | `infra/` | Entity, Relation, InfraFinding, Correlation |
| M10 | Fusion and case memory: stacked logistic regression + isotonic calibration, bands; role-weighted recurrence and alerts | 10 | `fusion/` | AccountRisk `fused`, `final_band`; CrossCaseAlert |
| — | Evaluation (notebook `08_eval`) | 11 | `notebooks/` | `eval_report.md` + `eval_report.json` |
| — | Outputs: case report (PDF and Excel), draft information requests from `07_request_templates/`, model card per M1–M10 | 12 | `report/` | CaseReport, RequestSuggestion |

### B3. Interface duties (added so the app can plug in; they change no blueprint algorithm)
- **Overrides:** every `/v1/*` POST accepts `overrides` (§6.10), applies them at the right component and
  echoes `overrides_applied`. `column_map`, `row_exclusions`, `cell_corrections` → M1 (skip prediction for
  overridden columns); `matching`, `entity_merges` → M3; `link_decisions` → M3/M4 (a confirmed edge becomes
  a fact, a rejected one is dropped); `indicator_params` → M5. Everything downstream re-runs.
- **Mapping review:** when a statement's balance-pass share is below 0.95 after within-day reordering, M1
  writes the blueprint's mapping-review record and sets `needs_review: true`; the app opens S04.
- **Progress:** slow calls stream NDJSON progress (for example `OCR page 8 of 14`).
- **Envelope** (§6.1) on every response, with a version for each of M1–M10.
- **`eval_report.json`** with the same numbers as `eval_report.md`, for the app's "Engine health" panel.
- **Endpoints go live phase by phase** (§10) instead of all at blueprint Phase 12, so the app is never blocked.

### B4. Validation (blueprint §5 and acceptance list; all must pass)
- ≥ 95% of rows across all 13 statements pass the balance chain with no manual fix (including the scanned BoB).
- Column mapping ≥ 98% (leave-one-bank-out); narration entity F1 ≥ 0.95 (300 hand-labelled rows in
  `tests/fixtures`); link precision / recall ≥ 0.99 / 0.95.
- Complete trails from the V1, V2 and V3 UTRs through L1, L2, L3 to the exits, each hop tied to its source
  row; Rs error within 1% of each victim's loss; reconciled against NCRP Disputed Amount.
- All 8 mule accounts that have statements in High with reasons; K1 and K2 below Medium.
- Unseen typologies: PR-AUC and recall at top 10% (leave-one-typology-out).
- `fintrade-max.com` found by pivoting; no CGNAT login linked without a port match; IST and UTC line up.
- CASE-B links to CASE-A automatically through L2b and L2c.
- A test greps every output for phone and email patterns and finds no raw value from `data/ncrp_real`.
- One unit test per data trap (blueprint traps 1–12).

### B deliverables checklist
- [ ] `backend/engine/` laid out as blueprint Phase 0 (§2), `requirements.txt`, `Makefile` (`make all` runs end to end)
- [ ] `eda.md`, `features.md`, notebooks `01_eda` to `08_eval`
- [ ] M1–M10 built and trained; every challenger benchmarked and the winner kept
- [ ] Model card per M1–M10 in `backend/engine/models/cards/`
- [ ] All endpoints in §7.1 returning schema-valid JSON (validated with pydantic)
- [ ] Engine store with case memory
- [ ] `eval_report.md` + `eval_report.json`: every target PASS or FAIL with its number, confusion matrix by band, ablation (rules only, plus GBM, plus graph, full)
- [ ] Final note: evaluation table, every assumption made, five biggest risks if this went live
- [ ] `backend/engine/README.md`: setup (including PaddleOCR / tesseract / poppler on Windows) and how to run

---

## 5. Teammate A: App and AI Council (in depth)

Everything stateful and user-facing, plus the Ollama agents.

### A1. Backend (Fastify, TypeScript)

**A1.1 Config and boot**
- `.env`: `ENGINE_MODE`, `ENGINE_URL`, `PYTHON_BIN`, `OLLAMA_URL`, council model names, `DATA_DIR`,
  `GATEWAY_ENABLED`, `DB_URL`.
- On boot: start the engine (spawn mode), check `/v1/health`, check Ollama `/api/tags`, and report
  status to the UI. Each dependency degrades gracefully if missing (see §9).

**A1.2 Database** (SQLite via `better-sqlite3` + Drizzle for zero setup; schema kept Postgres-compatible
to match the proposal's PostgreSQL target)
- `users`, `cases`, `case_members`
- `evidence_files` (sha256, original name, size, kind, source, received_at, stored path, uploaded_by)
- `pipeline_runs` (stage, engine/model/contract versions, overrides snapshot, status, timings)
- `statements`, `column_mappings`, `transactions` (normalised, with provenance), `balance_failures`
- `accounts`, `rule_results`, `ml_scores`, `sleeper_clusters` (copies of engine output)
- `trails`, `trail_edges` (status fact/candidate, officer decision)
- `entities`, `relations`, `infra_findings`, `correlations` (copies of engine output, for search and the graph)
- `crosscase_alerts` (from the engine's case memory, with per-case access state)
- `lawful_requests`, `request_events`, `responses`
- `council_debates`, `council_messages`, `council_actions`, `probes`
- `audit_log` (append-only, hash-chained)

**A1.3 Evidence store and integrity**
- SHA-256 every upload *before* parsing. A duplicate hash is rejected as a duplicate.
- Originals are stored read-only and never modified. All fixes are stored as overrides, never as file edits.
- Hash report export (file, received from, received at, SHA-256, rows, re-verification result) to
  support the certificate under Section 63, Bharatiya Sakshya Adhiniyam.

**A1.4 Pipeline orchestration**
- Job queue per case: ingest each file → analysis stages in order → council (optional).
- Calls the engine through the adapter in `engine-client/` (spawn/external/cli/mock), validates every
  response against `contracts/` schemas, and stores results as a new `pipeline_run`.
- **Re-runs with overrides:** collects all approved overrides for the case, re-runs only the affected
  stage and everything after it, and stores a **diff** against the previous run (rows changed, edges
  added/removed, band changes).
- **Live updates** to the frontend via Server-Sent Events: file progress, stage done, new edges (so
  "the map builds live as files are processed"), alerts.

**A1.5 Graph assembly**
- Builds the S05 graph from trail edges + infrastructure entities/relations + phones + inferences.
- Layers: Money, Infrastructure, Phones, Inferences. Solid = fact with evidence reference; dashed = inference.
- Node risk colour from `final_band`; recurrence badges from cross-case memory.

**A1.6 Cross-case alerts (S11)**
- The entity index, role-weighted recurrence, exclusion list and alert rule belong to the engine's M10
  case memory (§4 B1). The app does not re-implement any of them.
- After each run, store the engine's `CrossCaseAlert`s in `crosscase_alerts` and raise a **cross-case
  alert**. The other case stays hidden until access is granted (need-to-know). The app alone decides who
  sees an alert (R4C analyst, case owners).
- S11 shows both case maps from stored data, bridged by the shared entity, with the engine's recurrence values.
- **Success measure:** uploading the second sample case links it to the first automatically (CASE-B to
  CASE-A through L2b and L2c).

**A1.7 Lawful requests (S10)**
- The engine returns each request already drafted from `07_request_templates/` (bank, registrar, hosting,
  ISP), with exact identifiers, timestamp, time zone and port (`RequestSuggestion.draft`). The app does not
  fill templates; the officer can edit the draft text in S10.
- Workflow: Draft → Submitted → Approved (supervisor only) → Sent → Reply in → Attached. The officer picks
  the legal provision.
- Tracker with ages and reminders (7 and 14 days). Replies are sent to the engine (`/ingest` with the reply
  kind) and attached to the trail as sourced facts, closing the loop.

**A1.8 Reports (S12)**
- The engine renders the **case report** (PDF and Excel: trail graph, per-hop table with source references,
  account risk table with reasons, infrastructure findings with confidence and "indicative" labels,
  timeline in IST and UTC, draft requests) via `POST /v1/case/{id}/report`, written to an `out_dir` the app
  gives under `backend/storage/exports/`.
- The app adds the **hash report**, the requests and replies log and the optional "Annex: inferences" (AI
  Council output, clearly marked "not evidence"), bundles the evidence pack and audits every export.
- Facts only by default. The app decides masking by role: it asks the engine for a masked report by
  default, and an unmasked copy only for authorised roles.

**A1.9 Auth, roles, audit**
- Roles from the proposal: IO (own cases), supervisor (unit cases, approves outgoing requests), R4C analyst
  (cross-case alerts), administrator (users only, no case data), auditor (read-only log). For the
  hackathon: simple login + role switcher; MFA is noted as future work.
- **Audit log:** every view, upload, edit, export, request, council action and approval, append-only,
  each entry hashed with the previous entry's hash. An auditor screen verifies the chain.

**A1.10 Lookup gateway**
- One switch (S01, S08). Off / air-gapped: use the offline snapshots only. Every lookup is logged with a
  count of how many were served from cache. The engine never uses the gateway (blueprint: fully offline);
  the switch governs app-side lookups only.

**A1.11 Mock engine** (built first, so the frontend is not blocked)
- Serves contract-shaped responses built from `99_answer_key/` + `98_ml_labels/` of a chosen synthetic
  world (default `world_0002_demo_s20002`). The UI shows a "MOCK ENGINE" badge.
- Doubles as a contract test: once the real engine exists, both must pass the same schema checks.

### A2. AI Council (Ollama multi-agent debate)

**Purpose:** several local models argue about the engine's findings and the rule results, then propose
concrete, reviewable suggestions and process changes. They are a second opinion, never a source of evidence.

**A2.1 Agents** (each role can use a different Ollama model, so their blind spots differ)

| Role | Stance | Typical output |
|---|---|---|
| **Prosecutor** | Argues the findings are right; looks for missed links and extra patterns | "L2b's pass-through and fan-in match L2a; propose a pattern probe for the same timing in other accounts" |
| **Defence / Sceptic** | Argues for innocent explanations: salary, merchant, aggregator, data error | "Credits on K1 are kirana UPI collections; the structured-amount trigger is a coincidence of price points" |
| **Data Auditor** | Checks data quality: mapping confidence, balance failures, OCR, missing statements, time zones | "Column 5 in F05 mapped as balance at 0.62 confidence; values look like credits. Propose a remap." |
| **Chair** | Reads the full debate, decides, ranks suggestions, emits the final action list | Structured verdicts + action proposals |

The number of agents, the rounds and the model per role are all set in config.

**A2.2 Inputs: the case brief**
- The backend builds a compact, token-budgeted JSON digest per debate scope: counts, flagged accounts
  with indicators and ML contributions, candidate (unconfirmed) edges, balance failures with suggested
  causes, low-confidence column mappings, infra findings and correlations, legitimacy scores (M5).
- Every item carries its ID (`txn_id`, `account_id`, `edge_id`, `finding_id`) so agents can cite it.
- **Scopes:** whole case, one stage (mapping/balance, risk, trail, infra), or one account (the "AI second
  opinion" button on S06).

**A2.3 Debate protocol**
1. **Opening:** each agent independently reviews the brief and states claims, each citing IDs.
2. **Probes:** agents may request read-only *pattern probes* (A2.5). The backend runs them and returns
   the results to all agents.
3. **Rebuttal rounds** (default 2): each agent sees the others' claims and agrees, disputes or refines.
   The debate stops early on consensus.
4. **Verdict:** the Chair outputs, per finding, `agree | disagree | uncertain` with reasons, a ranked
   list of suggestions, and typed **action proposals**.
- All outputs use Ollama structured outputs (`format` = JSON schema). Invalid JSON is retried once and
  then dropped with a note.
- **Grounding check:** the backend verifies every cited ID exists. Claims that cite nothing or cite
  unknown IDs are marked "ungrounded" and shown greyed out.
- Transcripts stream to the UI over SSE and are stored in `council_messages`.

**A2.4 Action catalogue** (the only ways the council can "dictate the process")

| Action | Payload | Applied by | Effect |
|---|---|---|---|
| `REMAP_COLUMN` | statement_id, column index, new role | engine re-run (M1→) | `overrides.column_map` |
| `EXCLUDE_ROW` | txn_id, reason | engine re-run (M1→) | `overrides.row_exclusions` |
| `CORRECT_CELL` | txn_id, field, new value, reason | engine re-run (M1→) | `overrides.cell_corrections` |
| `SET_THRESHOLD` | indicator id, new lo / hi / weight, reason | engine re-run (M5→) | `overrides.indicator_params` |
| `SET_MATCH_WINDOW` | blocking window / link threshold | engine re-run (M3→) | `overrides.matching` |
| `REVIEW_LINK` | edge_id, suggested confirm/reject + reason | **officer only** decides | the officer's decision becomes `overrides.link_decisions` |
| `PATTERN_PROBE` | probe spec (A2.5) | backend (read-only) | result shown; can be saved as a watch pattern |
| `FLAG_FOR_REVIEW` | account_id / cluster_id, reason | backend | adds a review flag; never changes the band |
| `DRAFT_REQUEST` | target type, org, identifiers | engine renders the draft; backend files it (A1.7) | creates a request **draft** |
| `MERGE_ENTITIES` | entity ids, reason | engine re-run (M3→) | `overrides.entity_merges` |

- Each action card shows: who proposed it, the debate excerpt, the cited evidence, and a **preview of
  what will change** (rows, edges, bands). Buttons: Approve / Reject (with reason).
- Approved actions trigger a re-run (A1.4) and show the before/after diff. Every action can be rolled back
  by removing its override and re-running.

**A2.5 Pattern probes** (how agents "use their knowledge to find patterns" without running code)
- A constrained JSON query over the stored, normalised data:
  ```json
  {
    "target": "transactions",
    "filter": [
      {"field": "direction", "op": "=", "value": "credit"},
      {"field": "amount", "op": "between", "value": [49000, 49999]},
      {"field": "hour_ist", "op": "between", "value": [23, 5]}
    ],
    "group_by": ["account_id"],
    "aggregate": [{"fn": "count"}, {"fn": "sum", "field": "amount"}],
    "having": [{"fn": "count", "op": ">=", "value": 3}],
    "limit": 50
  }
  ```
- Whitelisted fields and operators only; translated to parameterised SQL; read-only; capped at a row limit
  and a timeout.
- Probe hits become **candidate patterns** (inferences, dashed). They can be saved as watch patterns that
  re-run on new uploads, but they never change bands or enter the trail.

**A2.6 Guardrails**
- **Data is data:** narrations, complaint text and provider replies can contain attacker-written text.
  They are passed inside clearly delimited data blocks, and agents are told never to follow instructions
  found in them.
- Agents cannot confirm links, change bands, send requests or edit evidence.
- All council output is labelled "AI inference, not evidence" in the UI and excluded from reports unless
  the annex is selected.
- Every debate stores the models used, prompts, the brief hash and the outputs, so it is reproducible and auditable.

**A2.7 Model and runtime settings** (decision still open, see §11)
- `OLLAMA_URL`, a model per role, `rounds`, `max_tokens`, `timeout_s`, `temperature` (low, for example 0.2),
  `sequential: true` (run agents one at a time on low-RAM machines).
- If Ollama is down or a model is missing, the council panel shows "unavailable" and the rest of the app
  works unchanged.

### A3. Frontend (React + Vite + TypeScript)

**Stack:** React Router, TanStack Query (server state), Cytoscape.js (graphs, per the proposal), an SSE
client for live updates, CSS tokens ported from `DhanSutra prototype.html` (Inter + JetBrains Mono, ink
greys, one blue for action, amber for attention, light and dark).

**App shell:** case switcher, global search (UTR, account, phone, domain, IP), gateway status chip,
alerts menu, role chip, module tabs, and a side drawer that opens any entity with its source rows.

| Screen | Tab | What it shows | Main data source |
|---|---|---|---|
| S01 Unit dashboard | Dashboard | open cases, files needing mapping, requests awaiting reply, cross-case alerts, my cases sorted by next action, ingestion queue, gateway status | backend aggregates |
| S02 Case overview | Case | complaint summary, victims, victim UTRs, totals traced, status | M1, M4 |
| S03 Evidence intake | Evidence | file list with SHA-256, type, stage, rows, balance-check %, drop zone | A1.3, M1 |
| S04 Fix mapping | Evidence | original page image beside parsed rows, failed rows with likely cause and suggested fix, column role editor | M1 |
| S05 Money trail graph | Money trail | hop-by-hop graph, hop table, timeline replay, layers, selected-link panel, candidates awaiting confirmation | M3, M4, M9, A1.5 |
| S06 Account risk profile | Risk | fused band with each model's term, 11 indicators (score, raw value, evidence rows), legitimacy score, mule probability with top three SHAP reasons, anomaly score, graph role and PPR, activity chart, AI second opinion | M5–M8, M10, A2 |
| S07 Risk list / clusters | Risk | all accounts by band (High, Medium, Watch, Low; Victim), sleeper clusters for review | M7, M10 |
| S08 Domain and IP intelligence | Infrastructure | registration, DNS, CT certs, related domains, IP/ASN/hosting, shared-infrastructure finding | M9 |
| S09 Timeline | Timeline | money and infrastructure events on one UTC/IST timeline, correlations with strength | M9 |
| S10 Legal requests and replies | Requests | draft editor (engine drafts), provision picker, approval state, tracker, reply ingestion | A1.7, engine drafts |
| S11 Cross-case alert | Cross-case | both case maps side by side bridged by the shared entity, shared-entity table, recurrence register | M10, A1.6 |
| S12 Reports and evidence pack | Reports | section picker, preview, masking, hash report, PDF/Excel export | engine case report, A1.8 |
| Audit | Audit | hash-chained log with chain verification | A1.9 |
| **AI Council** (new) | AI Council | debate lanes per agent, streamed messages, Chair verdict, action cards with preview and Approve/Reject, history of approved/rejected actions and diffs | A2 |

Graph conventions everywhere: solid line = fact (with evidence reference), dashed = inference, node colour =
risk band, badge = recurrence count.

### A deliverables checklist
- [ ] `frontend/` and `backend/` scaffolds, one command to run both (`npm run dev` at each, or a root script)
- [ ] Contract schemas + sample payloads in `backend/contracts/` (with B)
- [ ] Mock engine serving `world_0002_demo_s20002`
- [ ] Evidence store, hashing, case CRUD, SSE progress
- [ ] All screens in the table above, wired to real endpoints
- [ ] AI Council: orchestrator, 4 roles, probes, action catalogue, approval → re-run → diff
- [ ] Cross-case alert inbox and need-to-know access on the engine's alerts; S11
- [ ] Requests workflow on engine drafts; evidence pack (engine case report + hash report + annex)
- [ ] Audit log with chain verification
- [ ] Graceful degradation (engine down, ML missing, Ollama down)

---

## 6. Shared data contract (`backend/contracts/`)

Written as JSON Schema; both sides generate types (TypeBox/zod on Node, pydantic on Python). Shown here in
TypeScript-like notation. All times are ISO-8601. `*_utc` fields end in `Z`; originals are kept verbatim.

### 6.1 Envelope (every engine response)
```ts
{
  contract_version: "1.0",
  engine_version: string,
  model_versions: Record<string, string>,   // one per component, e.g. { M1: "m1-2026-11-30", M6: "lgbm-v3", ... }
  case_memory_version: string,
  run_id: string,                            // echoed from request
  overrides_applied: Overrides,
  warnings: string[],
  result: ...                                // endpoint-specific
}
```

### 6.2 Provenance
```ts
{ file_sha256: string, file_name: string, page: number | null, line: number | null, cell?: string }
```

### 6.3 ColumnMapping
```ts
{
  statement_id: string,
  amount_mode: "debit_credit" | "amount_drcr" | "signed" | "suffix",
  date_format: string,
  needs_review: boolean,
  columns: Array<{
    index: number, header: string, sample_values: string[],
    role: "txn_date"|"value_date"|"datetime"|"time"|"narration"|"ref"|"debit"|"credit"|"amount"|"drcr"|"balance"|"serial"|"branch"|"unknown",
    confidence: number,                      // 0..1
    alternatives: Array<{ role: string, confidence: number }>,
    overridden: boolean
  }>
}
```

### 6.4 Statement + Transaction
```ts
Statement {
  statement_id: string, file_sha256: string, bank: string, layout_family: string,
  account: { account_id: string, number: string, holder: string, ifsc?: string },
  period: { from: string, to: string }, opening_balance: number, closing_balance: number,
  method: "xlsx" | "csv" | "pdf_text" | "pdf_ocr", rows: number
}

Transaction {                                // blueprint Phase 2 common schema + the app's keys
  txn_id: string,                            // stable: `${statement_id}:${posting_order}`
  statement_id: string, account_id: string,
  posting_order: number, display_row: number,
  source_file: string, sha256: string, page: number | null, line: number | null, cell?: string,  // = Provenance
  account_no: string, bank: string, ifsc: string | null, holder: string,
  ts_local: string, ts_utc: string | null,
  ts_precision: "second" | "minute" | "date" | "decoded_hour",
  value_date: string | null,
  direction: "DR" | "CR", amount: number, balance: number | null,
  channel: "UPI"|"IMPS"|"NEFT"|"RTGS"|"ATM"|"POS"|"AEPS"|"CASH"|"CHEQUE"|"KYC"|"OTHER",
  utr_raw: string | null, utr_canonical: string | null, utr_decoded_date: string | null,
  cp_name: string | null, cp_account_masked: string | null, cp_ifsc: string | null,
  cp_vpa: string | null, cp_bank: string | null, atm_id?: string, cp_internal_account_id?: string,
  narration_raw: string,
  parse_confidence: number,                  // 0..1
  balance_ok: boolean | null,                // null when excluded or unchecked
  excluded: boolean,
  corrections: Array<{ field: string, from: any, to: any, source: "officer" | "ai_action", action_id?: string }>
}
```

### 6.5 BalanceCheck
```ts
{
  statement_id: string, rows_total: number, rows_pass: number, pass_rate: number,
  failures: Array<{
    txn_id: string, expected_balance: number, read_balance: number, delta: number,
    likely_cause: "ocr_digit" | "column_shift" | "wrapped_narration" | "missing_row" | "unknown",
    suggested_fix?: { field: string, from: any, to: any, explanation: string }
  }>
}
```

### 6.6 Risk
```ts
IndicatorId = "rapid_in_out" | "many_small_credits" | "round_figure_layering" | "dormant_active" |
              "repeated_counterparties" | "out_of_pattern_flow" | "victim_proximity" |
              "cash_crypto_exit" | "atm_spread" | "night_activity" | "new_account"   // M5 #1–#11

AccountRisk {
  account_id: string,
  is_victim: boolean,                        // complainant accounts: kept out of mule banding
  indicators: Array<{
    id: IndicatorId, group: "behavioural" | "evidence",
    label: string, raw: number, unit: string, lo: number, hi: number, weight: number,
    score: number,                           // ramp, 0..1
    explanation: string, evidence_txn_ids: string[]
  }>,
  legitimacy: { L: number, components: Record<string, number> },   // dampener, γ = 0.5
  rule_score: number,                        // R′ (M5), 0..1
  ml: { p_mule: number, model: "lightgbm" | "xgboost" | "catboost",
        reasons: Array<{ feature: string, text: string, shap: number, evidence_txn_ids: string[] }> } | null,  // M6, top three
  anomaly: { score: number, z: number } | null,                                                    // M7
  graph: { ppr: number, ppr_z: number,
           roles: Record<"layer" | "cash_out" | "crypto_exit" | "hub" | "frozen", number> } | null, // M8
  taint_share: number | null,                // M4
  recurrence: number | null,                 // M10 Rec(e)
  fused: { p: number, terms: Record<string, number> } | null,     // M10 calibrated P and each term's share
  final_band: "high" | "medium" | "watch" | "low" | null,          // null when is_victim
  band_source: "fusion" | "rules_only",      // rules_only = fallback to R′
  band_reason: string
}

SleeperCluster {                             // M7
  cluster_id: string, account_ids: string[],
  wake_windows: Array<{ from_utc: string, to_utc: string }>,
  shared_counterparties: string[], shared_features: string[], confidence: number
}
```

### 6.7 Trail
```ts
TrailEdge {
  edge_id: string, hop_level: number,
  from: { account_id?: string, external?: string },
  to:   { account_id?: string, external?: string,
          exit_type?: "crypto_p2p"|"cash_atm"|"self_cheque"|"pos"|"aeps"|"gold_jeweller"|"external_needs_bank_request" },
  debit_txn_id: string | null, credit_txn_id: string | null,
  utr: string | null, amount: number, ts_utc: string, channel: string,
  match_type: "utr_exact" | "matched_amount_time" | "suggested",   // M3
  p_link: number,                            // M3 calibrated P(link); 1.0 for utr_exact
  status: "fact" | "candidate",              // fact only for utr_exact or officer-confirmed
  officer_decision?: "confirmed" | "rejected",
  origin_breakdown: Array<{ case: string, victim_utr: string, amount: number }>,   // M4 FIFO taint
  prorata_amount: number                     // M4 pro-rata sensitivity band
}

Trail {
  case: string, victim_id: string, victim_utr: string, ack_no: string | null, ts_utc: string, amount: number,
  first_beneficiary: string, edge_ids: string[],
  exits: Array<{ type: string, amount: number }>,
  still_in_accounts: Array<{ account_id: string, amount: number }>,
  traced_pct: number, prorata_traced_pct: number,
  ncrp_reconciliation?: { disputed_amount: number, traced_amount: number, diff: number }
}
```

### 6.8 Infrastructure
```ts
Entity {
  entity_id: string,
  type: "account"|"utr"|"phone"|"vpa"|"email"|"domain"|"subdomain"|"ip"|"asn"|"hosting_customer"|
        "registrar"|"nameserver"|"certificate"|"device"|"atm"|"person"|"org",
  value: string,                             // canonical (E.164 phones, lower-case domains, etc.)
  display: string,
  attributes: Record<string, any>,           // asn, provider, country, created, expires, domain_risk (M9) ...
  is_intermediary: boolean,
  intermediary_kind?: "cdn"|"shared_hosting"|"cgnat"|"vpn"|"tor"|"payment_aggregator",
  indicative: boolean,
  sources: Provenance[]
}

Relation {
  relation_id: string, from: string, to: string,
  type: "resolves_to"|"registered_with"|"same_certificate"|"same_ns"|"same_hosting_customer"|
        "mail_server_for"|"logged_in_from"|"kyc_mobile"|"subscriber_of"|"owns_account",
  status: "fact" | "inference",
  confidence: number,                        // M9 specificity-weighted link score L(i,j)
  valid_from?: string, valid_to?: string, evidence: Provenance[]
}

InfraFinding {
  finding_id: string,
  kind: "origin_leak" | "pivot_domain" | "cross_case_infra" | "registrant_matches_complaint" | "other",
  summary: string, entity_ids: string[], relation_ids: string[], confidence: number
}
```

### 6.9 Correlation and request suggestion
```ts
Correlation {
  correlation_id: string,
  strength: "strong" | "supporting" | "not_attributable" | "rejected",
  // strong: IP + port (when CGNAT or shared) + |Δt| ≤ τ after UTC, confirmed by the ISP subscriber;
  // supporting: VPN IP seen in several places; not_attributable: Tor; rejected: CGNAT or shared IP without a port match
  confidence: number,                        // M9: c = b_ip · e^(−|Δt|/τ)
  summary: string, reason: string,
  events: Array<{ source: string, ts_utc: string, ts_original: string, tz: string,
                  ip: string, port: number | null, actor_entity_id?: string, provenance: Provenance }>,
  needs?: string[]                          // e.g. ["ISP record with port + exact UTC time"]
}

RequestSuggestion {
  target_type: "bank" | "registrar" | "hosting" | "isp" | "telecom",
  org: string, identifiers: Record<string, string>,
  period?: { from: string, to: string },
  utr_table?: Array<{ utr: string, ts: string, amount: number }>,
  reason: string, related_entity_ids: string[],
  draft: { template: string, text: string }  // filled from 07_request_templates/; a draft for officer approval, never sent
}
```

### 6.10 Overrides (sent by the app on every call)
```ts
Overrides {
  column_map?: Record<string /*statement_id*/, Record<number /*col index*/, string /*role*/>>,
  row_exclusions?: Array<{ txn_id: string, reason: string, source: "officer" | "ai_action", action_id?: string }>,
  cell_corrections?: Array<{ txn_id: string, field: string, value: any, reason: string, source: string, action_id?: string }>,
  indicator_params?: Partial<Record<IndicatorId, { lo?: number, hi?: number, weight?: number }>>,   // M5
  matching?: { block_window_hours?: number /* default 72 */, link_threshold?: number /* default: τ at precision 0.99 */ },  // M3
  entity_merges?: Array<{ entity_ids: string[], reason: string, source: "officer" | "ai_action", action_id?: string }>,     // M3
  link_decisions?: Array<{ edge_id: string, decision: "confirm" | "reject", officer_id: string }>
}
```

### 6.11 Cross-case alert and case report
```ts
CrossCaseAlert {                             // M10 case memory
  alert_id: string, entity_id: string, entity_type: string,
  cases: Array<{ case: string, role: string, role_weight: number }>,
  recurrence: number,                        // Rec(e); alert when ≥ 1.0 in two or more cases
  created_utc: string
}

CaseReport {
  case: string, run_id: string, masked: boolean,
  files: Array<{ format: "pdf" | "xlsx", path: string, sha256: string }>   // written to the app's out_dir
}
```

---

## 7. Endpoints

### 7.1 Engine API (Teammate B provides, base `http://127.0.0.1:8001/v1`)

Slow endpoints stream **NDJSON**: progress lines `{"type":"progress","stage":"ocr","done":8,"total":14}`,
then one final `{"type":"result", ...envelope}`. In CLI mode, progress goes to stderr and the result to the `--out` file.

| Method | Path | Body (besides `run_id`, `overrides`) | Result |
|---|---|---|---|
The six blueprint Phase 12 endpoints keep their names; `/health` and `/case/{id}/analyze` are added so the
app can stream progress and re-run with overrides.

| Method | Path | Body or query (besides `run_id`, `overrides`) | Result |
|---|---|---|---|
| GET | `/health` | — | engine and M1–M10 versions, loaded models, OCR available, case-memory version |
| POST | `/ingest` | `case`, `file_path`, `file_sha256`, `kind` (statement, complaint, ncrp_workbook, ncrp_records, bank_kyc, bank_login, isp_cgnat, hosting, registrar) | statement: Statement, ColumnMapping, Transaction[], BalanceCheck (streamed); complaint / NCRP: victims, victim UTRs, acknowledgement numbers, beneficiaries, indicators; reply: normalised records, new entities / relations |
| POST | `/case/{id}/analyze` | `ingest_run_ids`, `stages` (link, trail, risk, infra, correlate, requests, fusion; default all) | streamed stage by stage: TrailEdge[], Trail[], AccountRisk[], SleeperCluster[], Entity[], Relation[], InfraFinding[], Correlation[], RequestSuggestion[], CrossCaseAlert[] |
| GET | `/trail/{utr}` | `case`, `run_id` (a UTR or an acknowledgement number) | Trail + its TrailEdges |
| GET | `/accounts/{id}/risk` | `case`, `run_id` | AccountRisk |
| GET | `/infra/{indicator}` | `case`, `run_id` (a domain, IP, phone, email or VPA) | Entity[], Relation[], InfraFinding[] around it |
| POST | `/case/{id}/report` | `run_id`, `masked`, `formats` (pdf, xlsx), `out_dir` | CaseReport |
| GET | `/crosscase` | `since` (optional) | CrossCaseAlert[] |

Files are passed by absolute path into `backend/storage/` (same machine, read-only). The engine writes only
to its own `store/` and to the `out_dir` the app gives for reports.

### 7.2 App API (Teammate A provides to the frontend, base `/api`)

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/login`, `GET /auth/me`, `POST /auth/role` |
| Cases | `GET/POST /cases`, `GET /cases/:id`, `GET /dashboard` |
| Evidence | `POST /cases/:id/evidence` (multipart), `GET /cases/:id/evidence`, `GET /evidence/:sha/original`, `GET /evidence/:sha/page/:n` |
| Mapping | `GET /statements/:sid/mapping`, `PUT /statements/:sid/mapping`, `POST /transactions/:tid/fix` |
| Trail | `GET /cases/:id/trails`, `GET /cases/:id/graph?layers=`, `POST /edges/:eid/decision` |
| Risk | `GET /cases/:id/accounts`, `GET /accounts/:aid`, `GET /cases/:id/clusters` |
| Infra | `GET /cases/:id/infra`, `GET /entities/:eid`, `GET /search?q=` |
| Timeline | `GET /cases/:id/timeline`, `GET /cases/:id/correlations` |
| Requests | `GET/POST /cases/:id/requests`, `PUT /requests/:rid`, `POST /requests/:rid/transition`, `POST /requests/:rid/reply` |
| Cross-case | `GET /crosscase/alerts`, `GET /crosscase/alerts/:id`, `GET /entities/recurrence` |
| Council | `POST /cases/:id/council` (start debate, scope), `GET /council/:did`, `GET /council/:did/stream` (SSE), `POST /council/actions/:aid/approve`, `POST /council/actions/:aid/reject`, `POST /council/actions/:aid/rollback` |
| Runs | `GET /cases/:id/runs`, `GET /runs/:rid/diff/:prev` |
| Reports | `POST /cases/:id/reports` (pdf/xlsx, sections, masking), `GET /cases/:id/hash-report` |
| Audit | `GET /audit`, `GET /audit/verify` |
| System | `GET /system/status` (engine, ML, Ollama, gateway), `PUT /system/gateway`, `GET /events` (SSE) |

---

## 8. Ownership matrix

| Feature (proposal / brief) | Engine (B) | App backend (A) | AI Council (A) | Frontend (A) |
|---|---|---|---|---|
| Statement ingestion (PDF, scan, Excel, CSV) | **M1: parse, OCR, map, normalise** | hash, store originals, queue, progress | audit mapping quality | S03, S04 |
| Running-balance check | **M1: compute, reorder within day, review record** | store, apply overrides | propose fixes | S04 |
| Narration parsing | **M2** | store | — | S04, S05 |
| Mule-account analysis (11 indicators) | **M5 rules, M6 classifier, M10 fused band** | store, band colours | argue, second opinion | S06, S07 |
| Anomaly and sleeper clusters | **M7** | store | argue | S07 |
| Money-trail visualisation | **M3 link, M4 trace and attribute** | graph assembly, officer decisions | review candidate links | S05 |
| Graph risk and roles | **M8** | store | argue | S05, S06 |
| Domain intelligence | **M9 from snapshots, findings** | gateway switch (app-side only) | argue | S08 |
| IP and hosting intelligence | **M9: enrich, intermediary tags** | — | argue | S08 |
| Timestamp correlation | **M9: UTC normalise, IP-time matching, strength** | store | argue | S09 |
| Relationship discovery | **M3 entity resolution, M9 entities and relations** | entity search | pattern probes | S05, S08 |
| Cross-case memory | **M10: index, recurrence, alerts** | alert inbox, need-to-know access | — | S11 |
| Lawful requests | **targets + drafts from templates** | **workflow, approval, tracker** | propose drafts | S10 |
| Lawful replies (loop closed) | **parse replies** | attach to trail | — | S10 |
| Investigation workspace | — | APIs, SSE | — | all screens |
| Reports and evidence pack | **case report PDF/Excel (facts)** | **hash report, annex, masking by role, bundling, export audit** | optional annex | S12 |
| Model evaluation | **eval report, model cards** | Engine health panel | — | Engine health |
| Security, audit, roles | deterministic outputs, HMAC pseudonyms | **audit chain, roles** | logged | Audit |

---

## 9. Failure behaviour (the demo must survive these)

| Failure | Behaviour |
|---|---|
| Engine not running | Upload still hashes and stores files; jobs wait in the queue; banner "Engine offline". Mock mode can be switched on for demos. |
| ML model missing or broken | M10 drops that model's term; the band falls back to R′ (`band_source: "rules_only"`); UI notes "Rules only". |
| OCR missing (PaddleOCR and tesseract) | Scanned PDFs are marked "needs OCR" and the other files continue. |
| Engine store unavailable | Analysis still runs; cross-case alerts pause and `/health` says so. |
| Ollama down or model not pulled | AI Council panel shows "unavailable"; everything else is unaffected. |
| Council output invalid or ungrounded | Retried once, then shown greyed as "ungrounded"; it can never produce an action. |
| Internet down | Gateway uses the offline snapshots; nothing breaks. |

---

## 10. Phases

| Phase | Teammate B | Teammate A | Done when |
|---|---|---|---|
| **P0: contract freeze** (both, first) | blueprint Phase 0 (repo, `config.yaml`, `Makefile`, evidence table, engine store); `/v1/health`; review schemas; one sample payload per endpoint | write `contracts/*.schema.json`, sample payloads from the answer key | schemas committed; both sides validate the samples |
| **P1** | blueprint Phases 1–2: EDA, M1 (ingestion, mapping, balance chain); `/v1/ingest` for statements, complaints and NCRP | scaffolds, DB, evidence store, mock engine, S01, S03, S04, SSE | a real statement uploads, parses and shows balance-pass %; the mock runs every screen |
| **P2** | blueprint Phases 3–7: M2, M3, M4, features, M5–M7; `/v1/case/{id}/analyze` (link, trail, risk), `/v1/trail/{utr}`, `/v1/accounts/{id}/risk` | S02, S05 graph, S06, S07, edge confirm/reject | the planted chain shows end to end from the victim UTRs; mules are High with reasons (rules-only fallback until M10) |
| **P3** | blueprint Phases 8–9: M8, M9; `/v1/ingest` for lawful replies, `/v1/infra/{indicator}`, correlate | S08, S09, S10 workflow, AI Council v1 (debate + transcript) | origin leak, pivot (`fintrade-max.com`) and CGNAT trap all correct; a debate runs on a case |
| **P4** | blueprint Phases 10 and 12: M10 fusion and case memory, `/v1/crosscase`, `/v1/case/{id}/report`, request drafts, model cards; full override support | Council actions → approve → re-run → diff; cross-case inbox; S11, S12, audit | an approved remap changes the results and shows the diff; CASE-B auto-links to CASE-A |
| **P5: hardening** (both) | blueprint Phase 11: `eval_report.md` / `.json`, ablation, acceptance list; performance | failure drills (§9), offline run, demo script | every success measure below passes |

**Final success measures** (from the proposal and the blueprint's acceptance list):
- [ ] ≥ 95% of rows across all 13 statements pass the balance chain with no manual fix (including the scanned BoB)
- [ ] Complete trails from the V1, V2 and V3 UTRs through L1, L2, L3 to the exits, each hop tied to its source row
- [ ] All 8 mule accounts that have statements in High with reasons; K1 and K2 below Medium
- [ ] Every sample domain and IP enriched from offline snapshots; `fintrade-max.com` found by pivoting; no CGNAT login linked without a port match
- [ ] CASE-B linked to CASE-A automatically through L2b and L2c on upload
- [ ] No raw value from `data/ncrp_real` in any output (grep test)
- [ ] (Added) The AI Council produces grounded suggestions, and an officer-approved action visibly changes the result with an audit entry

---

## 11. Open decisions

1. **Ollama host and models.** Ollama is not installed on the dev laptop yet (15 GB RAM, integrated AMD
   graphics). Options: small models on the laptop (for example 3–4B models, run one at a time, which means
   slow debates) or a separate GPU machine (7–14B models). Everything is configurable, so this does not
   block P0–P2.
2. **Database.** SQLite for zero setup (the plan's default) or PostgreSQL as written in the proposal. The
   schema is written to work on both. The engine store is a separate SQLite file owned by Teammate B.
3. **Auth depth.** Hackathon login + role switcher, or real MFA.
4. **Live lookups.** Settled for the engine: offline snapshots only (blueprint hard constraint). Still open
   for the app: whether the gateway may do live RDAP/DNS/crt.sh lookups when online; their results never
   feed the engine.
5. **Demo data.** The README refers to `PS05_demo_data/` (the official demo set), which is not in this
   directory. Until it arrives, use `world_0002_demo_s20002` from `PS05_synthetic_docs.zip`, which needs to
   be extracted (only the tables zip is extracted so far, and it has no statement files).
6. **Official brief.** The blueprint's M5 indicators 1–5 are the brief's five (rapid in-out, many small
   credits from unrelated senders, round-figure layering, dormant turns active, repeated counterparties),
   plus six more. Confirm the wording against the PS05 problem statement itself.
7. **NCRP archive clearance.** `data/ncrp_real` looks like live portal data. Confirm R4C cleared it before
   use; it is pseudonymised at ingest either way.
8. **Sign-off.** Teammate A to confirm the 2026-11-28 revision (top of this doc) before the P0 contract freeze.
