# DhanSutra (PS05): investigation desk

An offline desk for the investigating officer. It turns bank statements into a verified money trail and joins it to
the scam's infrastructure. It keeps case memory at unit level and runs a local multi-agent "AI Council". The split
between the two teammates is in [`WORK_SPLIT.md`](WORK_SPLIT.md).

| Part | Where | Owner |
|---|---|---|
| App: React + Vite frontend, Fastify backend, evidence vault, workflows, access control, audit, AI Council (Ollama) | `frontend/`, `backend/src/` | Teammate A |
| Analysis engine: M1–M10 (ingest + OCR, narration, linking, trail, rules, mule classifier, anomaly, graph, infrastructure, fusion + case memory), reports, request drafts | `backend/engine/` (Python, FastAPI) | Teammate B |
| Contract between them (1.1) | `backend/contracts/` | both |

There is no mock engine and no built-in demo data. Every number on screen comes from the engine's trained models
(`backend/engine/models/*.joblib`, M1–M10) run on the files an officer uploads.

## Run it

Needs Node ≥ 22.5 (the app uses the built-in `node:sqlite`; tested on Node 26) and Python ≥ 3.11 on PATH (only to
bootstrap [uv](https://docs.astral.sh/uv/), which fetches Python 3.11 for the engine). Ollama is optional: it powers
the AI Council.

```
npm run setup                 # backend + frontend packages, then the engine's Python 3.11 venv + HMAC key
npm --prefix backend run setup:engine -- --warm    # optional, once: OCR + parse the engine's sample statements (~15 min CPU)
npm run dev                   # backend :8080 (starts the engine on :8001) + frontend :5173 → open http://localhost:5173
npm test                      # fast: the engine's example responses against the contract and the adapter
npm --prefix backend run test:e2e    # slow: the whole app on the real engine with the engine's sample case
npm --prefix backend run council:live # one real AI Council debate with the Ollama models (throwaway data dir)
```

The engine takes 20–30 s to load its models on start. Until it answers, uploads are hashed, sealed and queued, and
the System page shows "offline". The first analysis of a scanned statement OCRs it on CPU, about a minute per page.
The result is cached by file hash.

AI Council models (`ollama pull qwen2.5:3b llama3.2:3b`): `qwen2.5:3b` is the prosecutor and the chair,
`llama3.2:3b` is the defence and the data auditor. Change them in `backend/.env`. `phi3.5:3.8b` is also pulled, but
it keeps a much larger cache per context token (no grouped-query attention). On a 4 GB GPU it spills to the CPU and
runs out of context on long debates, so it is not a default. Each call's context window is sized from its prompt,
up to `COUNCIL_NUM_CTX_MAX`. A full debate takes about 12 minutes on an RTX 3050 (4 GB) laptop.

## Using it

1. Sign in, create a case (**New case**), open **Evidence** and upload the case's files: bank statements (xlsx, csv,
   text or scanned PDF), the complaint, NCRP money-trail exports. The kind is detected from the name, and you can
   pick it at upload.
2. Each file is hashed before it is read, sealed read-only and sent to the engine. Progress shows live. When the
   first statement is in, the case is analysed, and it is re-analysed as more files arrive.
3. Use **Money trail**, **Risk**, **Infrastructure**, **Timeline** and **Requests** to work the case. Officer
   decisions (column remaps, row fixes, link decisions, thresholds) are stored as overrides and re-run through the
   engine. Originals never change.
4. Lawful replies come in through a request (draft → supervisor approval → sent → reply). A reply is previewed as a
   diff and only enters the analysis when attached.

The engine's sample case (`backend/engine/data/ps05_sample/`, two complaints, 13 statements, NCRP exports,
simulated replies) is what the end-to-end test uploads. You can upload the same files by hand to try the desk.

### Configuration (`backend/.env`, see `.env.example`)

| Key | Meaning |
|---|---|
| `ENGINE_MODE` | `spawn` (default): the backend starts `uvicorn src.server:app` in `backend/engine/` on `ENGINE_SPAWN_PORT`. `external`: the engine already runs at `ENGINE_URL`. Switchable from **System** (supervisor/admin). |
| `PYTHON_BIN` | Python for spawn mode. Default `backend/engine/.venv`. |
| `ENGINE_TIMEOUT_MS` | Read timeout for engine calls (OCR of a long scan can take many minutes the first time). |
| `OLLAMA_URL`, `COUNCIL_MODEL_*` | AI Council models per role. |
| `COUNCIL_ROUNDS`, `COUNCIL_SEQUENTIAL`, `COUNCIL_TEMPERATURE`, `COUNCIL_TIMEOUT_S` | Debate settings. Sequential is on for low-RAM laptops. |
| `COUNCIL_MAX_TOKENS`, `COUNCIL_BRIEF_TOKENS`, `COUNCIL_NUM_CTX_MAX` | Answer budget per turn (small models cut off mid-JSON below ~1500), case-brief budget, context-window cap. |
| `GATEWAY_ENABLED` | Initial state of the lookup gateway switch. |

## Layout

```
backend/
  contracts/          contract 1.1: JSON Schemas of the engine's responses + samples from a live run (README there)
  engine/             analysis engine (Teammate B): src/, models/ (M1–M10), config.yaml, data/ps05_sample/, outputs/
  src/
    config.ts, index.ts
    db/               node:sqlite schema
    engine-client/    HTTP + NDJSON transport, spawn mode, v11.ts (validate + map engine responses)
    services/         evidence vault, pipeline queue, overrides, state, graph, diff, cross-case, requests,
                      reports, probes, gateway, audit chain, auth
    council/          Ollama client, case brief, prompts + schemas, orchestrator, action catalogue
    routes/           /api + SSE
  scripts/            setup-engine.mjs, check-contracts.ts
  test/               contract.test.ts (fast), council.test.ts + e2e.test.ts (real engine)
  storage/            evidence vault (read-only originals), exports, app.sqlite (git-ignored)
frontend/             React + Vite + TS: screens S01–S12, AI Council, Audit, System
```

## Deviations from WORK_SPLIT.md (deliberate)

- **DB**: `node:sqlite` instead of `better-sqlite3` + Drizzle (no native build on Node 26).
- **Engine modes**: `spawn` and `external`. The `cli` mode was dropped because the engine CLI analyses only its
  demo manifest. The mock engine was removed once the real engine arrived.
- **Lookup gateway**: the switch and logging are done. Live lookups stay off pending open decision §11.4, and the
  engine uses its offline snapshots.
- **Legal provisions**: a short placeholder list in the `legal_provisions` setting. The legal cell must confirm it.
- **Engine integration changes** (cases from uploads, per-run lawful replies, `dry_run`, and others): listed for
  Teammate B in `backend/contracts/README.md`.

## Open items

- [`PS05_CHECKLIST.md`](PS05_CHECKLIST.md): every requirement of the problem statement against what the desk does,
  verified on the R4C sample dataset.
- Infrastructure snapshots and request templates come from the engine's sample folder for every case.
- Fonts load from Google Fonts. Offline they fall back to system fonts, so bundle them for an air-gapped deployment.
