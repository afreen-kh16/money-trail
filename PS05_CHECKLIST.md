# PS05 checklist: problem statement vs. what the desk does

Verified on 2026-11-29 against the R4C sample dataset (`backend/engine/data/ps05_sample`, "PS05 Demo Dataset") uploaded
through the app as two cases, with the real engine and its trained models (M1–M10). No model is retrained: everything
added after that point is deterministic (rules, joins, presentation of engine output). The test for each line is in
`backend/test/e2e.test.ts` (`npm --prefix backend run test:e2e`, 17 tests, all passing).

## Must have

| Requirement | Status | Where / evidence |
|---|---|---|
| Parse the sample statements into one schema | Done | 13 statements from 7 banks: Excel, text PDF, CSV and the scanned BoB PDF (OCR). 3,465 rows, balance chain passes 100% with no manual fix. **Evidence → Excel / CSV** and the pack's `normalised_transactions.xlsx`: date/time (IST + UTC), debit, credit, balance, counterparty (name, account, IFSC, UPI), account reference, UTR (canonical + as printed), narration, source file/page/line, SHA-256 |
| Flag suspicious accounts, explainable | Done | 11 rule indicators per account (rapid in-out, many small credits, round-figure layering, dormant→active, repeated counterparties, …), each with its transactions, plus the ML terms and `band_reason`. Planted chain: L1a/L1b/L2a/L2b/L2c/L3a/L3b all **High**; dormant L2c caught; victims tagged Victim; hard negative K1 kirana **Low**, K2 exporter **Watch** |
| Money-trail graph from a victim UTR | Done | **Money trail**: hop-by-hop graph and hop table from each victim's UTRs. Search any victim UTR, acknowledgement number or mid-trail UTR. ₹6.75 L of ₹6.75 L located for V1+V2 (₹3.2 L for V3), exits typed: ATM cash, crypto P2P, jeweller (no statement → request drafted), self cheque |
| Domain and IP lookup for the sample indicators + combined case report | Done | **Infrastructure** and the pack's `domain_ip_intelligence.pdf/.xlsx`: RDAP/WHOIS (registrar, registered, expires, redaction), DNS A/AAAA/NS/MX/TXT(SPF)/CNAME, passive DNS history, CT certificates and co-listed names, subdomains, IP version/ASN/provider/type/region/rDNS, VPN and Tor flags. Combined pack = engine case report (PDF + Excel) + intelligence + transactions + hash report + requests log |

## Good to have

| Requirement | Status | Where / evidence |
|---|---|---|
| Cross-case linking of accounts and infrastructure | Done | Case memory (M10) raises alerts when case B is analysed: shared mule accounts L2b, L2c and the BoB exit, **and** the unreported pivot domain `fintrade-max.com` with its dedicated IPs 198.51.100.24 / 2001:db8:4f2::24. Need-to-know: the other case stays hidden until an R4C grant |
| Auto-drafted information requests | Done | Engine drafts for banks, registrars, hosting, ISP, telecom from `07_request_templates`, with account/IFSC, UTR table, IP + port + exact UTC time. App workflow: draft → submit (provision required) → supervisor approval → sent → reply → preview as a diff → attach |
| Historical DNS/IP and CT analysis | Done | Passive-DNS rows with first/last seen; CT certificates with SANs; findings `origin_leak` (CDN origin exposed through admin., MX/SPF, CT, passive DNS) and `pivot_domain` |

## Key features (detail)

| Feature | Status | Notes |
|---|---|---|
| Timestamp correlation, time zones, dynamic/shared IPs | Done | Bank logs (IST) and ISP/hosting logs (UTC) normalised to UTC with the original time and zone kept. CGNAT/shared IP without a matching port is never linked; Tor is "not attributable"; VPN only "supporting" |
| Relationship discovery | Done | Graph layers: money, infrastructure, phones, inferences. Search over UTRs, accounts, domains, IPs, phones, UPI IDs (complaints and statement rows) |
| Investigation workspace | Done | Case workspace, global search, timeline (money + logins + registrations + correlations), relationship graph, every number opens its source row, PDF/Excel exports |
| Geolocation/hosting attribution indicative | Done | Labelled "indicative" on screen and in reports |
| Non-public records only via lawful process | Done | KYC, login, subscriber, registrant and customer data enter only from attached lawful replies and are labelled "obtained via legal process (simulated)" |

## Out of scope, respected

| Item | How |
|---|---|
| No access to real bank systems, no freezing | Files only; "still in accounts" is a hold/freeze candidate list for the officer |
| No subscriber/login data without legal process | See above; replies are excluded from analysis until attached |
| No active scanning or probing | The engine reads offline snapshots only. The app's lookup gateway is off by default and logged |

## Deterministic additions made in this pass (no model training)

1. Engine `fusion/case_memory.py`: an uploaded case owns the domains its complaints name (before, only the demo ids
   `CASE-A`/`CASE-B` could own a domain), so shared infrastructure now raises cross-case alerts.
2. App `services/intel.ts`: domain and IP dossier from the engine's entities and relations (Infrastructure screen,
   `/cases/:id/intel`, report section "Domain and IP intelligence").
3. App: normalised-transactions export (Excel/CSV, masked by default) and report section.
4. App: account ids are opaque aliases in grant views (no account number anywhere, links still work).
5. App: search over every victim UTR, acknowledgement numbers and UPI IDs/counterparties in statement rows.

## Known limits

- Infrastructure snapshots and request templates are the dataset's (`05_infrastructure`, `07_request_templates`), shared
  by every case; the Infrastructure screen lists the case's complaint domains first. Point the engine at another
  snapshot folder with `DHANSUTRA_SAMPLE=<folder>`.
- Complaint parsing expects the dataset's complaint layout (`complaint_<ack>_V<n>.md`).
- The AI Council (local 3B models) is a second opinion only; many of its claims cite no IDs and are greyed out as
  ungrounded. It never changes a band or a trail.
